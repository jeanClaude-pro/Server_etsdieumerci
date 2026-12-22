// In-memory stand-in for the collections the notification service uses.
// Filters, sorts and update operators are evaluated by mingo (the MongoDB
// query engine already used by the other test suites), so the service's real
// queries run unchanged. Unique indexes that the service relies on are
// enforced here too. Every method not listed throws, so an unexpected
// database call fails the test instead of passing silently.

const mongoose = require("mongoose");
const { Query, find: mingoFind, updateOne: mingoUpdateOne } = require("mingo");
const Notification = require("../../models/Notification");
const NotificationState = require("../../models/NotificationState");
const NotificationOutbox = require("../../models/NotificationOutbox");
const PushSubscription = require("../../models/PushSubscription");
const User = require("../../models/User");

// Deep copy that keeps ObjectId and Date instances (structuredClone does not).
function clone(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(value.toString());
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(clone);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, clone(nested)]));
  }
  return value;
}

function matches(filter, doc) {
  return new Query(filter || {}).test(doc);
}

function chain(run) {
  const options = { sort: null, limit: 0 };
  const query = {
    sort(value) { options.sort = value; return query; },
    limit(value) { options.limit = value; return query; },
    select() { return query; },
    session() { return query; },
    lean() { return query; },
    then(resolve, reject) {
      return Promise.resolve().then(() => run(options)).then(resolve, reject);
    },
  };
  return query;
}

function applyUpdate(doc, update) {
  // Mongoose treats a plain object ({ isActive: false }) as $set.
  if (update && Object.keys(update).length && !Object.keys(update).some((key) => key.startsWith("$"))) update = { $set: update };
  const ops = {};
  for (const [operator, value] of Object.entries(update || {})) {
    if (operator === "$setOnInsert") continue;
    ops[operator] = value;
  }
  if (Object.keys(ops).length) mingoUpdateOne([doc], { _id: doc._id }, ops);
}

function upsertDocument(filter, update) {
  const doc = { _id: new mongoose.Types.ObjectId() };
  for (const [key, value] of Object.entries(filter || {})) {
    if (!key.startsWith("$") && (value === null || typeof value !== "object" || value instanceof mongoose.Types.ObjectId)) {
      doc[key] = value;
    }
  }
  Object.assign(doc, clone(update?.$setOnInsert || {}));
  applyUpdate(doc, update);
  return doc;
}

class FakeCollection {
  constructor(name, uniqueKeys = []) {
    this.name = name;
    this.docs = [];
    this.uniqueKeys = uniqueKeys;
  }

  violates(doc, ignore) {
    // Like a partial unique index: documents without the key never collide.
    return this.uniqueKeys.some((keys) => this.docs.some((other) => other !== ignore &&
      keys.every((key) => other[key] !== undefined && doc[key] !== undefined && String(other[key]) === String(doc[key]))));
  }

  insert(doc) {
    const value = { _id: new mongoose.Types.ObjectId(), ...doc };
    if (this.violates(value)) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    this.docs.push(value);
    return value;
  }

  select(filter, { sort, limit } = {}) {
    let cursor = mingoFind(this.docs, filter || {});
    if (sort) cursor = cursor.sort(sort);
    if (limit) cursor = cursor.limit(limit);
    return cursor.all();
  }
}

function installFakeNotificationDb(t, { users = [], extra = [] } = {}) {
  const db = {
    notifications: new FakeCollection("notifications", [["recipient", "dedupeKey"]]),
    states: new FakeCollection("notification_states", [["user"]]),
    outbox: new FakeCollection("notification_outbox", [["eventKey"]]),
    subscriptions: new FakeCollection("push_subscriptions", [["endpointHash"]]),
    users: new FakeCollection("users"),
  };
  for (const user of users) db.users.docs.push({ isActive: true, tokenVersion: 0, ...user });

  const bind = (Model, collection, { timestamps = false } = {}) => {
    t.mock.method(Model, "countDocuments", async (filter) => collection.select(filter).length);
    t.mock.method(Model, "find", (filter) => chain((options) => collection.select(filter, options).map(clone)));
    t.mock.method(Model, "findOne", (filter) => chain(() => clone(collection.select(filter)[0] || null)));
    t.mock.method(Model, "findById", (id) => chain(() => {
      const _id = mongoose.isObjectIdOrHexString(String(id)) ? new mongoose.Types.ObjectId(String(id)) : id;
      return clone(collection.select({ _id })[0] || null);
    }));
    t.mock.method(Model, "exists", async (filter) => (collection.select(filter)[0] ? { _id: collection.select(filter)[0]._id } : null));
    t.mock.method(Model, "deleteMany", async (filter) => {
      const before = collection.docs.length;
      collection.docs = collection.docs.filter((doc) => !matches(filter, doc));
      return { deletedCount: before - collection.docs.length };
    });
    t.mock.method(Model, "deleteOne", async (filter) => {
      const index = collection.docs.findIndex((doc) => matches(filter, doc));
      if (index < 0) return { deletedCount: 0 };
      collection.docs.splice(index, 1);
      return { deletedCount: 1 };
    });
    t.mock.method(Model, "updateMany", async (filter, update) => {
      const targets = collection.select(filter);
      for (const doc of targets) applyUpdate(doc, update);
      return { matchedCount: targets.length, modifiedCount: targets.length };
    });
    t.mock.method(Model, "updateOne", async (filter, update, options = {}) => {
      const [doc] = collection.select(filter);
      if (doc) {
        applyUpdate(doc, update);
        return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
      }
      if (options.upsert) {
        const created = upsertDocument(filter, update);
        if (timestamps) created.createdAt = created.createdAt || new Date();
        collection.insert(created);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    });
    t.mock.method(Model, "findOneAndUpdate", (filter, update, options = {}) => chain(() => {
      const [doc] = collection.select(filter, { sort: options.sort });
      if (doc) {
        const before = clone(doc);
        applyUpdate(doc, update);
        return clone(options.returnDocument === "after" ? doc : before);
      }
      if (!options.upsert) return null;
      const created = collection.insert(upsertDocument(filter, update));
      return options.returnDocument === "after" ? clone(created) : null;
    }));
    t.mock.method(Model, "insertMany", async (docs) => {
      const inserted = [];
      const errors = [];
      for (const doc of docs) {
        try {
          inserted.push(collection.insert({ ...(timestamps ? { createdAt: new Date() } : {}), ...clone(doc) }));
        } catch (error) {
          errors.push({ code: error.code });
        }
      }
      if (errors.length) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000, writeErrors: errors });
      return inserted;
    });
    t.mock.method(Model, "watch", () => { throw new Error("change streams are not available in tests"); });
    t.mock.method(Model, "create", async (doc) => {
      // Run the schema's casting and validation like Mongoose would.
      const prepared = new Model(doc);
      await prepared.validate();
      const plain = prepared.toObject({ depopulate: true });
      for (const [key, value] of Object.entries(plain)) if (value === undefined) delete plain[key];
      return clone(collection.insert({ ...(timestamps ? { createdAt: new Date() } : {}), ...plain }));
    });
  };

  bind(Notification, db.notifications, { timestamps: true });
  bind(NotificationState, db.states);
  bind(NotificationOutbox, db.outbox, { timestamps: true });
  bind(PushSubscription, db.subscriptions);
  bind(User, db.users);
  // Further collections a suite needs: [Model, name, uniqueKeys]
  for (const [Model, name, uniqueKeys = []] of extra) {
    db[name] = new FakeCollection(name, uniqueKeys);
    bind(Model, db[name], { timestamps: true });
  }
  return db;
}

module.exports = { installFakeNotificationDb };
