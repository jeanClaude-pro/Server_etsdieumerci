process.env.RECEIPT_TOKEN_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { reportsHeaders, tokenFor: sessionToken, mockSessionStore } = require("./helpers/auth");
const { once } = require("node:events");
const CashClosing = require("../models/CashClosing");
const Entry = require("../models/Entry");
const ExchangeRate = require("../models/ExchangeRate");
const User = require("../models/User");
const Sale = require("../models/Sale");
const Expense = require("../models/Expense");
const Loan = require("../models/Loan");
const Creditor = require("../models/Creditor");

// Real HTTP routes, authentication and Mongoose validation; persistence is
// replaced with an in-memory collection so no production database is touched.
test("authenticated entry is saved, searchable, and included in analytics", async (t) => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "entry-flow-test-only";
  t.after(() => { if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret; });
  const userId = "507f1f77bcf86cd799439011";
  const adminId = "507f1f77bcf86cd799439012";
  t.mock.method(User, "findById", async (id) => (String(id) === adminId
    ? { _id: adminId, username: "Owner", role: "admin", isActive: true }
    : { _id: userId, username: "Cashier", role: "manager", isActive: true }));
  t.mock.method(User, "find", () => ({ select: () => ({ lean: async () => [] }) }));
  const rows = [];
  t.mock.method(Entry.prototype, "save", async function () {
    await this.validate();
    this.createdAt = new Date("2026-09-27T22:30:00Z");
    rows.push(this.toObject());
    return this;
  });
  const matches = (filter) => rows.filter(row => row.status === filter.status &&
    row.createdAt >= filter.createdAt.$gte && row.createdAt <= filter.createdAt.$lte &&
    (!filter.$or || filter.$or.some(condition => {
      const [field, rule] = Object.entries(condition)[0];
      if (!rule.$regex) return false;
      const value = field.split(".").reduce((v, key) => v?.[key], row);
      return new RegExp(rule.$regex, rule.$options).test(value || "");
    })));
  t.mock.method(Entry, "find", (filter) => {
    const query = { populate: () => query, select: () => query, sort: () => query, skip: () => query, limit: () => query, lean: async () => matches(filter) };
    return query;
  });
  t.mock.method(Entry, "countDocuments", async filter => matches(filter).length);
  t.mock.method(Entry, "aggregate", async pipeline => {
    const selected = matches(pipeline[0].$match);
    const amount = selected.reduce((sum, row) => sum + row.amount, 0);
    if (pipeline[1].$facet) return [{ totals: [{ totalAmount: amount, activeAmount: amount, activeCount: selected.length }], categories: [], sources: [], paymentMethods: [] }];
    // The starting cash of the day, asked for on its own line.
    if (pipeline[0].$match.classification === "CASH_CARRY_FORWARD") return [];
    assert.equal(pipeline[1].$group.amount.$sum, "$amount");
    return [{ count: selected.length, amount }];
  });
  const nothing = { sort: () => nothing, select: () => nothing, lean: async () => null };
  for (const Model of [Entry, CashClosing]) t.mock.method(Model, "findOne", () => nothing);
  t.mock.method(Sale, "aggregate", () => ({ allowDiskUse: async () => [] }));
  t.mock.method(Expense, "aggregate", async () => []);
  t.mock.method(Loan, "aggregate", async () => []);
  t.mock.method(Creditor, "aggregate", async () => []);
  t.mock.method(ExchangeRate, "getCurrentRate", async () => ({ rate: 2850 }));
  mockSessionStore(t);
  const app = express();
  app.use(express.json());
  app.use("/api/entries", require("../routes/entries"));
  app.use("/api/analytics", require("../routes/analytics"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${sessionToken(userId)}` };
  const body = { amount: 4.21, enteredAmount: 12000, enteredCurrency: "FC", exchangeRate: 2850, source: "Transfert Mobile", category: "Investissement", paymentMethod: "transfer", receivedFrom: { name: "Alice (shop)", phone: "+243123" } };
  const denied = await fetch(`${base}/entries`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(denied.status, 401);
  const created = await fetch(`${base}/entries`, { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal(created.status, 201);
  const saved = await created.json();
  assert.equal(saved.createdBy, userId);
  assert.match(saved.receiptToken, /^ENT:[0-9A-HJKMNP-TV-Z]{16}$/, "the code of the two papers");
  assert.deepEqual(Object.keys(saved.reception).sort(), ["receivedAt", "receivedByName", "status"], "nothing secret is sent");
  assert.equal(saved.status, "active");
  assert.equal(saved.paymentMethod, "transfer");
  assert.equal(saved.amount, 12000 / 2850);
  assert.equal(saved.enteredAmount, 12000);
  const adminHeaders = { ...headers, ...reportsHeaders(sessionToken(adminId)) };
  for (const search of [saved.entryId, "Alice (shop)", "+243123", "Investissement"]) {
    const response = await fetch(`${base}/entries?date=2026-09-28&search=${encodeURIComponent(search)}`, { headers: adminHeaders });
    assert.equal(response.status, 200);
    const history = await response.json();
    assert.equal(history.data[0].entryId, saved.entryId);
    assert.equal(history.summary.totalAmount, 4.21, "to the cent, as shown");
  }
  // Another day is administrator-only (utils/historyScope.js).
  assert.equal((await fetch(`${base}/entries?date=2026-09-28`, { headers })).status, 403);
  // Revenue figures are administrator-only on the server, not just hidden.
  const managerAnalytics = await fetch(`${base}/analytics/summary?date=2026-09-28`, { headers });
  assert.equal(managerAnalytics.status, 403);
  const analytics = await (await fetch(`${base}/analytics/summary?date=2026-09-28`, { headers: adminHeaders })).json();
  assert.equal(analytics.data.totalEntries, saved.amount);
  assert.equal(analytics.data.entryCount, 1);
  assert.equal(analytics.data.netCash, saved.amount);
  assert.equal(analytics.data.totalRevenue, 0);
  rows[0].status = "deleted";
  const afterDeletion = await (await fetch(`${base}/analytics/summary?date=2026-09-28`, { headers: adminHeaders })).json();
  assert.equal(afterDeletion.data.totalEntries, 0);
  assert.equal(afterDeletion.data.entryCount, 0);
  for (const invalid of [{ source: {} }, { category: " " }, { enteredAmount: -1 }, { exchangeRate: 0 }, { receivedFrom: { name: " ", phone: "+243123" } }, { receivedFrom: undefined }]) {
    const response = await fetch(`${base}/entries`, { method: "POST", headers, body: JSON.stringify({ ...body, ...invalid }) });
    assert.equal(response.status, 400);
  }
  // The rate is the server's: another one, sent by an old page or by hand, records nothing.
  for (const exchangeRate of [28.5, 2849, 1e9]) {
    const response = await fetch(`${base}/entries`, { method: "POST", headers, body: JSON.stringify({ ...body, exchangeRate }) });
    assert.deepEqual([response.status, (await response.json()).code], [409, "RATE_CHANGED"]);
  }
  assert.equal(rows.length, 1);
});
