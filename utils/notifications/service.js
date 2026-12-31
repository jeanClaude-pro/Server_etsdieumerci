// Notification service: the only code that writes notification data.
//
//   enqueueNotification()  — called by business routes ("this happened").
//                            Writes one outbox job, inside the caller's
//                            transaction when there is one.
//   processOutboxJob()     — called by the worker: per-admin notifications,
//                            live stream events, then device pushes.
//   list / mark / delete   — the administrator's own notification centre.
//
// Every query is scoped to one recipient taken from the authenticated
// session, bounded by an index and by the per-administrator cap.

const mongoose = require("mongoose");
const Notification = require("../../models/Notification");
const NotificationState = require("../../models/NotificationState");
const NotificationOutbox = require("../../models/NotificationOutbox");
const PushSubscription = require("../../models/PushSubscription");
const User = require("../../models/User");
const { businessDateEnd, businessDateOf, businessDateStart } = require("../queryHelpers");
const { notificationConfig } = require("./config");
const {
  CATEGORIES,
  PRIORITIES,
  cleanParams,
  dedupeKeyFor,
  eventDefinition,
  isProhibitedEventType,
  routeFor,
} = require("./registry");
const hub = require("./hub");
const { classifyPushError, sendPush } = require("./webPush");
const { groupedTitle, pushTextFor } = require("./pushText");

const PUBLIC_FIELDS = "type category priority resourceType resourceId params readAt createdAt expiresAt";

// --------------------------------------------------------------- helpers

let pokeWorker = () => {};
/** The worker registers itself here so new jobs are processed promptly. */
function setWorkerPoke(fn) {
  pokeWorker = typeof fn === "function" ? fn : () => {};
}

// Notifications live for one business day, read or not: each day starts with
// none. The business records and the requests waiting for approval are kept.
const dayStart = (now = new Date()) => businessDateStart(businessDateOf(now));
const dayEnd = (now = new Date()) => businessDateEnd(businessDateOf(now));
/** Those of today: the others are gone for every reader, deleted or not yet. */
const ofToday = (now = new Date()) => ({ createdAt: { $gte: dayStart(now) }, expiresAt: { $gt: now } });

function toClientItem(doc) {
  return {
    id: String(doc._id),
    type: doc.type,
    category: doc.category,
    priority: doc.priority,
    resourceType: doc.resourceType,
    resourceId: doc.resourceId || null,
    params: doc.params || {},
    route: routeFor(doc.type, doc.resourceId),
    read: Boolean(doc.readAt),
    readAt: doc.readAt || null,
    createdAt: doc.createdAt,
  };
}

function encodeCursor(doc) {
  return Buffer.from(`${new Date(doc.createdAt).getTime()}.${String(doc._id)}`).toString("base64url");
}

function decodeCursor(value) {
  if (typeof value !== "string" || value.length > 80) return null;
  const [ms, id] = Buffer.from(value, "base64url").toString("utf8").split(".");
  const time = Number(ms);
  if (!Number.isSafeInteger(time) || time <= 0 || !mongoose.isObjectIdOrHexString(id)) return null;
  return { createdAt: new Date(time), id: new mongoose.Types.ObjectId(id) };
}

// Explicit ObjectIds: identical results whether or not Mongoose would cast.
function toObjectId(value) {
  if (value instanceof mongoose.Types.ObjectId) return value;
  return mongoose.isObjectIdOrHexString(String(value)) ? new mongoose.Types.ObjectId(String(value)) : null;
}

function isDuplicateKeyError(error) {
  return error?.code === 11000 || (Array.isArray(error?.writeErrors) && error.writeErrors.every((e) => e.code === 11000));
}

// ------------------------------------------------------------- revisions

/** Raises the administrator's revision; returns the new value. */
async function bumpRevision(userId) {
  const state = await NotificationState.findOneAndUpdate(
    { user: userId },
    { $inc: { rev: 1 }, $set: { origin: hub.INSTANCE_ID } },
    { upsert: true, returnDocument: "after", projection: { rev: 1 }, setDefaultsOnInsert: true }
  ).lean();
  return state?.rev || 0;
}

async function unreadCount(userId, now = new Date()) {
  return Notification.countDocuments({ recipient: userId, readAt: null, ...ofToday(now) });
}

/** Authoritative unread count with the revision it belongs to. */
async function syncState(userId) {
  const state = await NotificationState.findOne({ user: userId }).select("rev").lean();
  const unread = await unreadCount(userId);
  return { rev: state?.rev || 0, unread };
}

/** After a change: new revision, fresh count, and a live event to the admin's streams. */
async function announceChange(userId, detail = {}) {
  const rev = await bumpRevision(userId);
  const unread = await unreadCount(userId);
  hub.publish(userId, "sync", { rev, unread, ...detail });
  return { rev, unread };
}

/**
 * First run of a business day: deletes the notifications of the days before,
 * then tells every administrator once, so that an open bell goes back to zero.
 * Safe with several server instances and after a restart.
 */
async function startNewDay(now = new Date()) {
  const day = businessDateOf(now);
  const { deletedCount = 0 } = await Notification.deleteMany({ createdAt: { $lt: dayStart(now) } });
  const states = await NotificationState.find({ day: { $ne: day } }).select("user").lean();
  for (const { user } of states) {
    const state = await NotificationState.findOneAndUpdate(
      { user, day: { $ne: day } },
      { $set: { day, origin: hub.INSTANCE_ID }, $inc: { rev: 1 } },
      { returnDocument: "after", projection: { rev: 1 } }
    ).lean();
    if (state) hub.publish(user, "sync", { rev: state.rev, unread: await unreadCount(user), newDay: true });
  }
  return { day, deleted: deletedCount };
}

// --------------------------------------------------------------- enqueue

/**
 * Records that a business event happened. Inside a transaction (`session`),
 * the outbox job is part of it: a rollback leaves no trace. Without one, the
 * call never throws — a notification problem must not fail the operation.
 *
 * @param {string} type    registry event type
 * @param {object} input   { resourceId, occurrence, params, actor }
 * @param {object} options { session }
 */
async function enqueueNotification(type, input = {}, { session } = {}) {
  const config = notificationConfig();
  if (!config.enabled) return null;
  const definition = eventDefinition(type);
  if (!definition || isProhibitedEventType(type)) {
    console.error(`Notification refused: ${String(type).slice(0, 60)} is not an allowed event`);
    return null;
  }

  const write = async () => {
    const eventKey = dedupeKeyFor(type, input);
    const actorId = toObjectId(input.actor?._id ?? input.actor ?? "");
    await NotificationOutbox.updateOne(
      { eventKey },
      {
        $setOnInsert: {
          eventKey,
          type,
          resourceId: input.resourceId ? String(input.resourceId) : null,
          params: cleanParams(type, input.params),
          actor: actorId,
          status: "pending",
          attempts: 0,
          nextAttemptAt: new Date(),
        },
      },
      { upsert: true, ...(session ? { session } : {}) }
    );
    return eventKey;
  };

  if (session) {
    const eventKey = await write();
    // Process once the transaction is over (committed: the job is visible;
    // aborted: there is nothing to find).
    if (typeof session.once === "function") session.once("ended", () => pokeWorker());
    return eventKey;
  }
  try {
    const eventKey = await write();
    pokeWorker();
    return eventKey;
  } catch (error) {
    console.error("Notification enqueue failed:", error?.name || "Error");
    return null;
  }
}

/**
 * Same as enqueueNotification, fired after the HTTP response so it adds no
 * latency and can never change the response.
 */
function enqueueAfterResponse(res, type, input) {
  const run = () => { void enqueueNotification(type, input); };
  if (res && typeof res.once === "function" && !res.writableFinished) {
    res.once("finish", () => {
      if (res.statusCode < 400) run();
    });
  } else {
    run();
  }
}

// ------------------------------------------------------ fan-out & cap

/** Active administrators who should receive the event (actor excluded). */
async function eligibleRecipients(actor) {
  const filter = { role: "admin", isActive: true };
  const actorId = actor ? toObjectId(actor) : null;
  if (actorId) filter._id = { $ne: actorId };
  return User.find(filter).select("_id").limit(200).lean();
}

/**
 * Keeps at most `maxPerAdmin` notifications for one administrator. Removes,
 * in order and only as many as needed: expired items, the oldest read items,
 * then the oldest unread low- and normal-priority items. Unread high-priority
 * items (pending approvals) are never removed here.
 */
async function enforceCap(userId, config = notificationConfig()) {
  const limit = config.maxPerAdmin;
  let count = await Notification.countDocuments({ recipient: userId });
  if (count <= limit) return 0;
  let removed = 0;
  const now = new Date();
  const expired = await Notification.deleteMany({ recipient: userId, expiresAt: { $lte: now } });
  removed += expired.deletedCount || 0;
  count -= expired.deletedCount || 0;

  const stages = [
    { readAt: { $ne: null } },
    { readAt: null, priority: "low" },
    { readAt: null, priority: "normal" },
  ];
  for (const stage of stages) {
    if (count <= limit) break;
    const excess = Math.min(count - limit, 500);
    const victims = await Notification.find({ recipient: userId, ...stage })
      .sort({ createdAt: 1, _id: 1 })
      .limit(excess)
      .select("_id")
      .lean();
    if (!victims.length) continue;
    const result = await Notification.deleteMany({ _id: { $in: victims.map((doc) => doc._id) }, recipient: userId });
    removed += result.deletedCount || 0;
    count -= result.deletedCount || 0;
  }
  return removed;
}

/** Phase 1: one notification per eligible admin, idempotent. */
async function fanOut(job, config = notificationConfig()) {
  const definition = eventDefinition(job.type);
  const recipients = await eligibleRecipients(job.actor);
  if (!recipients.length) return [];
  const now = new Date();
  const expiresAt = dayEnd(now);
  const params = cleanParams(job.type, job.params);
  const docs = recipients.map(({ _id }) => ({
    recipient: _id,
    type: job.type,
    category: definition.category,
    priority: definition.priority,
    resourceType: definition.resource,
    resourceId: job.resourceId || null,
    ...(Object.keys(params).length ? { params } : {}),
    dedupeKey: job.eventKey,
    readAt: null,
    expiresAt,
  }));
  try {
    await Notification.insertMany(docs, { ordered: false });
  } catch (error) {
    // Already created by an earlier attempt: that is the expected idempotent path.
    if (!isDuplicateKeyError(error)) throw error;
  }
  const created = await Notification.find({
    recipient: { $in: recipients.map((r) => r._id) },
    dedupeKey: job.eventKey,
  })
    .select(PUBLIC_FIELDS + " recipient")
    .lean();

  const results = [];
  for (const doc of created) {
    const userId = String(doc.recipient);
    await enforceCap(doc.recipient, config);
    const rev = await bumpRevision(doc.recipient);
    const unread = await unreadCount(doc.recipient);
    const item = toClientItem(doc);
    hub.publish(userId, "notification", { item, rev, unread });
    results.push({ userId, item, rev, unread });
  }
  return results;
}

// ------------------------------------------------------------- delivery

function pushAllowed(definition, prefs) {
  if (!definition.push) return false;
  if (prefs && prefs.pushEnabled === false) return false;
  if (prefs?.highPriorityOnly && definition.priority !== "high") return false;
  if (prefs?.mutedCategories?.includes(definition.category)) return false;
  return true;
}

/** Phase 2: device pushes. Returns { delivered, transientFailures }. */
async function deliverPushes(job, fanned, config = notificationConfig()) {
  const definition = eventDefinition(job.type);
  if (!config.push.enabled || !definition?.push || !fanned.length) return { delivered: [], transientFailures: 0 };

  const byUser = new Map(fanned.map((entry) => [entry.userId, entry]));
  const userIds = [...byUser.keys()].map(toObjectId).filter(Boolean);
  // Eligibility is checked again at delivery time: a demoted, deactivated or
  // logged-out administrator receives nothing that was queued earlier.
  const [users, states, subscriptions] = await Promise.all([
    User.find({ _id: { $in: userIds }, role: "admin", isActive: true }).select("_id tokenVersion").lean(),
    NotificationState.find({ user: { $in: userIds } }).select("user prefs").lean(),
    PushSubscription.find({ user: { $in: userIds }, active: true })
      .select("+endpoint user keys lang tokenVersion")
      .limit(500)
      .lean(),
  ]);
  const eligible = new Map(users.map((user) => [String(user._id), Number(user.tokenVersion) || 0]));
  const prefsByUser = new Map(states.map((state) => [String(state.user), state.prefs]));
  const already = new Set(job.deliveredTo || []);
  const delivered = [];
  let transientFailures = 0;

  for (const subscription of subscriptions) {
    const subId = String(subscription._id);
    const userId = String(subscription.user);
    if (already.has(subId)) continue;
    if (!eligible.has(userId)) continue;
    if ((Number(subscription.tokenVersion) || 0) !== eligible.get(userId)) {
      await deactivateSubscriptions({ _id: subscription._id }, "session_revoked", config);
      continue;
    }
    if (!pushAllowed(definition, prefsByUser.get(userId))) continue;

    const entry = byUser.get(userId);
    const high = definition.priority === "high";
    const text = pushTextFor(job.type, definition.priority, subscription.lang);
    const payload = {
      v: 1,
      id: entry.item.id,
      uid: userId,
      type: job.type,
      category: definition.category,
      priority: definition.priority,
      title: high || entry.unread <= 1 ? text.title : groupedTitle(entry.unread, subscription.lang),
      body: text.body,
      // High priority: one system notification per event, with sound.
      // Otherwise: one silent, replaced notification per category.
      tag: high ? `n-${entry.item.id}` : `c-${definition.category}`,
      renotify: high,
      url: `/notifications?open=${entry.item.id}`,
      unread: entry.unread,
      rev: entry.rev,
      ts: Date.now(),
      lang: subscription.lang === "en" ? "en" : "fr",
    };
    try {
      await sendPush(
        { endpoint: subscription.endpoint, keys: subscription.keys },
        payload,
        {
          // A phone switched on tomorrow must not ring for today.
          ttlSeconds: Math.ceil((dayEnd().getTime() - Date.now()) / 1000),
          urgency: high ? "high" : "normal",
          topic: high ? undefined : `c-${definition.category}`,
        }
      );
      delivered.push(subId);
      await PushSubscription.updateOne(
        { _id: subscription._id },
        { $set: { lastSuccessAt: new Date(), failureCount: 0 } }
      );
    } catch (error) {
      if (classifyPushError(error) === "gone") {
        await deactivateSubscriptions({ _id: subscription._id }, `push_${Number(error?.statusCode) || "rejected"}`, config);
      } else {
        transientFailures += 1;
        await PushSubscription.updateOne(
          { _id: subscription._id },
          { $inc: { failureCount: 1 }, $set: { lastFailureAt: new Date() } }
        );
      }
    }
  }
  return { delivered, transientFailures };
}

class RetryableJobError extends Error {}

/** Runs one claimed outbox job end to end. Throws RetryableJobError to retry. */
async function processOutboxJob(job, config = notificationConfig()) {
  const definition = eventDefinition(job.type);
  if (!definition || isProhibitedEventType(job.type)) return { skipped: true };

  let fanned;
  if (!job.fannedOutAt) {
    fanned = await fanOut(job, config);
    await NotificationOutbox.updateOne({ _id: job._id }, { $set: { fannedOutAt: new Date() } });
  } else {
    // Retry after phase 1: reuse the existing notifications.
    const docs = await Notification.find({ dedupeKey: job.eventKey })
      .select(PUBLIC_FIELDS + " recipient")
      .limit(200)
      .lean();
    fanned = [];
    for (const doc of docs) {
      const { rev, unread } = await syncState(doc.recipient);
      fanned.push({ userId: String(doc.recipient), item: toClientItem(doc), rev, unread });
    }
  }

  const { delivered, transientFailures } = await deliverPushes(job, fanned, config);
  if (delivered.length) {
    await NotificationOutbox.updateOne({ _id: job._id }, { $addToSet: { deliveredTo: { $each: delivered } } });
  }
  if (transientFailures > 0) {
    throw new RetryableJobError(`${transientFailures} push deliveries failed`);
  }
  return { recipients: fanned.length, pushed: delivered.length };
}

// ------------------------------------------------------- subscriptions

async function deactivateSubscriptions(filter, reason, config = notificationConfig()) {
  const now = new Date();
  return PushSubscription.updateMany(
    { ...filter, active: true },
    {
      $set: {
        active: false,
        inactiveAt: now,
        inactiveReason: String(reason || "inactive").slice(0, 40),
        expiresAt: new Date(now.getTime() + config.inactiveSubscriptionRetentionMs),
      },
    }
  );
}

/**
 * Removes every notification right of an account that is no longer an
 * active administrator (demotion, deactivation, deletion): devices stop
 * receiving pushes, live streams are closed, and its notification history
 * is deleted so nothing is shown if the account is promoted again later.
 */
async function revokeNotificationAccess(userId, reason = "revoked") {
  if (!userId) return;
  try {
    hub.disconnectUser(userId, reason);
    await deactivateSubscriptions({ user: userId }, reason);
    await Promise.all([
      Notification.deleteMany({ recipient: userId }),
      NotificationState.deleteOne({ user: userId }),
    ]);
  } catch (error) {
    console.error("Notification access revocation failed:", error?.name || "Error");
  }
}

/** Logout of one session: that session's devices stop receiving pushes. */
async function revokeSessionDevices(userId, jti) {
  if (!userId || !jti) return;
  try {
    await deactivateSubscriptions({ user: userId, sessionJti: String(jti) }, "logout");
  } catch (error) {
    console.error("Push device logout failed:", error?.name || "Error");
  }
}

/** "Log out everywhere" / session revocation: every device of the account. */
async function revokeAllDevices(userId, reason = "sessions_revoked") {
  if (!userId) return;
  try {
    hub.disconnectUser(userId, reason);
    await deactivateSubscriptions({ user: userId }, reason);
  } catch (error) {
    console.error("Push device revocation failed:", error?.name || "Error");
  }
}

// ------------------------------------------------------- centre (reads)

function parseListQuery(query = {}, config = notificationConfig()) {
  const errors = [];
  const status = ["all", "unread", "read"].includes(query.status) ? query.status : "all";
  if (query.status !== undefined && !["all", "unread", "read"].includes(query.status)) errors.push("status");
  const category = query.category === undefined || query.category === "" ? null : String(query.category);
  if (category && !CATEGORIES.includes(category)) errors.push("category");
  const priority = query.priority === undefined || query.priority === "" ? null : String(query.priority);
  if (priority && !PRIORITIES.includes(priority)) errors.push("priority");
  let limit = config.pageSize;
  if (query.limit !== undefined) {
    const parsed = Number(query.limit);
    if (!Number.isInteger(parsed) || parsed < 1) errors.push("limit");
    else limit = Math.min(parsed, config.maxPageSize);
  }
  const cursor = query.cursor ? decodeCursor(String(query.cursor)) : null;
  if (query.cursor && !cursor) errors.push("cursor");
  let from = null;
  let to = null;
  try {
    if (query.from) from = businessDateStart(String(query.from));
    if (query.to) to = businessDateEnd(String(query.to));
  } catch {
    errors.push("date");
  }
  if (from && to && from > to) errors.push("date");
  return { errors, status, category, priority, limit, cursor, from, to };
}

async function listNotifications(userId, options) {
  const now = new Date();
  const filter = { recipient: userId, ...ofToday(now) };
  if (options.status === "unread") filter.readAt = null;
  if (options.status === "read") filter.readAt = { $ne: null };
  if (options.category) filter.category = options.category;
  if (options.priority) filter.priority = options.priority;
  if (options.from > filter.createdAt.$gte) filter.createdAt.$gte = options.from;
  if (options.to) filter.createdAt.$lte = options.to;
  if (options.cursor) {
    const { createdAt, id } = options.cursor;
    // Beside the date filter, not instead of it.
    filter.$or = [{ createdAt: { $lt: createdAt } }, { createdAt, _id: { $lt: id } }];
  }
  const docs = await Notification.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(options.limit + 1)
    .select(PUBLIC_FIELDS)
    .lean();
  const hasMore = docs.length > options.limit;
  const page = hasMore ? docs.slice(0, options.limit) : docs;
  return {
    items: page.map(toClientItem),
    nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
    hasMore,
  };
}

async function findOwn(userId, id) {
  const _id = toObjectId(id);
  if (!_id) return null;
  return Notification.findOne({ _id, recipient: userId, ...ofToday() })
    .select(PUBLIC_FIELDS)
    .lean();
}

// ------------------------------------------------------ centre (writes)

async function markRead(userId, id) {
  const doc = await findOwn(userId, id);
  if (!doc) return null;
  if (doc.readAt) return { ...(await syncState(userId)), item: toClientItem(doc), changed: false };
  const now = new Date();
  const updated = await Notification.findOneAndUpdate(
    { _id: doc._id, recipient: userId, readAt: null },
    { $set: { readAt: now } },
    { returnDocument: "after", projection: PUBLIC_FIELDS }
  ).lean();
  if (!updated) return { ...(await syncState(userId)), item: toClientItem({ ...doc, readAt: now }), changed: false };
  const sync = await announceChange(userId, { ids: [String(doc._id)], read: true });
  return { ...sync, item: toClientItem(updated), changed: true };
}

async function markUnread(userId, id) {
  const doc = await findOwn(userId, id);
  if (!doc) return null;
  if (!doc.readAt) return { ...(await syncState(userId)), item: toClientItem(doc), changed: false };
  const updated = await Notification.findOneAndUpdate(
    { _id: doc._id, recipient: userId, readAt: { $ne: null } },
    { $set: { readAt: null } },
    { returnDocument: "after", projection: PUBLIC_FIELDS }
  ).lean();
  if (!updated) return { ...(await syncState(userId)), item: toClientItem({ ...doc, readAt: null }), changed: false };
  const sync = await announceChange(userId, { ids: [String(doc._id)], read: false });
  return { ...sync, item: toClientItem(updated), changed: true };
}

async function markAllRead(userId) {
  const now = new Date();
  const result = await Notification.updateMany(
    { recipient: userId, readAt: null, ...ofToday(now) },
    { $set: { readAt: now } }
  );
  const modified = result.modifiedCount || 0;
  const sync = modified ? await announceChange(userId, { allRead: true }) : await syncState(userId);
  return { ...sync, updated: modified };
}

async function deleteNotification(userId, id) {
  const _id = toObjectId(id);
  if (!_id) return null;
  const result = await Notification.deleteOne({ _id, recipient: userId });
  if (!result.deletedCount) return null;
  return { ...(await announceChange(userId, { ids: [String(id)], deleted: true })), deleted: 1 };
}

async function clearRead(userId) {
  const result = await Notification.deleteMany({ recipient: userId, readAt: { $ne: null } });
  const deleted = result.deletedCount || 0;
  const sync = deleted ? await announceChange(userId, { clearedRead: true }) : await syncState(userId);
  return { ...sync, deleted };
}

// ---------------------------------------------------------- preferences

const DEFAULT_PREFS = Object.freeze({ pushEnabled: true, mutedCategories: [], highPriorityOnly: false });

async function getPreferences(userId) {
  const state = await NotificationState.findOne({ user: userId }).select("prefs").lean();
  return { ...DEFAULT_PREFS, ...(state?.prefs || {}) };
}

function parsePreferences(body = {}) {
  const update = {};
  if (body.pushEnabled !== undefined) {
    if (typeof body.pushEnabled !== "boolean") return null;
    update["prefs.pushEnabled"] = body.pushEnabled;
  }
  if (body.highPriorityOnly !== undefined) {
    if (typeof body.highPriorityOnly !== "boolean") return null;
    update["prefs.highPriorityOnly"] = body.highPriorityOnly;
  }
  if (body.mutedCategories !== undefined) {
    if (!Array.isArray(body.mutedCategories) || body.mutedCategories.length > CATEGORIES.length) return null;
    if (!body.mutedCategories.every((value) => CATEGORIES.includes(value))) return null;
    update["prefs.mutedCategories"] = [...new Set(body.mutedCategories)];
  }
  return Object.keys(update).length ? update : null;
}

async function updatePreferences(userId, update) {
  const state = await NotificationState.findOneAndUpdate(
    { user: userId },
    { $set: update },
    { upsert: true, returnDocument: "after", projection: { prefs: 1 }, setDefaultsOnInsert: true }
  ).lean();
  return { ...DEFAULT_PREFS, ...(state?.prefs || {}) };
}

module.exports = {
  DEFAULT_PREFS,
  RetryableJobError,
  announceChange,
  bumpRevision,
  clearRead,
  decodeCursor,
  deactivateSubscriptions,
  deleteNotification,
  deliverPushes,
  encodeCursor,
  enforceCap,
  enqueueAfterResponse,
  enqueueNotification,
  fanOut,
  findOwn,
  getPreferences,
  listNotifications,
  markAllRead,
  markRead,
  markUnread,
  parseListQuery,
  parsePreferences,
  processOutboxJob,
  pushAllowed,
  revokeAllDevices,
  revokeNotificationAccess,
  revokeSessionDevices,
  setWorkerPoke,
  startNewDay,
  syncState,
  toClientItem,
  toObjectId,
  unreadCount,
  updatePreferences,
};
