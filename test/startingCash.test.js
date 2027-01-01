// The cash of a validated closing is the starting budget of the next day, or of
// the day chosen: counted as money in, once, and never listed as an entry.
process.env.JWT_SECRET = process.env.JWT_SECRET || "starting-cash-test-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");

const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const mongoose = require("mongoose");
const { Query, aggregate, updateOne } = require("mingo");
const { reportsHeaders, mockSessionStore, tokenFor } = require("./helpers/auth");
const CashClosing = require("../models/CashClosing");
const CashClosingEvent = require("../models/CashClosingEvent");
const ChangeRequest = require("../models/ChangeRequest");
const Creditor = require("../models/Creditor");
const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const Loan = require("../models/Loan");
const NotificationOutbox = require("../models/NotificationOutbox");
const Sale = require("../models/Sale");
const User = require("../models/User");
const { computeCashFigures } = require("../utils/cashFlow");
const { businessDateEnd, businessDateStart } = require("../utils/queryHelpers");

const [D1, D2, D3] = ["2026-12-01", "2026-12-02", "2026-12-03"];
const range = (from, to = from) => ({ $gte: businessDateStart(from), $lte: businessDateEnd(to) });
const at = (date) => new Date(`${date}T10:00:00+02:00`);
const entry = (amount, date) => ({ entryId: `E${amount}`, status: "active", classification: "EXTERNAL", paymentMethod: "cash", amount, enteredAmount: amount, enteredCurrency: "USD", createdAt: at(date) });
const opening = (amount, from, to, status = "active") => ({
  ...entry(amount, to), status, classification: "CASH_CARRY_FORWARD", createdAt: businessDateStart(to),
  carryForward: { sourceBusinessDate: from, destinationBusinessDate: to },
});

/** A thenable query: every refinement returns itself. */
function query(run) {
  const chain = { then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject) };
  for (const name of ["session", "select", "lean", "sort", "populate", "skip", "limit", "allowDiskUse"]) chain[name] = () => chain;
  return chain;
}
const copy = (row) => (row ? { ...row } : null);
const found = (rows, filter) => rows.filter((row) => new Query(filter).test(row));

function store(t, { entries = [], closings = [] }) {
  const events = [];
  for (const Model of [Sale, Expense, Loan, Creditor]) t.mock.method(Model, "aggregate", () => query(() => []));
  t.mock.method(Entry, "aggregate", (pipeline) => query(() => aggregate(entries, pipeline)));
  t.mock.method(Entry, "find", (filter) => query(() => found(entries, filter)));
  t.mock.method(Entry, "findOne", (filter) => query(() => copy(found(entries, filter)[0])));
  t.mock.method(Entry, "countDocuments", (filter) => query(() => found(entries, filter).length));
  t.mock.method(Entry, "exists", (filter) => query(() => copy(found(entries, filter)[0])));
  t.mock.method(Entry, "create", async (docs) => docs.map((doc) => { const row = { _id: new mongoose.Types.ObjectId(), status: "active", ...doc }; entries.push(row); return row; }));
  t.mock.method(CashClosing, "findOne", (filter) => query(() => copy(found(closings, filter)[0])));
  t.mock.method(CashClosing, "exists", (filter) => query(() => copy(found(closings, filter)[0])));
  t.mock.method(CashClosing, "findOneAndUpdate", (filter, change) => query(() => { updateOne(closings, filter, change); return copy(found(closings, { _id: filter._id })[0]); }));
  t.mock.method(CashClosingEvent, "create", async (docs) => { events.push(...docs); return docs; });
  t.mock.method(ChangeRequest, "exists", () => query(() => null));
  for (const name of ["create", "insertMany", "updateOne", "findOneAndUpdate"]) t.mock.method(NotificationOutbox, name, () => query(() => ({ upsertedCount: 1 })));
  t.mock.method(mongoose, "startSession", async () => ({ withTransaction: (work) => work(), endSession: async () => {} }));
  return { entries, closings, events };
}

async function serve(t, role = "admin") {
  mockSessionStore(t);
  const id = "a".repeat(24);
  t.mock.method(User, "findById", async () => ({ _id: id, username: "patron", role, isActive: true, tokenVersion: 0, permissions: [], actionPermissions: [] }));
  const app = express();
  app.use(express.json());
  app.use("/api/analytics", require("../routes/analytics"));
  app.use("/api/cash-closings", require("../routes/cashClosings"));
  app.use("/api/entries", require("../routes/entries"));
  const server = app.listen(0);
  await once(server, "listening");
  t.after(() => server.close());
  return async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { ...reportsHeaders(tokenFor(id)), "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
}

const ID = "c".repeat(24);
const submitted = (extra = {}) => ({
  _id: new mongoose.Types.ObjectId(ID), businessDate: D1, closingKey: D1, status: "submitted", revision: 1, reviewRequired: false, carryForwardStatus: "none",
  physicalCashUSD: 300, physicalCashFC: 0, normalizedPhysicalCashUSD: 300, theoreticalNetCashUSD: 300, expectedNativeUSD: 300, expectedNativeFC: 0,
  exchangeRateSnapshot: { rate: 2800 }, calculationVersion: 3, ...extra,
});

test("the starting cash is money in on its day, and never counted twice over several days", async (t) => {
  store(t, { entries: [entry(300, D1), opening(300, D1, D2), entry(50, D2), opening(350, D2, D3), opening(999, D1, D2, "reversed")] });
  const net = async (...days) => (await computeCashFigures(range(...days))).netCash;
  assert.deepEqual(await net(D1), { opening: 0, sales: 0, entries: 300, expenses: 0, netUSD: 300 });
  assert.deepEqual(await net(D2), { opening: 300, sales: 0, entries: 50, expenses: 0, netUSD: 350 });
  assert.equal((await net(D1, D3)).netUSD, 350, "inside the period it is the same money");
  assert.deepEqual([(await net(D2, D3)).opening, (await net(D2, D3)).netUSD], [300, 350]);
});

test("the reports show it apart and count it; the chart adds up to the same total", async (t) => {
  store(t, { entries: [entry(300, D1), opening(300, D1, D3), entry(50, D3)] });
  const api = await serve(t);
  const report = async (q) => (await api("GET", `/analytics/summary?${q}`)).body.data;
  const day = await report(`date=${D3}`);
  assert.deepEqual([day.openingCash, day.totalEntries, day.entryCount, day.netCash], [300, 50, 1, 350]);
  assert.equal((await report(`from=${D2}&to=${D3}`)).netCash, 350, "opened on another day than the first of the period");
  assert.equal((await report(`from=${D1}&to=${D3}`)).netCash, 350);
  const { points } = (await api("GET", `/analytics/timeseries?from=${D2}&to=${D3}`)).body;
  assert.deepEqual(points.map((point) => [point.openingCash, point.entries, point.netCash]), [[0, 0, 0], [300, 50, 350]]);
});

test("the history of entries never shows it, even searched for", async (t) => {
  store(t, { entries: [opening(300, D1, D2), entry(50, D2)] });
  t.mock.method(User, "find", () => query(() => []));
  const api = await serve(t);
  for (const q of [`date=${D2}`, `date=${D2}&status=all`]) {
    const { body } = await api("GET", `/entries?${q}`);
    assert.deepEqual([body.data.map((row) => row.entryId), body.pagination.totalRecords, body.summary.totalAmount], [["E50"], 1, 50]);
    assert.equal("openingCash" in body.summary, false);
  }
});

test("only the validation opens a day: the next one, or the one chosen", async (t) => {
  for (const [body, day] of [[{ cash: "carry" }, D2], [{ cash: "carry", destinationDate: D3 }, D3]]) {
    await t.test(day, async (s) => {
      const db = store(s, { entries: [entry(300, D1)], closings: [submitted()] });
      assert.equal((await computeCashFigures(range(day))).netCash.netUSD, 0, "not validated: counted nowhere");
      const api = await serve(s);
      const answer = await api("POST", `/cash-closings/${ID}/validate`, body);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      const [closing] = db.closings;
      assert.deepEqual([closing.status, closing.carryForwardStatus, closing.carryForwardBusinessDate, closing.carriedForwardUSD], ["validated", "carried_forward", day, 300]);
      assert.deepEqual(db.events.map((event) => event.type), ["validated", "carried_forward"]);
      const { netCash } = await computeCashFigures(range(day));
      assert.deepEqual([netCash.opening, netCash.netUSD], [300, 300]);
      assert.equal((await api("POST", `/cash-closings/${ID}/validate`, body)).status, 409, "once");
      assert.equal(db.entries.length, 2);
    });
  }
});

test("rejected, taken, wrong day, wrong person: no day is opened", async (t) => {
  await t.test("taken", async (s) => {
    const db = store(s, { entries: [entry(300, D1)], closings: [submitted()] });
    const api = await serve(s);
    assert.equal((await api("POST", `/cash-closings/${ID}/validate`, { cash: "carry", destinationDate: D1 })).body.code, "INVALID_DESTINATION");
    assert.equal((await api("POST", `/cash-closings/${ID}/validate`, { cash: "x" })).body.code, "INVALID_CHOICE");
    db.closings[0] = submitted();
    assert.equal((await api("POST", `/cash-closings/${ID}/validate`, { cash: "taken", note: "Banque" })).status, 200);
    assert.deepEqual([db.closings[0].carryForwardStatus, db.closings[0].withdrawalNote, db.entries.length], ["withdrawn", "Banque", 1]);
  });
  await t.test("rejected", async (s) => {
    const db = store(s, { entries: [entry(300, D1)], closings: [submitted()] });
    const api = await serve(s);
    assert.equal((await api("POST", `/cash-closings/${ID}/reject`, { reason: "Mal compté" })).status, 200);
    assert.equal((await api("POST", `/cash-closings/${ID}/carry-forward`)).body.code, "NOT_VALIDATED");
    assert.equal(db.entries.length, 1);
  });
  await t.test("supervisor", async (s) => {
    const db = store(s, { entries: [entry(300, D1)], closings: [submitted()] });
    const api = await serve(s, "cashier_supervisor");
    assert.equal((await api("POST", `/cash-closings/${ID}/validate`, { cash: "carry" })).status, 403);
    assert.equal(db.entries.length, 1);
  });
});

test("the closing shows the amounts of the reports: with the starting cash, and after a late change", async (t) => {
  // Recorded under the former rule: day 2 opened with 300 and took 50 in, net cash written as 50.
  const line = (usd) => ({ count: usd ? 1 : 0, usd, nativeUSD: usd, nativeFC: 0 });
  const former = submitted({
    businessDate: D2, closingKey: D2, calculationVersion: 2, theoreticalNetCashUSD: 50, expectedNativeUSD: 350, physicalCashUSD: 350, normalizedPhysicalCashUSD: 350,
    breakdown: { opening: line(300), netCash: { sales: 0, entries: 50, expenses: 0, netUSD: 50 } },
  });
  const db = store(t, { entries: [opening(300, D1, D2), entry(50, D2)], closings: [former] });
  t.mock.method(CashClosing, "find", () => query(() => db.closings.map(copy)));
  t.mock.method(CashClosing, "countDocuments", () => query(() => 1));
  t.mock.method(CashClosing, "aggregate", () => query(() => db.closings.map(copy)));
  t.mock.method(CashClosingEvent, "find", () => query(() => []));
  const api = await serve(t);
  const amounts = async () => {
    const report = (await api("GET", `/analytics/summary?date=${D2}`)).body.data;
    const { body } = await api("GET", `/cash-closings/${ID}`);
    const { body: { data: [row] } } = await api("GET", "/cash-closings");
    const { body: { data: { days: [day] } } } = await api("GET", `/cash-closings/counted?from=${D2}&to=${D2}`);
    for (const key of ["openingCash", "totalRevenue", "totalEntries", "entryCount", "totalValidatedExpenses", "validatedExpenseCount", "netCash", "totalSales"]) assert.equal(body.report[key], report[key], key);
    const { netCash } = body.reported.breakdown;
    assert.deepEqual([netCash.opening, netCash.sales, netCash.entries, netCash.expenses, netCash.netUSD], [report.openingCash, report.totalRevenue, report.totalEntries, report.totalValidatedExpenses, report.netCash]);
    for (const net of [body.reported.theoreticalNetCashUSD, row.theoreticalNetCashUSD, day.netCashUSD]) assert.equal(net, report.netCash);
    for (const gap of [body.reported.discrepancyUSD, row.discrepancyUSD, day.gapUSD]) assert.equal(gap, 350 - report.netCash);
    return { net: report.netCash, review: body.closing.reviewRequired, kept: body.closing.theoreticalNetCashUSD };
  };
  assert.deepEqual(await amounts(), { net: 350, review: false, kept: 350 }, "the rule changed, not the day");
  db.entries.push(entry(7, D2));
  assert.deepEqual(await amounts(), { net: 357, review: true, kept: 350 }, "a real change: shown at once, and still to be revised");
  assert.equal(db.closings[0].theoreticalNetCashUSD, 50, "the record is not rewritten");
});
