const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const mongoose = require("mongoose");
const { once } = require("node:events");
const { MongoMemoryReplSet } = require("mongodb-memory-server-core");
const { replicaSetOptions } = require("../helpers/mongodbTestConfig");

// End-to-end notification checks on a real single-node replica set: real
// transactions, real unique/TTL indexes and real query plans, through the
// real Express routes. External push delivery is replaced by a recorder.
// Run with: npm run test:integration

process.env.JWT_SECRET = "notification-integration-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");

const ExchangeRate = require("../../models/ExchangeRate");
const Product = require("../../models/Product");
const Sale = require("../../models/Sale");
const StockMovement = require("../../models/StockMovement");
const User = require("../../models/User");
const Customer = require("../../models/Customer");
const Notification = require("../../models/Notification");
const NotificationState = require("../../models/NotificationState");
const NotificationOutbox = require("../../models/NotificationOutbox");
const PushSubscription = require("../../models/PushSubscription");
const generateToken = require("../../utils/generateToken");
const { runTransaction } = require("../../utils/transaction");
const service = require("../../utils/notifications/service");
const { createWorker } = require("../../utils/notifications/worker");
const { loadNotificationConfig, setNotificationConfigForTests } = require("../../utils/notifications/config");
const { setPushSenderForTests } = require("../../utils/notifications/webPush");

let replSet;
let server;
let base;
const users = {};
const tokens = {};
const pushed = [];

test.before(async () => {
  const webpush = require("web-push");
  const keys = webpush.generateVAPIDKeys();
  setNotificationConfigForTests(loadNotificationConfig({
    VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: "mailto:it@example.com",
  }));
  setPushSenderForTests(async (subscription, payload) => { pushed.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) }); });

  replSet = await MongoMemoryReplSet.create(replicaSetOptions());
  await mongoose.connect(replSet.getUri(), { dbName: "notifications-it" });
  await Promise.all([Product, Sale, StockMovement, User, Customer, Notification, NotificationState, NotificationOutbox, PushSubscription]
    .map((Model) => Model.init()));

  for (const [name, role] of [["admin", "admin"], ["admin2", "admin"], ["manager", "manager"], ["cashier", "cashier_supervisor"]]) {
    users[name] = await User.create({ username: `${name}-it`, email: `${name}@it.test`, password: "x", role });
    tokens[name] = generateToken(users[name]);
  }
  await ExchangeRate.create({ rate: 1, createdBy: users.admin._id, effectiveFrom: new Date("2020-01-01") });

  const app = express();
  app.use(express.json());
  app.use("/api/products", require("../../routes/products"));
  app.use("/api/sales", require("../../routes/sales"));
  app.use("/api/notifications", require("../../routes/notifications"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}/api`;
});

test.after(async () => {
  setPushSenderForTests(null);
  setNotificationConfigForTests(null);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

async function api(method, path, body, who = "admin") {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens[who]}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

/** Runs every pending outbox job now. */
async function drainOutbox() {
  const worker = createWorker({ workerId: `it-${crypto.randomUUID()}` });
  worker.start();
  worker.poke();
  for (let i = 0; i < 50; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const open = await NotificationOutbox.countDocuments({ status: { $in: ["pending", "processing"] }, nextAttemptAt: { $lte: new Date() } });
    if (!open) break;
  }
  await worker.stop();
}

async function reset() {
  await Promise.all([Notification, NotificationState, NotificationOutbox, PushSubscription].map((Model) => Model.deleteMany({})));
  pushed.length = 0;
}

test("required indexes exist, including the TTL and duplicate-protection indexes", async () => {
  const indexes = async (Model) => (await Model.collection.indexes()).reduce((map, index) => map.set(index.name, index), new Map());
  const notifications = await indexes(Notification);
  assert.equal(notifications.get("recipient_dedupe_unique").unique, true);
  assert.equal(notifications.get("expires_ttl").expireAfterSeconds, 0);
  assert.ok(notifications.get("recipient_created"));
  assert.ok(notifications.get("recipient_read_created"));
  assert.ok(notifications.size <= 5, "no excess indexes");
  const outbox = await indexes(NotificationOutbox);
  assert.equal(outbox.get("eventKey_1").unique, true);
  assert.equal(outbox.get("expires_ttl").expireAfterSeconds, 0);
  const subscriptions = await indexes(PushSubscription);
  assert.equal(subscriptions.get("endpointHash_1").unique, true);
  assert.equal(subscriptions.get("expires_ttl").expireAfterSeconds, 0);
});

test("a rolled back transaction leaves no outbox job; a committed one notifies the other admins once", async () => {
  await reset();
  const resourceId = new mongoose.Types.ObjectId();
  await assert.rejects(runTransaction(async (session) => {
    await service.enqueueNotification("sale.voided", { resourceId, actor: users.admin._id }, { session });
    throw new Error("business failure after the enqueue");
  }));
  assert.equal(await NotificationOutbox.countDocuments(), 0);

  await runTransaction(async (session) => {
    await service.enqueueNotification("sale.voided", { resourceId, actor: users.admin._id, params: { saleNumber: "V-1" } }, { session });
  });
  assert.equal(await NotificationOutbox.countDocuments(), 1);
  await drainOutbox();
  await drainOutbox(); // a second pass must not duplicate anything
  const created = await Notification.find().lean();
  assert.deepEqual(created.map((doc) => String(doc.recipient)), [String(users.admin2._id)]);
  assert.equal((await NotificationOutbox.findOne().lean()).status, "done");
});

test("recording a sale and approving its payment create no notification; a manager's edit request does", async () => {
  await reset();
  const product = await api("POST", "/products", { name: "Notif fixture", category: "Test", price: 3, stock: 50, unit: "pcs" });
  assert.equal(product.status, 201);
  const sale = await api("POST", "/sales", {
    isWalkIn: true, customer: { name: "Client" }, paymentMethod: "cash", exchangeRate: 1,
    items: [{ productId: product.body._id, quantity: 1, price: 3 }],
  });
  assert.equal(sale.status, 201);
  const approved = await api("POST", "/sales/receipt/approve", { token: sale.body.receiptToken }, "cashier");
  assert.equal(approved.status, 200);
  await drainOutbox();
  assert.equal(await NotificationOutbox.countDocuments(), 0, "new sale / payment confirmed never notify");
  assert.equal(await Notification.countDocuments(), 0);

  const edit = await api("PUT", `/sales/${sale.body._id}`, {
    isWalkIn: true, customer: { name: "Client" }, paymentMethod: "cash", exchangeRate: 1,
    items: [{ productId: product.body._id, quantity: 2, price: 3 }], reason: "Quantité corrigée",
  }, "manager");
  assert.equal(edit.status, 202);
  await drainOutbox();
  const requests = await Notification.find({ type: "sale.edit_requested" }).lean();
  assert.equal(requests.length, 2, "both administrators");
  assert.ok(requests.every((doc) => doc.priority === "high" && doc.resourceId === sale.body._id));

  const list = await api("GET", "/notifications?status=unread", undefined, "admin");
  assert.equal(list.status, 200);
  assert.equal(list.body.unread, 1);
  assert.equal(list.body.items[0].route, `/admin/sale-edit-approvals?sale=${sale.body._id}`);
  assert.equal((await api("GET", "/notifications", undefined, "manager")).status, 403);
});

test("the history query is served by the recipient index", async () => {
  await reset();
  const recipient = users.admin._id;
  const docs = Array.from({ length: 300 }, (_, i) => ({
    recipient, type: "sale.voided", category: "sales", priority: "normal", resourceType: "sale",
    resourceId: new mongoose.Types.ObjectId().toString(), dedupeKey: `perf-${i}`, readAt: i % 3 ? null : new Date(),
    expiresAt: new Date(Date.now() + 86400000), createdAt: new Date(Date.now() - i * 1000),
  }));
  await Notification.collection.insertMany(docs);
  const plan = await Notification.find({ recipient, expiresAt: { $gt: new Date() } })
    .sort({ createdAt: -1, _id: -1 }).limit(21).explain("executionStats");
  const stats = plan.executionStats || plan[0]?.executionStats;
  assert.ok(stats.totalDocsExamined <= 25, `examined ${stats.totalDocsExamined} documents for one page`);
  assert.doesNotMatch(JSON.stringify(plan.queryPlanner?.winningPlan || plan), /COLLSCAN/);
  const unreadPlan = await Notification.find({ recipient, readAt: null, expiresAt: { $gt: new Date() } }).explain("executionStats");
  assert.doesNotMatch(JSON.stringify(unreadPlan.queryPlanner?.winningPlan || unreadPlan), /COLLSCAN/);

  // Measured storage, for the deployment notes.
  const [{ avgObjSize, size, totalIndexSize }] = await Notification.aggregate([{ $collStats: { storageStats: {} } }])
    .then((rows) => rows.map((row) => row.storageStats));
  console.info(`notifications: avg document ${avgObjSize} B, ${size} B data, ${totalIndexSize} B indexes for 300 documents`);
});

test("concurrent read / unread operations keep the unread count exact", async () => {
  await reset();
  for (let i = 0; i < 20; i += 1) {
    await service.enqueueNotification("expense.recorded", { resourceId: new mongoose.Types.ObjectId(), actor: users.admin2._id });
  }
  await drainOutbox();
  const mine = await Notification.find({ recipient: users.admin._id }).select("_id").lean();
  assert.equal(mine.length, 20);
  await Promise.all(mine.map((doc) => service.markRead(users.admin._id, String(doc._id))));
  await Promise.all(mine.slice(0, 7).map((doc) => service.markUnread(users.admin._id, String(doc._id))));
  const state = await service.syncState(users.admin._id);
  assert.equal(state.unread, 7);
  assert.ok(state.rev >= 27);
});

test("yesterday's notifications are deleted, today's stay, and every administrator is told once", async () => {
  await reset();
  await service.enqueueNotification("expense.recorded", { resourceId: new mongoose.Types.ObjectId(), actor: users.admin2._id });
  const worker = createWorker({ workerId: "new-day" });
  worker.start();
  const unread = async () => (await api("GET", "/notifications/unread-count", undefined, "admin")).body;
  for (let i = 0; i < 50 && (await unread()).unread < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  await worker.stop();
  const recipient = users.admin._id;
  const old = (n, readAt) => ({
    recipient, type: "sale.voided", category: "sales", priority: "high", resourceType: "sale", dedupeKey: `old-${n}`, readAt,
    createdAt: new Date(Date.now() - 86400000 * n), expiresAt: new Date(Date.now() + 86400000 * 60),
  });
  await Notification.collection.insertMany([old(1, null), old(2, new Date()), old(40, null)]);
  const before = await unread();
  assert.equal(before.unread, 1, "never shown again, even before they are deleted");
  assert.equal((await api("GET", "/notifications", undefined, "admin")).body.items.length, 1);

  await NotificationState.updateMany({}, { $set: { day: "2020-01-01" } });
  const { deleted } = await service.startNewDay();
  assert.equal(deleted, 3);
  assert.equal(await Notification.countDocuments({ recipient }), 1);
  assert.equal((await unread()).rev, before.rev + 1);
  await Promise.all([service.startNewDay(), service.startNewDay()]);
  assert.equal((await unread()).rev, before.rev + 1);
});
