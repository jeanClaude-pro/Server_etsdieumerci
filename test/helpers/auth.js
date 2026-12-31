// Test helpers: real session tokens (same signing rules as production) and an
// in-memory stand-in for the logout list, so route tests need no database.
const generateToken = require("../../utils/generateToken");
const { issueReportsAccess } = require("../../utils/reportsAccess");
const RevokedToken = require("../../models/RevokedToken");
const SessionActivity = require("../../models/SessionActivity");
const PushSubscription = require("../../models/PushSubscription");
const Notification = require("../../models/Notification");
const NotificationState = require("../../models/NotificationState");
const NotificationOutbox = require("../../models/NotificationOutbox");

function tokenFor(id, tokenVersion = 0) {
  return generateToken({ _id: id, tokenVersion });
}

/** Headers of a session that has just confirmed its password for the reports. */
function reportsHeaders(token) {
  return { Authorization: `Bearer ${token}`, "X-Reports-Access": issueReportsAccess(generateToken.verifyToken(token)) };
}

function mockSessionStore(t, revokedJtis = new Set()) {
  t.mock.method(RevokedToken, "exists", async (filter) => (revokedJtis.has(filter?.jti) ? { _id: filter.jti } : null));
  t.mock.method(RevokedToken, "updateOne", async (filter) => {
    revokedJtis.add(filter.jti);
    return { acknowledged: true, upsertedCount: 1 };
  });
  const uses = new Map();
  t.mock.method(SessionActivity, "findOne", ({ jti }) => ({ select: () => ({ lean: async () => uses.get(jti) || null }) }));
  t.mock.method(SessionActivity, "updateOne", async ({ jti }, { $max: { lastUseAt } }) => {
    if (!uses.has(jti) || uses.get(jti).lastUseAt < lastUseAt) uses.set(jti, { lastUseAt });
    return { acknowledged: true };
  });
  mockNotificationStore(t);
  return revokedJtis;
}

// Notification side effects of business routes (outbox writes, device and
// stream revocation) are recorded in memory instead of reaching a database.
function mockNotificationStore(t) {
  const calls = { enqueued: [], revokedDevices: [], deletedNotifications: [] };
  t.mock.method(NotificationOutbox, "updateOne", async (filter, update) => {
    calls.enqueued.push({ eventKey: filter.eventKey, ...(update.$setOnInsert || {}) });
    return { acknowledged: true, upsertedCount: 1 };
  });
  t.mock.method(PushSubscription, "updateMany", async (filter) => {
    calls.revokedDevices.push(filter);
    return { acknowledged: true, modifiedCount: 0 };
  });
  t.mock.method(Notification, "deleteMany", async (filter) => {
    calls.deletedNotifications.push(filter);
    return { acknowledged: true, deletedCount: 0 };
  });
  t.mock.method(NotificationState, "deleteOne", async () => ({ acknowledged: true, deletedCount: 0 }));
  return calls;
}

module.exports = { reportsHeaders, tokenFor, mockSessionStore, mockNotificationStore };
