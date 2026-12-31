const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { once } = require("node:events");

process.env.JWT_SECRET = process.env.JWT_SECRET || "notification-events-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY = process.env.RECEIPT_TOKEN_ENCRYPTION_KEY || Buffer.alloc(32, 9).toString("base64");

const Product = require("../models/Product");
const StockMovement = require("../models/StockMovement");
const User = require("../models/User");
const RevokedToken = require("../models/RevokedToken");
const SessionActivity = require("../models/SessionActivity");
const NotificationOutbox = require("../models/NotificationOutbox");
const { applyStockChange } = require("../utils/stockLedger");
const { installFakeNotificationDb } = require("./helpers/fakeNotificationDb");
const { tokenFor } = require("./helpers/auth");

const oid = () => new mongoose.Types.ObjectId();

function stockFixture(t, stock) {
  const product = { _id: oid(), name: "Pagne wax", category: "Tissus", unit: "pcs", stock, status: "active", stockTrackedSince: new Date() };
  t.mock.method(Product, "findOneAndUpdate", (filter, update) => ({
    lean: async () => {
      if (filter.stock?.$gte !== undefined && product.stock < filter.stock.$gte) return null;
      const before = { ...product };
      product.stock += update.$inc.stock;
      return before;
    },
  }));
  t.mock.method(Product, "findById", () => ({ select: () => ({ session: () => ({ lean: async () => ({ ...product }) }) }) }));
  t.mock.method(StockMovement, "insertMany", async (docs) => docs.map((doc) => ({ _id: oid(), ...doc })));
  const jobs = [];
  t.mock.method(NotificationOutbox, "updateOne", async (filter, update, options) => {
    jobs.push({ eventKey: filter.eventKey, type: update.$setOnInsert.type, session: options.session });
  });
  const session = { once() {} };
  const change = (quantity, type = "sale") => applyStockChange({ productId: product._id, quantity, type, session });
  return { product, jobs, change, session };
}

test("a product reaching zero notifies once per transition; low stock and restocks never do", async (t) => {
  const { jobs, change, session } = stockFixture(t, 5);
  await change(-3); // 5 → 2: low, but not empty
  assert.equal(jobs.length, 0, "low stock is not a notification");
  await change(-2); // 2 → 0
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].type, "inventory.out_of_stock");
  assert.equal(jobs[0].session, session, "written in the sale's transaction");
  await assert.rejects(change(-1)); // still empty: refused, nothing new
  await change(4, "restock"); // 0 → 4
  await change(-1); // 4 → 3
  assert.equal(jobs.length, 1);
  await change(-3); // 3 → 0: a new transition
  assert.equal(jobs.length, 2);
  assert.notEqual(jobs[0].eventKey, jobs[1].eventKey);
});

async function usersApi(t) {
  const admins = [
    { _id: oid(), username: "admin-a", email: "a@x.test", role: "admin" },
    { _id: oid(), username: "admin-b", email: "b@x.test", role: "admin" },
  ];
  const db = installFakeNotificationDb(t, { users: admins });
  t.mock.method(RevokedToken, "exists", async () => null);
  t.mock.method(SessionActivity, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  t.mock.method(User, "findByIdAndUpdate", (id, update) => ({
    select: async () => {
      const user = db.users.docs.find((doc) => String(doc._id) === String(id));
      if (!user) return null;
      Object.assign(user, update.$set || {});
      if (update.$inc?.tokenVersion) user.tokenVersion = (user.tokenVersion || 0) + update.$inc.tokenVersion;
      return { ...user };
    },
  }));
  const app = express();
  app.use(express.json());
  app.use("/api/users", require("../routes/users"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = async (method, route, user, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/users${route}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(String(user._id))}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { db, admins, call };
}

test("demoting an administrator revokes notification access at once and tells the other administrators", async (t) => {
  const { db, admins, call } = await usersApi(t);
  const [actor, target] = admins;
  db.notifications.docs.push({
    _id: oid(), recipient: target._id, type: "sale.voided", category: "sales", priority: "normal",
    resourceType: "sale", dedupeKey: "k", readAt: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 86400000),
  });
  db.subscriptions.docs.push({ _id: oid(), user: target._id, endpointHash: "h", keys: {}, active: true, tokenVersion: 0 });

  const answer = await call("PUT", `/${target._id}/role`, actor, { role: "manager" });
  assert.equal(answer.status, 200);
  assert.equal(db.subscriptions.docs[0].active, false, "devices stop receiving pushes");
  assert.equal(db.subscriptions.docs[0].inactiveReason, "role_changed");
  assert.equal(db.notifications.docs.filter((doc) => String(doc.recipient) === String(target._id)).length, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const job = db.outbox.docs.find((doc) => doc.type === "user.role_changed");
  assert.ok(job, "role change announced");
  assert.deepEqual(job.params, { username: "admin-b", fromRole: "admin", toRole: "manager", actor: "admin-a" });
  assert.equal(String(job.actor), String(actor._id), "the author is not notified of their own change");
});

test("deactivating an account revokes its notification access", async (t) => {
  const { db, admins, call } = await usersApi(t);
  const [actor, target] = admins;
  t.mock.method(User, "findById", (id) => {
    const doc = db.users.docs.find((user) => String(user._id) === String(id)) || null;
    const value = doc && { ...doc, save: async function save() { Object.assign(doc, this); } };
    const result = Promise.resolve(value);
    result.select = async () => value;
    result.lean = async () => doc;
    return result;
  });
  db.subscriptions.docs.push({ _id: oid(), user: target._id, endpointHash: "h", keys: {}, active: true, tokenVersion: 0 });
  const answer = await call("PUT", `/${target._id}/status`, actor, {});
  assert.equal(answer.status, 200);
  assert.equal(db.subscriptions.docs[0].active, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(db.outbox.docs.some((doc) => doc.type === "user.deactivated"));
});
