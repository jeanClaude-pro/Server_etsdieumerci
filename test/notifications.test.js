const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const mongoose = require("mongoose");
const { once } = require("node:events");

process.env.JWT_SECRET = process.env.JWT_SECRET || "notification-test-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY = process.env.RECEIPT_TOKEN_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString("base64");

const webpush = require("web-push");
const RevokedToken = require("../models/RevokedToken");
const SessionActivity = require("../models/SessionActivity");
const NotificationOutbox = require("../models/NotificationOutbox");
const { loadNotificationConfig, setNotificationConfigForTests } = require("../utils/notifications/config");
const registry = require("../utils/notifications/registry");
const service = require("../utils/notifications/service");
const hub = require("../utils/notifications/hub");
const { backoffDelay, createWorker } = require("../utils/notifications/worker");
const { businessDateEnd, businessDateStart, currentBusinessDate, nextBusinessDate } = require("../utils/queryHelpers");
const {
  allowedHost,
  classifyPushError,
  hashEndpoint,
  setPushSenderForTests,
  validateSubscription,
} = require("../utils/notifications/webPush");
const { TITLES, pushTextFor } = require("../utils/notifications/pushText");
const { installFakeNotificationDb } = require("./helpers/fakeNotificationDb");
const { tokenFor } = require("./helpers/auth");

const vapid = webpush.generateVAPIDKeys();
const baseEnv = {
  VAPID_PUBLIC_KEY: vapid.publicKey,
  VAPID_PRIVATE_KEY: vapid.privateKey,
  VAPID_SUBJECT: "mailto:admin@example.com",
};
setNotificationConfigForTests(loadNotificationConfig(baseEnv));
test.after(() => setNotificationConfigForTests(null));

const oid = () => new mongoose.Types.ObjectId();
const ROLES = ["admin", "manager", "cashier_supervisor", "inventory_manager", "staff"];

function browserSubscription(host = "fcm.googleapis.com") {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint: `https://${host}/fcm/send/${crypto.randomBytes(12).toString("hex")}`,
    keys: {
      p256dh: ecdh.getPublicKey().toString("base64url"),
      auth: crypto.randomBytes(16).toString("base64url"),
    },
  };
}

function job(type, { resourceId = oid().toString(), occurrence = oid().toString(), params = {}, actor = null } = {}) {
  return {
    _id: oid(),
    eventKey: registry.dedupeKeyFor(type, { resourceId, occurrence }),
    type,
    resourceId,
    params,
    actor,
    attempts: 1,
    createdAt: new Date(),
  };
}

// ---------------------------------------------------------------- registry

test("the four prohibited events are not in the registry and cannot be enqueued under any alias", async (t) => {
  for (const type of registry.PROHIBITED_EVENT_TYPES) {
    assert.equal(registry.eventDefinition(type), null, type);
    assert.equal(registry.isProhibitedEventType(type), true, type);
  }
  for (const alias of [
    "sale.registered", "sale.new", "sale.recorded", "stock.low", "inventory.stock_warning",
    "inventory.low-stock", "product.reorder", "security.login_failed", "audit.suspicious",
    "payment.approved", "receipt.payment_confirmed", "payment.received",
  ]) {
    assert.equal(registry.isProhibitedEventType(alias), true, alias);
  }
  for (const type of Object.keys(registry.EVENTS)) {
    assert.equal(registry.isProhibitedEventType(type), false, `${type} looks like a prohibited event`);
  }

  let writes = 0;
  t.mock.method(NotificationOutbox, "updateOne", async () => { writes += 1; });
  t.mock.method(console, "error", () => {});
  for (const type of [...registry.PROHIBITED_EVENT_TYPES, "sale.registered", "inventory.stock_warning", "unknown.event"]) {
    assert.equal(await service.enqueueNotification(type, { resourceId: oid() }), null);
  }
  assert.equal(writes, 0, "no outbox job may be written for a prohibited or unknown event");
});

test("no source file enqueues an event outside the registry, and new sales / payment approvals never notify", () => {
  const root = path.join(__dirname, "..");
  const files = ["routes", "utils"].flatMap(function walk(dir) {
    return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : entry.name.endsWith(".js") ? [path.join(dir, entry.name)] : []);
  });
  const used = new Set();
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    for (const match of source.matchAll(/enqueueNotification\(\s*"([^"]+)"/g)) used.add(match[1]);
  }
  assert.ok(used.size >= 15);
  for (const type of used) {
    assert.ok(registry.eventDefinition(type), `${type} is not registered`);
    assert.equal(registry.isProhibitedEventType(type), false, type);
  }

  const sales = fs.readFileSync(path.join(root, "routes/sales.js"), "utf8");
  const createSale = sales.slice(sales.indexOf('router.post("/", authMiddleware'), sales.indexOf('router.get("/expenses/all"'));
  assert.ok(createSale.length > 1000);
  assert.doesNotMatch(createSale, /enqueueNotification/, "recording a sale must not notify");
  const approve = sales.slice(sales.indexOf('"/receipt/approve"'), sales.indexOf('"/receipt/verify"'));
  const approvedBranch = approve.slice(0, approve.indexOf("const existing"));
  assert.doesNotMatch(approvedBranch, /enqueueNotification|notifyInvalidReceipt/, "a confirmed payment must not notify");

  const dashboard = fs.readFileSync(path.join(root, "routes/dashboard.js"), "utf8");
  assert.doesNotMatch(dashboard, /enqueueNotification/, "stock alerts stay on the dashboard only");
  const auditTrail = fs.readFileSync(path.join(root, "middleware/auditTrail.js"), "utf8");
  assert.doesNotMatch(auditTrail, /enqueueNotification|notifications/, "security events stay in the audit log only");
});

test("every event has a safe route and bilingual, detail-free push texts", () => {
  for (const [type, definition] of Object.entries(registry.EVENTS)) {
    const route = registry.routeFor(type, oid().toString());
    assert.ok(registry.isSafeRoute(route), `${type} → ${route}`);
    assert.ok(TITLES[type]?.fr && TITLES[type]?.en, `${type} push title`);
    const fr = pushTextFor(type, definition.priority, "fr");
    const en = pushTextFor(type, definition.priority, "en");
    assert.notEqual(fr.title, en.title);
    assert.doesNotMatch(fr.body + en.body, /\{|\$|\d/);
  }
  assert.equal(registry.isSafeRoute("https://evil.example/"), false);
  assert.equal(registry.isSafeRoute("//evil.example"), false);
  assert.equal(registry.isSafeRoute("/sales?sale=javascript:alert(1)"), false);
  assert.equal(pushTextFor("sale.edit_requested", "high", "fr").title, "Demande de modification de vente");
  assert.equal(pushTextFor("sale.edit_requested", "high", "fr").body, "Une nouvelle demande nécessite votre attention.");
});

test("deduplication keys are stable per event and cooldown windows group repeats", () => {
  const resourceId = oid().toString();
  assert.equal(
    registry.dedupeKeyFor("sale.voided", { resourceId }),
    registry.dedupeKeyFor("sale.voided", { resourceId, occurrence: "ignored" })
  );
  assert.notEqual(
    registry.dedupeKeyFor("sale.edit_requested", { resourceId, occurrence: "a" }),
    registry.dedupeKeyFor("sale.edit_requested", { resourceId, occurrence: "b" })
  );
  assert.throws(() => registry.dedupeKeyFor("sale.edit_requested", { resourceId }));
  const start = 1_700_000_000_000;
  const window = registry.EVENTS["verification.invalid_receipt"].cooldownMs;
  const at = (offset) => registry.dedupeKeyFor("verification.invalid_receipt", {
    resourceId, occurrence: "exit-cancelled", now: Math.floor(start / window) * window + offset,
  });
  assert.equal(at(0), at(window - 1));
  assert.notEqual(at(0), at(window));
});

test("only declared, short, primitive parameters are stored", () => {
  const params = registry.cleanParams("sale.voided", {
    saleNumber: "V-001", actor: "x".repeat(500), customer: { name: "secret" }, total: 123,
  });
  assert.deepEqual(Object.keys(params).sort(), ["actor", "saleNumber"]);
  assert.equal(params.actor.length, 80);
});

test("configuration is validated at startup", () => {
  assert.equal(loadNotificationConfig({}).push.enabled, false);
  assert.equal(loadNotificationConfig({}).enabled, true);
  assert.equal(loadNotificationConfig(baseEnv).push.enabled, true);
  assert.equal(loadNotificationConfig({ ...baseEnv, WEB_PUSH_ENABLED: "false" }).push.enabled, false);
  assert.throws(() => loadNotificationConfig({ VAPID_PUBLIC_KEY: vapid.publicKey }), /together/);
  assert.throws(() => loadNotificationConfig({ ...baseEnv, VAPID_SUBJECT: "admin" }), /VAPID_SUBJECT/);
  assert.throws(() => loadNotificationConfig({ NOTIFICATION_MAX_PER_ADMIN: "10" }), /NOTIFICATION_MAX_PER_ADMIN/);
  assert.throws(() => loadNotificationConfig({ NOTIFICATION_PAGE_SIZE: "50", NOTIFICATION_MAX_PAGE_SIZE: "20" }));
});

// ------------------------------------------------------ push subscriptions

test("push subscriptions are restricted to real browser push services (SSRF protection)", () => {
  const valid = browserSubscription();
  assert.equal(validateSubscription(valid).endpoint, valid.endpoint);
  for (const host of ["updates.push.services.mozilla.com", "web.push.apple.com", "wns2-par02p.notify.windows.com"]) {
    assert.ok(validateSubscription(browserSubscription(host)));
  }
  const bad = [
    { ...valid, endpoint: valid.endpoint.replace("https:", "http:") },
    { ...valid, endpoint: "https://127.0.0.1/push" },
    { ...valid, endpoint: "https://localhost/push" },
    { ...valid, endpoint: "https://169.254.169.254/latest/meta-data" },
    { ...valid, endpoint: "https://fcm.googleapis.com.evil.example/x" },
    { ...valid, endpoint: "https://evilfcm.googleapis.com.example/x" },
    { ...valid, endpoint: "https://fcm.googleapis.com:8443/x" },
    { ...valid, endpoint: "https://user:pass@fcm.googleapis.com/x" },
    { ...valid, keys: { ...valid.keys, p256dh: "short" } },
    { ...valid, keys: { ...valid.keys, auth: "!!" } },
    { endpoint: valid.endpoint },
    null,
  ];
  for (const subscription of bad) assert.throws(() => validateSubscription(subscription), JSON.stringify(subscription)?.slice(0, 60));
  assert.equal(allowedHost("android.googleapis.com"), true);
  assert.equal(allowedHost("googleapis.com"), false);
  assert.equal(allowedHost("custom.push.example", ["push.example"]), true);
});

test("permanent push failures forget the device, temporary ones are retried", () => {
  for (const statusCode of [404, 410, 400, 401, 403, 413]) assert.equal(classifyPushError({ statusCode }), "gone");
  for (const statusCode of [429, 500, 502, 503, undefined]) assert.equal(classifyPushError({ statusCode }), "retry");
});

test("retries use bounded exponential backoff with jitter", () => {
  assert.equal(backoffDelay(1, () => 0.5), 5000);
  assert.equal(backoffDelay(2, () => 0.5), 10000);
  assert.ok(backoffDelay(20, () => 0.5) <= 30 * 60 * 1000);
  const low = backoffDelay(3, () => 0);
  const high = backoffDelay(3, () => 1);
  assert.ok(low < 20000 && high > 20000 && low >= 15000 && high <= 25000);
});

// ---------------------------------------------- service on a fake database

function adminFixture(t, extraUsers = []) {
  const admins = [
    { _id: oid(), username: "admin-a", email: "a@x.test", role: "admin" },
    { _id: oid(), username: "admin-b", email: "b@x.test", role: "admin" },
  ];
  const others = ROLES.filter((role) => role !== "admin").map((role) => ({
    _id: oid(), username: role, email: `${role}@x.test`, role,
  }));
  const db = installFakeNotificationDb(t, { users: [...admins, ...others, ...extraUsers] });
  return { db, admins, others };
}

test("an event reaches every active administrator except its author, once, and never another role", async (t) => {
  const { db, admins, others } = adminFixture(t, [
    { _id: oid(), username: "old-admin", email: "o@x.test", role: "admin", isActive: false },
  ]);
  const event = job("sale.voided", { actor: admins[0]._id, params: { saleNumber: "V-7", actor: "admin-a" } });
  await service.processOutboxJob(event);
  await service.processOutboxJob({ ...event, fannedOutAt: null }); // retried fan-out
  const recipients = db.notifications.docs.map((doc) => String(doc.recipient));
  assert.deepEqual(recipients, [String(admins[1]._id)]);
  for (const other of others) assert.ok(!recipients.includes(String(other._id)));
  const [stored] = db.notifications.docs;
  assert.equal(stored.priority, "normal");
  assert.equal(stored.category, "sales");
  assert.deepEqual(stored.params, { saleNumber: "V-7", actor: "admin-a" });
  assert.equal(stored.expiresAt.getTime(), businessDateEnd(currentBusinessDate()).getTime(), "until the end of the day");
});

test("enqueueing the same event twice writes one outbox job; a failing outbox never throws", async (t) => {
  const { db } = adminFixture(t);
  const resourceId = oid();
  await service.enqueueNotification("sale.voided", { resourceId });
  await service.enqueueNotification("sale.voided", { resourceId });
  assert.equal(db.outbox.docs.length, 1);

  t.mock.method(NotificationOutbox, "updateOne", async () => { throw new Error("database down"); });
  t.mock.method(console, "error", () => {});
  assert.equal(await service.enqueueNotification("sale.deleted", { resourceId }), null);
});

test("inside a transaction the outbox write belongs to it and errors abort it", async (t) => {
  adminFixture(t);
  const session = { once: (event, fn) => { session.ended = fn; } };
  let seen;
  t.mock.method(NotificationOutbox, "updateOne", async (_filter, _update, options) => { seen = options; });
  await service.enqueueNotification("sale.voided", { resourceId: oid() }, { session });
  assert.equal(seen.session, session);
  assert.equal(typeof session.ended, "function", "the worker is woken when the transaction ends");

  t.mock.method(NotificationOutbox, "updateOne", async () => { throw new Error("write conflict"); });
  await assert.rejects(service.enqueueNotification("sale.voided", { resourceId: oid() }, { session }));
});

test("read, unread, read-all, delete and clear keep an exact unread count and a rising revision", async (t) => {
  const { db, admins } = adminFixture(t);
  const me = admins[1]._id;
  for (let i = 0; i < 3; i += 1) await service.processOutboxJob(job("expense.recorded", { actor: admins[0]._id }));
  assert.deepEqual(await service.syncState(me), { rev: 3, unread: 3 });

  const ids = db.notifications.docs.map((doc) => String(doc._id));
  const read = await service.markRead(me, ids[0]);
  assert.equal(read.unread, 2);
  assert.equal(read.rev, 4);
  const readDoc = db.notifications.docs.find((doc) => String(doc._id) === ids[0]);
  assert.equal(readDoc.expiresAt.getTime(), businessDateEnd(currentBusinessDate()).getTime(), "reading does not keep it longer");

  const again = await service.markRead(me, ids[0]);
  assert.equal(again.changed, false);
  assert.equal(again.rev, 4, "a repeated click changes nothing");

  const unread = await service.markUnread(me, ids[0]);
  assert.equal(unread.unread, 3);
  assert.ok(unread.rev > read.rev);

  const all = await service.markAllRead(me);
  assert.equal(all.updated, 3);
  assert.equal(all.unread, 0);

  await service.markUnread(me, ids[1]);
  const deleted = await service.deleteNotification(me, ids[1]);
  assert.equal(deleted.unread, 0);
  const cleared = await service.clearRead(me);
  assert.equal(cleared.deleted, 2);
  assert.equal(db.notifications.docs.length, 0);
});

test("an administrator can never read or change another administrator's notifications", async (t) => {
  const { db, admins } = adminFixture(t);
  await service.processOutboxJob(job("expense.recorded", { actor: admins[0]._id }));
  const [theirs] = db.notifications.docs; // belongs to admin-b
  const intruder = admins[0]._id;
  assert.equal(await service.findOwn(intruder, String(theirs._id)), null);
  assert.equal(await service.markRead(intruder, String(theirs._id)), null);
  assert.equal(await service.markUnread(intruder, String(theirs._id)), null);
  assert.equal(await service.deleteNotification(intruder, String(theirs._id)), null);
  assert.equal(theirs.readAt, null);
  assert.equal(db.notifications.docs.length, 1);
  assert.equal(await service.findOwn(admins[1]._id, "not-an-id"), null);
});

test("expired notifications disappear from lists and counts before MongoDB removes them", async (t) => {
  const { db, admins } = adminFixture(t);
  const me = admins[1]._id;
  await service.processOutboxJob(job("expense.recorded", { actor: admins[0]._id }));
  await service.processOutboxJob(job("expense.recorded", { actor: admins[0]._id }));
  db.notifications.docs[0].expiresAt = new Date(Date.now() - 1000);
  assert.equal(await service.unreadCount(me), 1);
  const page = await service.listNotifications(me, service.parseListQuery({}));
  assert.equal(page.items.length, 1);
  assert.equal(await service.markRead(me, String(db.notifications.docs[0]._id)), null);
});

test("each business day starts without any notification, whatever was read, and says so once", async (t) => {
  const { db, admins } = adminFixture(t);
  const [author, me] = admins.map(({ _id }) => _id);
  await service.processOutboxJob(job("expense.recorded", { actor: author }));
  await service.processOutboxJob(job("sale.voided", { actor: author }));
  await service.markRead(me, String(db.notifications.docs[0]._id));
  const day = currentBusinessDate();
  const endOfDay = businessDateEnd(day);
  // Kept 90 days by the former version: gone as well.
  db.notifications.docs[1].expiresAt = new Date(Date.now() + 90 * 86400000);

  assert.deepEqual(await service.startNewDay(), { day, deleted: 0 }, "the same day keeps them");
  assert.equal(db.notifications.docs.length, 2);
  const { rev } = await service.syncState(me);

  const morning = new Date(endOfDay.getTime() + 1);
  assert.equal(await service.unreadCount(me, morning), 0, "not counted from midnight, deleted or not yet");
  const events = [];
  t.mock.method(hub, "publish", (user, event, data) => { events.push([String(user), event, data]); });
  assert.deepEqual(await service.startNewDay(morning), { day: nextBusinessDate(day), deleted: 2 });
  assert.equal(db.notifications.docs.length, 0);
  assert.deepEqual(events, [[String(me), "sync", { rev: rev + 1, unread: 0, newDay: true }]]);
  await service.startNewDay(morning); // another instance, or a restart
  assert.equal(events.length, 1);
});

test("the worker starts the day once, before the jobs, and tries again after a failure", async (t) => {
  const { db } = adminFixture(t);
  t.mock.method(console, "error", () => {});
  await service.enqueueNotification("sale.voided", { resourceId: oid() });
  await service.enqueueNotification("sale.voided", { resourceId: oid() });
  const steps = [];
  const worker = createWorker({
    workerId: "day",
    process: async () => { steps.push("job"); },
    newDay: async () => { steps.push("day"); if (steps.length === 1) throw new Error("database down"); return { day: currentBusinessDate() }; },
  });
  worker.start();
  for (let i = 0; i < 40 && db.outbox.docs.some((doc) => doc.status !== "done"); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  worker.poke();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await worker.stop();
  assert.equal(steps[0], "day");
  assert.deepEqual([steps.filter((step) => step === "day").length, steps.filter((step) => step === "job").length], [2, 2]);
});

test("cursor pagination is stable, bounded and filterable", async (t) => {
  const { db, admins } = adminFixture(t);
  const me = admins[1]._id;
  const base = businessDateStart(currentBusinessDate()).getTime();
  for (let i = 0; i < 25; i += 1) {
    db.notifications.docs.push({
      _id: oid(), recipient: me, type: i % 2 ? "sale.voided" : "expense.recorded",
      category: i % 2 ? "sales" : "finance", priority: "normal", resourceType: i % 2 ? "sale" : "expense",
      resourceId: oid().toString(), dedupeKey: `k${i}`, readAt: i < 5 ? new Date() : null,
      // Several items share a timestamp: the _id breaks the tie.
      createdAt: new Date(base + Math.floor(i / 3) * 1000), expiresAt: new Date(Date.now() + 86400000),
    });
  }
  const seen = [];
  let cursor;
  do {
    const page = await service.listNotifications(me, service.parseListQuery({ limit: "7", ...(cursor ? { cursor } : {}) }));
    assert.ok(page.items.length <= 7);
    seen.push(...page.items);
    cursor = page.nextCursor;
    assert.equal(Boolean(cursor), page.hasMore);
  } while (cursor);
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen.map((item) => item.id)).size, 25, "no item twice");
  for (let i = 1; i < seen.length; i += 1) {
    const a = new Date(seen[i - 1].createdAt).getTime();
    const b = new Date(seen[i].createdAt).getTime();
    assert.ok(a > b || (a === b && seen[i - 1].id > seen[i].id), "newest first, ties by id");
  }

  assert.equal(service.parseListQuery({ limit: "500" }).limit, 50, "maximum page size");
  assert.equal(service.parseListQuery({}).limit, 20, "default page size");
  assert.deepEqual(service.parseListQuery({ cursor: "garbage!" }).errors, ["cursor"]);
  assert.deepEqual(service.parseListQuery({ category: "$where" }).errors, ["category"]);
  assert.deepEqual(service.parseListQuery({ from: "2026-02-30" }).errors, ["date"]);

  const unread = await service.listNotifications(me, service.parseListQuery({ status: "unread", category: "sales", limit: "50" }));
  assert.ok(unread.items.every((item) => !item.read && item.category === "sales"));
  const read = await service.listNotifications(me, service.parseListQuery({ status: "read", limit: "50" }));
  assert.equal(read.items.length, 5);
  assert.ok(unread.items.every((item) => item.route && registry.isSafeRoute(item.route)));
});

test("the per-administrator cap removes expired, then read, then low/normal items — never pending high-priority ones", async (t) => {
  const { db, admins } = adminFixture(t);
  const me = admins[1]._id;
  const config = { ...loadNotificationConfig(baseEnv), maxPerAdmin: 50 };
  const add = (priority, readAt, n, extra = {}) => {
    for (let i = 0; i < n; i += 1) {
      db.notifications.docs.push({
        _id: oid(), recipient: me, type: "sale.voided", category: "sales", priority, resourceType: "sale",
        dedupeKey: crypto.randomUUID(), readAt, createdAt: new Date(Date.now() - (n - i) * 1000),
        expiresAt: new Date(Date.now() + 86400000), ...extra,
      });
    }
  };
  add("high", null, 30);
  add("normal", new Date(), 10);
  add("low", null, 10);
  add("normal", null, 10);
  add("normal", null, 5, { expiresAt: new Date(Date.now() - 1) });
  assert.equal(db.notifications.docs.length, 65);
  const removed = await service.enforceCap(me, config);
  assert.equal(removed, 15);
  const left = db.notifications.docs;
  assert.equal(left.length, 50);
  assert.equal(left.filter((doc) => doc.priority === "high" && !doc.readAt).length, 30);
  assert.equal(left.filter((doc) => doc.readAt).length, 0);
  assert.equal(left.filter((doc) => doc.expiresAt <= new Date()).length, 0);

  add("high", null, 40);
  await service.enforceCap(me, config);
  assert.equal(db.notifications.docs.filter((doc) => doc.priority === "high").length, 70, "pending approvals are kept");
});

// ------------------------------------------------------------- push delivery

test("device pushes are private, revalidated at delivery time and duplicate-resistant", async (t) => {
  const { db, admins } = adminFixture(t);
  const [author, reader] = admins;
  const sent = [];
  setPushSenderForTests(async (subscription, payload, options) => {
    sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload), options });
    if (subscription.endpoint.includes("gone")) throw Object.assign(new Error("Gone"), { statusCode: 410 });
    if (subscription.endpoint.includes("flaky")) throw Object.assign(new Error("Unavailable"), { statusCode: 503 });
    return { statusCode: 201 };
  });
  t.after(() => setPushSenderForTests(null));
  const device = (user, label, extra = {}) => {
    const subscription = browserSubscription();
    subscription.endpoint += `-${label}`;
    db.subscriptions.docs.push({
      _id: oid(), user: user._id, endpoint: subscription.endpoint, endpointHash: hashEndpoint(subscription.endpoint),
      keys: subscription.keys, lang: "fr", tokenVersion: 0, active: true, ...extra,
    });
  };
  device(reader, "phone");
  device(reader, "gone");
  device(reader, "old-session", { tokenVersion: -1 });
  device(author, "author-phone");

  const event = job("sale.edit_requested", { params: { saleNumber: "V-42", requestedBy: "manager" } });
  await service.processOutboxJob(event);
  const reach = sent.map((entry) => entry.endpoint);
  assert.ok(reach.some((endpoint) => endpoint.endsWith("-phone")));
  assert.ok(reach.some((endpoint) => endpoint.endsWith("-author-phone")), "no actor: every admin is told");
  assert.ok(!reach.some((endpoint) => endpoint.endsWith("-old-session")), "revoked session devices get nothing");

  const payload = sent.find((entry) => entry.endpoint.endsWith("-phone")).payload;
  assert.equal(payload.title, "Demande de modification de vente");
  assert.equal(payload.body, "Une nouvelle demande nécessite votre attention.");
  assert.doesNotMatch(JSON.stringify(payload), /V-42|manager/, "no business detail on the lock screen");
  assert.match(payload.url, /^\/notifications\?open=[a-f0-9]{24}$/);
  assert.equal(payload.priority, "high");
  assert.equal(payload.renotify, true);
  assert.equal(typeof payload.rev, "number");
  assert.equal(typeof payload.unread, "number");
  assert.equal(sent.find((entry) => entry.endpoint.endsWith("-phone")).options.urgency, "high");

  const gone = db.subscriptions.docs.find((doc) => doc.endpoint.endsWith("-gone"));
  assert.equal(gone.active, false);
  assert.ok(gone.expiresAt > new Date(), "inactive devices expire later (TTL)");
  assert.equal(db.subscriptions.docs.find((doc) => doc.endpoint.endsWith("-old-session")).active, false);

  // Retry of the same job: devices already reached are skipped.
  const deliveredTo = sent.filter((entry) => !entry.endpoint.endsWith("-gone"))
    .map((entry) => String(db.subscriptions.docs.find((doc) => doc.endpoint === entry.endpoint)._id));
  sent.length = 0;
  await service.processOutboxJob({ ...event, fannedOutAt: new Date(), deliveredTo });
  assert.equal(sent.length, 0, "a retried job never pushes twice to the same device");
  assert.equal(db.notifications.docs.filter((doc) => doc.dedupeKey === event.eventKey).length, 2);

  device(reader, "flaky");
  await assert.rejects(
    service.processOutboxJob({ ...event, fannedOutAt: new Date(), deliveredTo }),
    service.RetryableJobError
  );
});

test("a demoted administrator receives nothing that was queued before the change", async (t) => {
  const { db, admins } = adminFixture(t);
  const sent = [];
  setPushSenderForTests(async (subscription) => { sent.push(subscription.endpoint); });
  t.after(() => setPushSenderForTests(null));
  const subscription = browserSubscription();
  db.subscriptions.docs.push({
    _id: oid(), user: admins[1]._id, endpoint: subscription.endpoint, endpointHash: hashEndpoint(subscription.endpoint),
    keys: subscription.keys, lang: "en", tokenVersion: 0, active: true,
  });
  db.users.docs.find((user) => String(user._id) === String(admins[1]._id)).role = "manager";
  await service.processOutboxJob(job("sale.voided", { actor: admins[0]._id }));
  assert.equal(sent.length, 0);
  assert.equal(db.notifications.docs.length, 0);
});

test("preferences mute device pushes without hiding in-app notifications", async (t) => {
  const { db, admins } = adminFixture(t);
  const sent = [];
  setPushSenderForTests(async (subscription) => { sent.push(subscription.endpoint); });
  t.after(() => setPushSenderForTests(null));
  const me = admins[1];
  const subscription = browserSubscription();
  db.subscriptions.docs.push({
    _id: oid(), user: me._id, endpoint: subscription.endpoint, endpointHash: hashEndpoint(subscription.endpoint),
    keys: subscription.keys, lang: "fr", tokenVersion: 0, active: true,
  });
  assert.equal(service.parsePreferences({ mutedCategories: ["nope"] }), null);
  assert.equal(service.parsePreferences({ pushEnabled: "yes" }), null);
  await service.updatePreferences(me._id, service.parsePreferences({ highPriorityOnly: true }));
  await service.processOutboxJob(job("sale.voided", { actor: admins[0]._id }));
  assert.equal(sent.length, 0);
  await service.processOutboxJob(job("sale.edit_requested", { actor: null }));
  assert.equal(sent.length, 1);
  assert.equal(await service.unreadCount(me._id), 2, "the centre still shows both");
  assert.equal(service.pushAllowed(registry.EVENTS["cash.entry_restored"], {}), false, "low priority stays in-app");
});

test("removing the admin role revokes devices, streams and history", async (t) => {
  const { db, admins } = adminFixture(t);
  const me = admins[1]._id;
  await service.processOutboxJob(job("sale.voided", { actor: admins[0]._id }));
  const subscription = browserSubscription();
  db.subscriptions.docs.push({
    _id: oid(), user: me, endpoint: subscription.endpoint, endpointHash: hashEndpoint(subscription.endpoint),
    keys: subscription.keys, lang: "fr", tokenVersion: 0, active: true,
  });
  const closed = [];
  const fakeRes = { write: () => true, end: () => closed.push("end") };
  hub.openStream(String(me), fakeRes, { maxPerUser: 2, maxTotal: 10 });
  await service.revokeNotificationAccess(me, "role_changed");
  assert.equal(db.subscriptions.docs[0].active, false);
  assert.equal(db.notifications.docs.length, 0);
  assert.equal(hub.hasStreams(String(me)), false);
  assert.deepEqual(closed, ["end"]);
});

// ------------------------------------------------------------------ worker

test("the worker claims each job once, retries with backoff and gives up after the limit", async (t) => {
  const { db } = adminFixture(t);
  setNotificationConfigForTests(loadNotificationConfig({ ...baseEnv, NOTIFICATION_MAX_RETRIES: "2" }));
  t.after(() => setNotificationConfigForTests(loadNotificationConfig(baseEnv)));
  await service.enqueueNotification("sale.voided", { resourceId: oid() });
  let calls = 0;
  const worker = createWorker({
    workerId: "test-worker",
    process: async () => { calls += 1; throw new Error("temporary"); },
  });
  worker.start();
  await new Promise((resolve) => setTimeout(resolve, 700));
  const [stored] = db.outbox.docs;
  assert.equal(calls, 1);
  assert.equal(stored.status, "pending");
  assert.ok(stored.nextAttemptAt > new Date(Date.now() + 2000), "next attempt is delayed");
  stored.nextAttemptAt = new Date(0);
  worker.poke();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await worker.stop();
  assert.equal(calls, 2);
  assert.equal(stored.status, "failed");
  assert.ok(stored.expiresAt > new Date(Date.now() + 6 * 86400000), "failed jobs are kept 7 days");
});

test("an abandoned job is recovered once its lease expires", async (t) => {
  const { db } = adminFixture(t);
  db.outbox.docs.push({
    _id: oid(), eventKey: "x", type: "sale.voided", status: "processing", attempts: 1,
    lockedBy: "crashed", lockedUntil: new Date(Date.now() - 1000), nextAttemptAt: new Date(0),
  });
  const processed = [];
  const worker = createWorker({ workerId: "w2", process: async (claimed) => { processed.push(claimed.lockedBy); } });
  worker.start();
  await new Promise((resolve) => setTimeout(resolve, 700));
  await worker.stop();
  assert.deepEqual(processed, ["w2"]);
  assert.equal(db.outbox.docs[0].status, "done");
  assert.ok(db.outbox.docs[0].expiresAt < new Date(Date.now() + 25 * 3600000), "done jobs expire after 24 h");
});

// ------------------------------------------------------------------- routes

async function startApi(t) {
  t.mock.method(RevokedToken, "exists", async () => null);
  t.mock.method(SessionActivity, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  const app = express();
  app.use(express.json());
  app.use(require("../middleware/security").preventNoSqlInjection);
  app.use("/api/notifications", require("../routes/notifications"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { hub.closeAll(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/api/notifications`;
  const call = async (method, route, user, body) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { "Content-Type": "application/json", ...(user ? { Authorization: `Bearer ${tokenFor(String(user._id))}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, body: json, text, headers: response.headers };
  };
  call.base = base;
  return call;
}

const ENDPOINTS = [
  ["GET", "/"], ["GET", "/unread-count"], ["PATCH", "/read-all"], ["DELETE", "/read"],
  ["GET", "/preferences"], ["PATCH", "/preferences"], ["GET", "/push/public-key"],
  ["POST", "/push/subscribe"], ["DELETE", "/push/subscribe"], ["GET", "/stream"],
  ["GET", `/${"a".repeat(24)}/target`], ["PATCH", `/${"a".repeat(24)}/read`],
  ["PATCH", `/${"a".repeat(24)}/unread`], ["DELETE", `/${"a".repeat(24)}`],
];

test("every notification endpoint refuses anonymous users and every non-admin role", async (t) => {
  const { db, others } = adminFixture(t);
  const call = await startApi(t);
  for (const [method, route] of ENDPOINTS) {
    assert.equal((await call(method, route, null)).status, 401, `${method} ${route} anonymous`);
    for (const user of others) {
      const answer = await call(method, route, user, method === "GET" ? undefined : { subscription: browserSubscription() });
      assert.equal(answer.status, 403, `${method} ${route} as ${user.role}`);
      assert.equal(answer.body.code, "ACCESS_DENIED");
    }
  }
  assert.equal(db.subscriptions.docs.length, 0, "no non-admin device was registered");
});

test("administrators use their own centre; ids, filters and bodies cannot reach another account", async (t) => {
  const { db, admins } = adminFixture(t);
  const call = await startApi(t);
  const [a, b] = admins;
  await service.processOutboxJob(job("expense.recorded", { actor: a._id, params: { expenseId: "EXP-1" } }));
  const [hers] = db.notifications.docs; // b's

  const count = await call("GET", "/unread-count", b);
  assert.equal(count.status, 200);
  assert.equal(count.body.unread, 1);

  const listA = await call("GET", `/?recipient=${b._id}`, a);
  assert.equal(listA.status, 200);
  assert.equal(listA.body.items.length, 0, "a query parameter never selects another recipient");
  assert.equal((await call("PATCH", `/${hers._id}/read`, a, { recipient: String(b._id) })).status, 404);
  assert.equal((await call("DELETE", `/${hers._id}`, a)).status, 404);
  assert.equal((await call("GET", `/${hers._id}/target`, a)).status, 404);
  assert.equal(hers.readAt, null);

  const listB = await call("GET", "/?limit=1000", b);
  assert.equal(listB.status, 200);
  assert.equal(listB.body.items.length, 1);
  assert.equal(listB.body.items[0].params.expenseId, "EXP-1");
  assert.equal((await call("GET", "/?status=$ne", b)).status, 400);
  assert.equal((await call("GET", "/", b, undefined)).body.hasMore, false);
  assert.equal((await call("PATCH", "/not-an-id/read", b)).status, 404);
  assert.equal((await call("PATCH", "/preferences", b, { mutedCategories: { $ne: 1 } })).status, 400);

  const read = await call("PATCH", `/${hers._id}/read`, b);
  assert.equal(read.status, 200);
  assert.equal(read.body.unread, 0);
  assert.equal(read.body.item.read, true);
});

test("a notification whose record was deleted answers RESOURCE_GONE instead of a broken page", async (t) => {
  const { db, admins } = adminFixture(t);
  const call = await startApi(t);
  const Expense = require("../models/Expense");
  t.mock.method(Expense, "exists", async () => null);
  await service.processOutboxJob(job("expense.recorded", { actor: admins[0]._id }));
  const [mine] = db.notifications.docs;
  const answer = await call("GET", `/${mine._id}/target`, admins[1]);
  assert.equal(answer.status, 410);
  assert.equal(answer.body.code, "RESOURCE_GONE");
  assert.ok(mine.readAt, "opening it marks it read");

  t.mock.method(Expense, "exists", async () => ({ _id: mine.resourceId }));
  await service.markUnread(admins[1]._id, String(mine._id));
  const ok = await call("GET", `/${mine._id}/target`, admins[1]);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.route, `/sortiehistory?expense=${mine.resourceId}`);
});

test("device registration is validated, owned by the session and removable only by its owner", async (t) => {
  const { db, admins } = adminFixture(t);
  const call = await startApi(t);
  const subscription = browserSubscription();
  assert.equal((await call("POST", "/push/subscribe", admins[0], { subscription: { ...subscription, endpoint: "https://10.0.0.5/x" } })).status, 400);
  const created = await call("POST", "/push/subscribe", admins[0], { subscription, lang: "en", device: "Pixel\u0007 8" });
  assert.equal(created.status, 201);
  assert.equal(db.subscriptions.docs.length, 1);
  const [stored] = db.subscriptions.docs;
  assert.equal(String(stored.user), String(admins[0]._id));
  assert.equal(stored.lang, "en");
  assert.equal(stored.device, "Pixel  8");
  assert.ok(stored.sessionJti, "bound to the session that registered it");
  assert.equal(stored.endpointHash, hashEndpoint(subscription.endpoint));

  // Another admin cannot remove it…
  await call("DELETE", "/push/subscribe", admins[1], { endpoint: subscription.endpoint });
  assert.equal(stored.active, true);
  // …but the same physical device can move to them (shared device).
  await call("POST", "/push/subscribe", admins[1], { subscription });
  assert.equal(db.subscriptions.docs.length, 1);
  assert.equal(String(db.subscriptions.docs[0].user), String(admins[1]._id));
  await call("DELETE", "/push/subscribe", admins[1], { endpoint: subscription.endpoint });
  assert.equal(db.subscriptions.docs[0].active, false);

  const key = await call("GET", "/push/public-key", admins[0]);
  assert.equal(key.body.publicKey, vapid.publicKey);
  assert.equal(JSON.stringify(key.body).includes(vapid.privateKey), false, "the private key never leaves the server");
});

test("the live stream opens only for administrators, uses the header token and starts with the authoritative count", async (t) => {
  const { admins, others } = adminFixture(t);
  const call = await startApi(t);
  await service.processOutboxJob(job("expense.recorded", { actor: admins[0]._id }));

  const refused = await fetch(`${call.base}/stream`, {
    headers: { Authorization: `Bearer ${tokenFor(String(others[0]._id))}` },
  });
  assert.equal(refused.status, 403);
  await refused.body?.cancel();
  // A token in the URL is never accepted.
  const inUrl = await fetch(`${call.base}/stream?token=${tokenFor(String(admins[1]._id))}`);
  assert.equal(inUrl.status, 401);
  await inUrl.body?.cancel();

  const controller = new AbortController();
  const response = await fetch(`${call.base}/stream`, {
    headers: { Authorization: `Bearer ${tokenFor(String(admins[1]._id))}` },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader();
  let text = "";
  while (!text.includes("event: sync")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString("utf8");
  }
  const data = JSON.parse(text.split("event: sync\ndata: ")[1].split("\n")[0]);
  assert.deepEqual(data, { rev: 1, unread: 1 });
  assert.equal(hub.hasStreams(String(admins[1]._id)), true);

  // A new event is pushed live to the open stream.
  await service.processOutboxJob(job("sale.voided", { actor: admins[0]._id }));
  while (!text.includes("event: notification")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString("utf8");
  }
  assert.match(text, /"type":"sale.voided"/);
  // Demotion closes it from the server side.
  await service.revokeNotificationAccess(admins[1]._id, "role_changed");
  while (!text.includes("event: end")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString("utf8");
  }
  assert.match(text, /"reason":"role_changed"/);
  controller.abort();
});
