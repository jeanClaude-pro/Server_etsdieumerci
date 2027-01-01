const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const AuditLog = require("../../models/AuditLog");
const CashClosing = require("../../models/CashClosing");
const CashClosingEvent = require("../../models/CashClosingEvent");
const ChangeRequest = require("../../models/ChangeRequest");
const Entry = require("../../models/Entry");
const ExchangeRate = require("../../models/ExchangeRate");
const Expense = require("../../models/Expense");
const NotificationOutbox = require("../../models/NotificationOutbox");
const Product = require("../../models/Product");
const Sale = require("../../models/Sale");
const StockMovement = require("../../models/StockMovement");
const User = require("../../models/User");
const { businessDateStart } = require("../../utils/queryHelpers");
const { startIntegrationApp } = require("../helpers/integrationApp");

const D1 = "2027-03-01"; // Monday
const D2 = "2027-03-02";
const D3 = "2027-03-03";
const RATE = 2800;
let app;
let admin;
let admin2;
let cashier;
let cashier2;
let manager;
let sequence = 0;

test.before(async () => {
  app = await startIntegrationApp("closing-it");
  const make = async (username, role) => String((await User.create({ username, email: `${username}@it.test`, password: "x", role }))._id);
  admin = await make("patron", "admin");
  admin2 = await make("associe", "admin");
  cashier = await make("superviseur", "cashier_supervisor");
  cashier2 = await make("superviseur2", "cashier_supervisor");
  manager = await make("gerant", "manager");
});
test.after(async () => { await app?.stop(); });
test.beforeEach(async () => {
  await app.settle(60); // let the previous test's background checks end
  for (const Model of [CashClosing, CashClosingEvent, ChangeRequest, Entry, Expense, ExchangeRate, NotificationOutbox, Sale, AuditLog]) {
    await Model.collection.deleteMany({});
  }
  app.at(D1, "18:00");
  await ExchangeRate.create({ rate: RATE, createdBy: admin, effectiveFrom: businessDateStart(D1) });
});

const when = (date, time = "10:00") => new Date(`${date}T${time}:00+02:00`);

// Records as the application stores them.
async function sale(total, { date = D1, method = "cash", paid = true, fc = null, status = "completed", paidAt } = {}) {
  sequence += 1;
  const createdAt = when(date);
  const [doc] = await Sale.create([{
    saleId: `S${sequence}`, saleNumber: `SN${sequence}`, customer: { name: "Client" }, isWalkIn: true, salesPerson: "x", status,
    paymentMethod: method, total, subtotal: total, createdAt,
    items: [{ name: "Sac", quantity: 1, price: total, total, ...(fc ? { enteredCurrency: "FC", enteredPrice: fc } : { enteredCurrency: "USD", enteredPrice: total }) }],
    receiptVerification: { tokenHash: `h${sequence}`, paymentStatus: paid ? "approved" : "pending", approvedAt: paid ? paidAt || createdAt : null },
  }]);
  return doc;
}
async function entry(amount, { date = D1, method = "cash", currency = "USD" } = {}) {
  sequence += 1;
  const usd = currency === "FC" ? amount / RATE : amount;
  const [doc] = await Entry.create([{
    entryId: `E${sequence}`, amount: usd, amountUSD: usd, enteredAmount: amount, enteredCurrency: currency, exchangeRate: RATE,
    source: "Investissement", category: "Investissement", paymentMethod: method, createdBy: admin, createdAt: when(date),
  }]);
  return doc;
}
async function expense(amount, { date = D1, method = "cash", status = "validated", currency = "USD" } = {}) {
  sequence += 1;
  const usd = currency === "FC" ? amount / RATE : amount;
  const [doc] = await Expense.create([{
    expenseId: `X${sequence}`, reason: "Transport", recipientName: "K", recipientPhone: "0", recordedBy: "x", amount: usd, amountUSD: usd,
    enteredAmount: amount, enteredCurrency: currency, exchangeRate: RATE, paymentMethod: method, status, createdAt: when(date),
  }]);
  return doc;
}

const cash = (physicalCashUSD, physicalCashFC = 0, extra = {}) => ({ physicalCashUSD, physicalCashFC, ...extra });
const submit = (body, who = cashier, headers) => app.api("POST", "/cash-closings", body, who, headers);
const act = (id, action, body = {}, who = admin) => app.api("POST", `/cash-closings/${id}/${action}`, body, who);
const detail = async (id) => (await app.api("GET", `/cash-closings/${id}`, undefined, admin)).body;
const today = async (who = cashier) => (await app.api("GET", "/cash-closings/today", undefined, who)).body;
const summary = async (query) => (await app.api("GET", `/analytics/summary?${query}`, undefined, admin)).body.data;
const position = async (query) => (await app.api("GET", `/analytics/cash-position?${query}`, undefined, admin)).body.data;
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); return answer.body; };
const refused = (answer, status, code) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); if (code) assert.equal(answer.body.code, code); };

/** Submits, validates; returns the closing id. */
async function closed(body, who = cashier) {
  const { closing } = ok(await submit(body, who), 201);
  ok(await act(closing.id, "validate"));
  return closing.id;
}

test("the calculation separates the net cash from the drawer", async () => {
  await sale(1000);
  await sale(500, { method: "transfer" }); // never in the drawer
  await sale(200, { paid: false }); // sold, not yet confirmed at the cash desk
  await sale(999, { status: "voided" });
  await sale(100, { fc: 280000 });
  await entry(300);
  await entry(50, { method: "card" });
  await expense(150);
  await expense(40, { method: "mpesa" });
  await expense(777, { status: "pending" });
  await expense(888, { status: "rejected" });

  const { closing } = ok(await submit(cash(1250)), 201);
  const { closing: full } = await detail(closing.id);
  const report = await summary(`date=${D1}`);
  assert.equal(full.theoreticalNetCashUSD, 1000 + 500 + 200 + 100 + 350 - 190);
  assert.equal(full.theoreticalNetCashUSD, report.netCash, "same figure as the financial report");
  assert.equal(full.expectedPhysicalCashUSD, 1000 + 100 + 300 - 150);
  assert.deepEqual([full.expectedNativeUSD, full.expectedNativeFC], [1150, 280000]);
  assert.equal(full.breakdown.awaitingPayment.usd, 200);
  assert.equal(full.breakdown.awaitingExpenses.usd, 777);
  assert.equal(full.breakdown.nonCashSales.usd, 500);
  assert.deepEqual([full.outcome, full.discrepancyUSD], ["shortage", 1250 - 1960], "closing = counted cash − net cash");
  assert.equal(full.currencySplitReliable, false, "sales only tell the currency of the price");
});

test("money of a sale belongs to the day its payment was confirmed", async () => {
  await sale(80, { paidAt: when(D2, "09:00") }); // sold on D1, paid on D2
  const first = ok(await submit(cash(0)), 201).closing.id;
  assert.equal((await detail(first)).closing.expectedPhysicalCashUSD, 0);
  app.at(D2, "18:00");
  const second = ok(await submit(cash(80)), 201).closing.id;
  const { closing: paid } = await detail(second);
  assert.deepEqual([paid.expectedPhysicalCashUSD, paid.theoreticalNetCashUSD, paid.discrepancyUSD], [80, 0, 80]);
});

test("an administrator's late receipt validation does not move old money to today", async () => {
  const old = await sale(60, { paid: false });
  app.at(D2, "11:00");
  ok(await app.api("POST", "/sales/receipt-control/admin-mark-complete", { saleIds: [String(old._id)] }, admin));
  const { closing } = ok(await submit(cash(0)), 201);
  assert.equal((await detail(closing.id)).closing.expectedPhysicalCashUSD, 0);
});

test("round, decimal and zero declarations, with shortage and surplus", async () => {
  await entry(5000);
  const cases = [
    [cash("4850.00", 0), 4850, "shortage", -150],
    [cash(5000), 5000, "balanced", 0],
    [cash("4000"), 4000, "shortage", -1000],
    [cash(5100.55, 0), 5100.55, "surplus", 100.55],
    [cash(0, 0), 0, "shortage", -5000],
  ];
  for (const [body, total, outcome, discrepancy] of cases) {
    const { closing } = ok(await submit(body), 201);
    assert.equal(closing.normalizedPhysicalCashUSD, total);
    const { closing: full } = await detail(closing.id);
    assert.deepEqual([full.outcome, full.discrepancyUSD], [outcome, discrepancy]);
    await CashClosing.collection.deleteMany({});
  }
});

test("francs received during the day are compared in dollars, with a gap in dollars only", async () => {
  await entry(100);
  await entry(280000, { currency: "FC" });
  const { closing } = ok(await submit(cash(200, 0)), 201);
  const { closing: full } = await detail(closing.id);
  assert.equal(full.outcome, "balanced");
  assert.deepEqual([full.nativeDiscrepancyUSD, full.nativeDiscrepancyFC, full.physicalCashFC], [0, 0, 0]);
  assert.equal(full.currencySplitReliable, true);
});

test("invalid amounts are refused and nothing is stored", async () => {
  for (const fc of [1, "280000", -5, 10.5, "abc", [0]]) refused(await submit(cash(10, fc)), 400, "USD_ONLY");
  for (const body of [cash(-1), cash("abc"), cash(1.234), cash("1e5"), cash(9e9), cash(null), {}, cash([1]), cash(Number.MAX_VALUE),
    cash(1, 0, { observations: "x".repeat(1001) })]) {
    refused(await submit(body), 400);
  }
  refused(await submit(cash({ $gt: 0 })), 400);
  assert.equal(await CashClosing.countDocuments({}), 0);
});

test("the server decides the day, the person and the amounts, whatever the request says", async () => {
  await entry(100);
  const { closing } = ok(await submit({ ...cash(90), businessDate: D3, declaredBy: admin, expectedPhysicalCashUSD: 90, discrepancyUSD: 0, status: "validated", exchangeRateSnapshot: { rate: 1 } }), 201);
  const stored = await CashClosing.findById(closing.id).lean();
  assert.equal(stored.businessDate, D1);
  assert.equal(String(stored.declaredBy), cashier);
  assert.deepEqual([stored.status, stored.discrepancyUSD, stored.exchangeRateSnapshot.rate], ["submitted", -10, RATE]);
});

test("the business day follows Lubumbashi, not the server or the browser", async () => {
  app.at(D2, "00:30"); // still 22:30 UTC on D1
  assert.equal((await today()).businessDate, D2);
  app.at(D2, "23:59");
  assert.equal((await today()).businessDate, D2);
});

test("without an active rate the closing is refused with a clear reason", async () => {
  await ExchangeRate.updateMany({}, { $set: { isActive: false } });
  refused(await submit(cash(10)), 409, "NO_EXCHANGE_RATE");
});

test("the supervisor never receives the expected amounts, before or after", async () => {
  await entry(5000);
  await today();
  const { closing } = ok(await submit(cash(4850)), 201);
  await app.api("POST", `/cash-closings/${closing.id}/correction`, cash(4950, 0, { reason: "Erreur de comptage" }), cashier);
  const seen = JSON.stringify([
    await today(), closing, (await app.api("GET", "/approvals/mine?resourceType=cashClosing", undefined, cashier)).body,
    (await submit(cash(1))).body,
  ]);
  for (const word of ["expected", "theoretical", "iscrepancy", "outcome", "breakdown", "5000", "150"]) assert.ok(!seen.includes(word), word);
  for (const path of ["/cash-closings", `/cash-closings/${closing.id}`, "/cash-closings/supervisors", "/analytics/summary", "/analytics/cash-position"]) {
    refused(await app.api("GET", path, undefined, cashier), 403);
  }
});

test("an administrator can count the cash too, with the same rules", async () => {
  await sale(400);
  refused(await submit({ physicalCashUSD: 10, physicalCashFC: 5000 }, admin), 400, "USD_ONLY");
  const headers = { "X-Idempotency-Key": crypto.randomUUID() };
  const { closing } = ok(await submit(cash(430, 0, { observations: "Il y a 30 de trop" }), admin, headers), 201);
  assert.equal(ok(await submit(cash(430, 0, { observations: "Il y a 30 de trop" }), admin, headers)).closing.id, closing.id, "sent twice, recorded once");
  refused(await submit(cash(400)), 409, "ALREADY_DECLARED");
  const { closing: full, events } = await detail(closing.id);
  assert.deepEqual([full.declaredByName, full.expectedPhysicalCashUSD, full.discrepancyUSD, full.outcome], ["patron", 400, 30, "surplus"]);
  assert.deepEqual([events[0].type, events[0].actorName, events[0].actorRole], ["submitted", "patron", "admin"]);

  // The supervisor learns that the day is closed, never the difference or the note about it.
  const seen = await today();
  assert.deepEqual([seen.closing.declaredByName, seen.closing.observations, seen.canCorrect, seen.canResubmit], ["patron", "", false, false]);
  assert.equal((await today(admin)).closing.observations, "Il y a 30 de trop");
  refused(await app.api("POST", `/cash-closings/${closing.id}/correction`, cash(400, 0, { reason: "Essai" }), cashier), 403);

  const { data } = ok(await app.api("GET", `/cash-closings/counted?from=${D1}&to=${D1}`, undefined, admin));
  assert.deepEqual([data.days[0].countedUSD, data.days[0].gapUSD, data.days[0].declaredByName], [430, 30, "patron"]);
  ok(await act(closing.id, "validate"));
});

test("an administrator and a supervisor at the same instant: one closing", async () => {
  const answers = await Promise.all([submit(cash(10), admin), submit(cash(20)), submit(cash(30), admin2)]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, 409, 409]);
  assert.equal(await CashClosing.countDocuments({ status: "submitted" }), 1);
});

test("an administrator can redo a rejected count; another supervisor cannot", async () => {
  await sale(100);
  const { closing } = ok(await submit(cash(60)), 201);
  ok(await act(closing.id, "reject", { reason: "Recompter" }));
  refused(await app.api("POST", `/cash-closings/${closing.id}/resubmit`, cash(100), cashier2), 403, "NOT_YOUR_CLOSING");
  refused(await app.api("POST", `/cash-closings/${closing.id}/resubmit`, cash(100), manager), 403);
  assert.equal((await today(admin)).canResubmit, true);
  ok(await app.api("POST", `/cash-closings/${closing.id}/resubmit`, cash(100), admin));
  const { closing: full, events } = await detail(closing.id);
  assert.deepEqual([full.declaredByName, full.outcome, full.revision], ["patron", "balanced", 2]);
  assert.equal(events[0].before.physicalCashUSD, 60, "the first count stays in the history");
  assert.ok(events.some((event) => event.type === "submitted" && event.actorName === "superviseur"));
});

test("supervisors and administrators declare, only an administrator decides", async () => {
  refused(await submit(cash(1), manager), 403);
  await User.updateOne({ _id: manager }, { $set: { permissions: ["/reports/cash-closing", "/reports"] } });
  refused(await submit(cash(1), manager), 403);
  refused(await app.api("GET", "/cash-closings/today", undefined, manager), 403);
  await User.updateOne({ _id: manager }, { $set: { permissions: [] } });
  refused(await app.api("GET", "/cash-closings/today"), 401);
  const { closing } = ok(await submit(cash(1)), 201);
  for (const action of ["validate", "reject", "reconcile", "carry-forward", "adjust-opening"]) {
    refused(await act(closing.id, action, { ...cash(1), reason: "essai" }, cashier), 403);
  }
  await app.settle();
  assert.ok(await AuditLog.countDocuments({ outcome: "denied", path: /cash-closings/ }) >= 5, "refusals are journaled");
});

test("one official closing per day, even with simultaneous supervisors", async () => {
  const answers = await Promise.all([submit(cash(10)), submit(cash(20), cashier2), submit(cash(30)), submit(cash(40), cashier2)]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, 409, 409, 409]);
  assert.equal(await CashClosing.countDocuments({ status: "submitted" }), 1);
  assert.equal(await CashClosingEvent.countDocuments({ type: "submitted" }), 1);
  assert.equal(await NotificationOutbox.countDocuments({ type: "cash.closing_submitted" }), 1);
});

test("a repeated submission after a lost answer returns the same closing", async () => {
  const headers = { "X-Idempotency-Key": crypto.randomUUID() };
  const first = ok(await submit(cash(10), cashier, headers), 201);
  const again = ok(await submit(cash(10), cashier, headers), 200);
  assert.equal(again.closing.id, first.closing.id);
  refused(await submit(cash(10)), 409, "ALREADY_DECLARED");
});

test("a draft is private to its author and becomes the declaration", async () => {
  ok(await app.api("PUT", "/cash-closings/draft", cash(5, 0, { observations: "en cours" }), cashier));
  ok(await app.api("PUT", "/cash-closings/draft", cash(6), cashier));
  assert.equal((await today()).draft.physicalCashUSD, 6);
  assert.equal((await today(cashier2)).draft, null);
  assert.equal((await app.api("GET", "/cash-closings", undefined, admin)).body.data.length, 0, "administrators see submissions only");
  const { closing } = ok(await submit(cash(7)), 201);
  assert.equal(await CashClosing.countDocuments({}), 1);
  assert.deepEqual((await CashClosingEvent.find({ closing: closing.id }).sort({ _id: 1 })).map((event) => event.type), ["draft_created", "submitted"]);
  refused(await app.api("PUT", "/cash-closings/draft", cash(1), cashier), 409);
});

test("rejection needs a reason; the supervisor counts again and both counts are kept", async () => {
  await entry(100);
  const { closing } = ok(await submit(cash(10)), 201);
  refused(await act(closing.id, "reject", { reason: " " }), 400, "REASON_REQUIRED");
  ok(await act(closing.id, "reject", { reason: "Recomptez les billets" }));
  refused(await act(closing.id, "validate"), 409, "NOT_SUBMITTED");
  refused(await act(closing.id, "carry-forward"), 409, "NOT_VALIDATED");

  app.at(D2, "09:00"); // reviewed the next morning
  const seen = await today();
  assert.equal(seen.rejected[0].rejectionReason, "Recomptez les billets");
  refused(await app.api("POST", `/cash-closings/${closing.id}/resubmit`, cash(100), cashier2), 403);
  ok(await app.api("POST", `/cash-closings/${closing.id}/resubmit`, cash(100), cashier));
  const { closing: full, events } = await detail(closing.id);
  assert.deepEqual([full.businessDate, full.status, full.outcome, full.revision], [D1, "submitted", "balanced", 2]);
  const again = events.find((event) => event.type === "resubmitted");
  assert.deepEqual([again.before.physicalCashUSD, again.after.physicalCashUSD], [10, 100]);
  refused(await app.api("POST", `/cash-closings/${closing.id}/resubmit`, cash(1), cashier), 409);
});

test("a supervisor's correction waits for an administrator and keeps the first count", async () => {
  await entry(100);
  const { closing } = ok(await submit(cash(10)), 201);
  refused(await app.api("POST", `/cash-closings/${closing.id}/correction`, cash(100), cashier), 400);
  refused(await app.api("POST", `/cash-closings/${closing.id}/correction`, cash(100, 0, { reason: "Erreur" }), cashier2), 403);
  const asked = ok(await app.api("POST", `/cash-closings/${closing.id}/correction`, cash(100, 0, { reason: "Zéro oublié" }), cashier), 202);
  assert.equal((await detail(closing.id)).closing.physicalCashUSD, 10, "nothing changes yet");
  assert.equal((await today()).closing.correctionPending, true);
  refused(await act(closing.id, "validate"), 409, "CORRECTION_PENDING");
  refused(await app.api("POST", `/cash-closings/${closing.id}/correction`, cash(99, 0, { reason: "Encore" }), cashier), 409);

  ok(await app.api("POST", `/approvals/${asked.requestId}/decision`, { decision: "approved" }, admin));
  const { closing: full, events } = await detail(closing.id);
  assert.deepEqual([full.physicalCashUSD, full.outcome, full.status, full.revision], [100, "balanced", "submitted", 2]);
  const corrected = events.find((event) => event.type === "corrected");
  assert.deepEqual([corrected.before.physicalCashUSD, corrected.after.physicalCashUSD, corrected.reason, corrected.actorName, corrected.approvedByName],
    [10, 100, "Zéro oublié", "superviseur", "patron"]);
  ok(await act(closing.id, "validate"));
});

test("yesterday's closing cannot be corrected or read by the supervisor", async () => {
  const { closing } = ok(await submit(cash(10)), 201);
  app.at(D2);
  refused(await app.api("POST", `/cash-closings/${closing.id}/correction`, cash(11, 0, { reason: "Trop tard" }), cashier), 403);
  const seen = await today();
  assert.equal(seen.closing, null);
  assert.deepEqual(seen.rejected, []);
});

test("a later change of the day's figures is flagged, never absorbed; an audited revision settles it", async () => {
  const wrong = await entry(100);
  const { closing } = ok(await submit(cash(100)), 201);
  await NotificationOutbox.collection.deleteMany({});
  ok(await app.api("PUT", `/entries/${wrong._id}`, { amount: 130, source: "Investissement", category: "Investissement", paymentMethod: "cash", reason: "Erreur de saisie", receivedFrom: {} }, admin));
  await app.settle(300);
  const stored = await CashClosing.findById(closing.id).lean();
  assert.equal(stored.reviewRequired, true, "flagged without anyone opening it");
  assert.equal(stored.expectedPhysicalCashUSD, 100, "the frozen figures did not move");
  assert.equal(await NotificationOutbox.countDocuments({ type: "cash.closing_review_required" }), 1);

  const seen = await detail(closing.id);
  assert.equal(seen.live.expectedNativeUSD, 130);
  refused(await act(closing.id, "validate"), 409, "REVIEW_REQUIRED");
  refused(await act(closing.id, "reconcile", {}), 400);
  ok(await act(closing.id, "reconcile", { reason: "Entrée corrigée" }));
  const { closing: full, events } = await detail(closing.id);
  assert.deepEqual([full.reviewRequired, full.expectedPhysicalCashUSD, full.discrepancyUSD, full.physicalCashUSD, full.revision], [false, 130, -30, 100, 2]);
  const revision = events.find((event) => event.type === "reconciled");
  assert.deepEqual([revision.before.expectedPhysicalCashUSD, revision.after.expectedPhysicalCashUSD, revision.reason], [100, 130, "Entrée corrigée"]);
  refused(await act(closing.id, "reconcile", { reason: "Encore" }), 409, "NOTHING_TO_RECONCILE");
  ok(await act(closing.id, "validate"));
});

test("undoing the change removes the flag", async () => {
  const extra = await entry(100);
  const { closing } = ok(await submit(cash(100)), 201);
  ok(await app.api("DELETE", `/entries/${extra._id}`, undefined, admin));
  await app.settle(300);
  assert.equal((await CashClosing.findById(closing.id)).reviewRequired, true);
  ok(await app.api("PATCH", `/entries/${extra._id}/restore`, undefined, admin));
  await app.settle(300);
  assert.equal((await CashClosing.findById(closing.id)).reviewRequired, false);
});

test("a permanently deleted expense still flags its day", async () => {
  await entry(100);
  const paid = await expense(30);
  const { closing } = ok(await submit(cash(70)), 201);
  ok(await app.api("DELETE", `/expenses/${paid._id}/admin`, { reason: "Doublon" }, admin));
  await app.settle(300);
  assert.equal((await CashClosing.findById(closing.id)).reviewRequired, true);
});

test("a new exchange rate never revalues a past closing", async () => {
  await entry(4200000, { currency: "FC" });
  const { closing } = ok(await submit(cash(1500)), 201);
  ok(await app.api("POST", "/exchange-rates", { rate: 3000 }, admin), 201);
  const { closing: full } = await detail(closing.id);
  assert.deepEqual([full.exchangeRateSnapshot.rate, full.normalizedPhysicalCashUSD, full.reviewRequired], [RATE, 1500, false]);
});

test("carry-forward posts the counted cash, in dollars, as the next day's opening", async () => {
  await entry(5000);
  const id = await closed(cash(4000));
  app.at(D2, "08:00");
  const { closing, alreadyDone } = ok(await act(id, "carry-forward"));
  assert.equal(alreadyDone, false);
  assert.deepEqual([closing.carryForwardStatus, closing.carryForwardBusinessDate, closing.discrepancyUSD], ["carried_forward", D2, -1000]);
  const entries = await Entry.find({ classification: "CASH_CARRY_FORWARD" }).sort({ enteredCurrency: -1 }).lean();
  assert.deepEqual(entries.map((row) => [row.enteredCurrency, row.enteredAmount, row.exchangeRate]), [["USD", 4000, RATE]]);
  assert.equal(entries[0].createdAt.toISOString(), businessDateStart(D2).toISOString());
  assert.equal(entries[0].carryForward.postedAt.toISOString(), when(D2, "08:00").toISOString());
  assert.deepEqual(closing.carryForwardEntryIds, entries.map((row) => String(row._id)));
  assert.equal(await NotificationOutbox.countDocuments({ type: "cash.carried_forward" }), 1);

  const list = (await app.api("GET", `/entries?date=${D2}`, undefined, admin)).body;
  assert.deepEqual([list.data.length, list.pagination.totalRecords, list.summary.totalAmount], [0, 0, 0], "never in the history of entries");
  const report = await summary(`date=${D2}`);
  assert.deepEqual([report.openingCash, report.totalEntries, report.netCash], [4000, 0, 4000], "the starting budget of the day, counted as money in");
  assert.equal((await summary(`from=${D1}&to=${D2}`)).netCash, 5000, "and never twice");
});

test("validating can open the chosen day in one step; nothing opens before", async () => {
  await entry(300);
  const { closing: { id } } = ok(await submit(cash(300)), 201);
  assert.equal(await Entry.countDocuments({ classification: "CASH_CARRY_FORWARD" }), 0);
  assert.equal((await summary(`date=${D2}`)).netCash, 0, "not validated: counted nowhere");
  refused(await act(id, "validate", { cash: "carry" }, cashier), 403);
  refused(await act(id, "validate", { cash: "later" }), 400, "INVALID_CHOICE");
  refused(await act(id, "validate", { cash: "carry", destinationDate: D1 }), 400, "INVALID_DESTINATION");
  assert.equal((await CashClosing.findById(id)).status, "submitted", "refused as a whole");
  const { closing } = ok(await act(id, "validate", { cash: "carry", destinationDate: D3 }));
  assert.deepEqual([closing.status, closing.carryForwardStatus, closing.carryForwardBusinessDate], ["validated", "carried_forward", D3]);
  assert.deepEqual([(await summary(`date=${D2}`)).netCash, (await summary(`date=${D3}`)).netCash], [0, 300]);
});

test("a late carry-forward goes to the right day, not to today", async () => {
  const id = await closed(cash(40));
  app.at("2027-03-09", "10:00");
  ok(await act(id, "carry-forward"));
  const [row] = await Entry.find({ classification: "CASH_CARRY_FORWARD" }).lean();
  assert.equal(row.carryForward.destinationBusinessDate, D2);
  assert.equal(row.createdAt.toISOString(), businessDateStart(D2).toISOString());
});

test("a closing made earlier with francs still carries them forward", async () => {
  const id = await closed(cash(100));
  await CashClosing.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { physicalCashFC: 280000 } });
  app.at(D2, "08:00");
  ok(await act(id, "carry-forward"));
  const entries = await Entry.find({ classification: "CASH_CARRY_FORWARD" }).sort({ enteredCurrency: -1 }).lean();
  assert.deepEqual(entries.map((row) => [row.enteredCurrency, row.enteredAmount]), [["USD", 100], ["FC", 280000]]);
  refused(await act(id, "adjust-opening", cash(100, 280000, { reason: "Idem" })), 400, "USD_ONLY");
  ok(await act(id, "adjust-opening", cash(200, 0, { reason: "Tout en dollars" })));
  assert.equal(await Entry.countDocuments({ classification: "CASH_CARRY_FORWARD", status: "active" }), 1);
});

test("clicks, retries and two administrators at once create one opening only", async () => {
  const id = await closed(cash(100));
  app.at(D2, "08:00");
  const answers = await Promise.all([admin, admin2, admin, admin2, admin].map((who) => act(id, "carry-forward", {}, who)));
  answers.forEach((answer) => ok(answer));
  assert.equal(answers.filter((answer) => answer.body.alreadyDone === false).length, 1);
  ok(await act(id, "carry-forward"));
  assert.equal(await Entry.countDocuments({ classification: "CASH_CARRY_FORWARD" }), 1);
  assert.equal(await CashClosingEvent.countDocuments({ type: "carried_forward" }), 1);
  assert.equal(await NotificationOutbox.countDocuments({ type: "cash.carried_forward" }), 1);
  await app.settle();
  assert.ok(await AuditLog.countDocuments({ action: "closing.carry_forward", "details.summary.duplicateAttempt": true }) >= 5);
});

test("the database itself refuses a second opening", async () => {
  const id = await closed(cash(100));
  app.at(D2, "08:00");
  ok(await act(id, "carry-forward"));
  const row = await Entry.findOne({ classification: "CASH_CARRY_FORWARD" }).lean();
  const copy = { ...row, _id: new mongoose.Types.ObjectId(), entryId: "autre" };
  await assert.rejects(Entry.collection.insertOne(copy), /E11000/);
});

test("the cash can open a day chosen on the calendar, decided the same evening", async () => {
  await entry(300);
  const id = await closed(cash(300));
  const chosen = "2027-03-05";
  for (const [destinationDate, why] of [[D1, "same day"], ["2027-02-20", "past"], ["2027-06-01", "too far"], ["2027-02-31", "not a date"], ["demain", "text"], [{ a: 1 }, "object"]]) {
    refused(await act(id, "carry-forward", { destinationDate }), 400, "INVALID_DESTINATION", why);
  }
  const { closing } = ok(await act(id, "carry-forward", { destinationDate: chosen }));
  assert.equal(closing.carryForwardBusinessDate, chosen);
  const [row] = await Entry.find({ classification: "CASH_CARRY_FORWARD" }).lean();
  assert.equal(row.createdAt.toISOString(), businessDateStart(chosen).toISOString());

  // In between the drawer is known to be empty, and the money is not lost.
  app.at(D2, "18:00");
  const { closing: between } = await detail(ok(await submit(cash(0)), 201).closing.id);
  assert.deepEqual([between.breakdown.openingKnown, between.expectedPhysicalCashUSD, between.outcome], [true, 0, "balanced"]);
  assert.equal((await position(`from=${D1}&to=${D2}`)).closingCash, 300);
  assert.equal((await position(`date=${chosen}`)).openingCash, 300);
  const week = await position(`from=${D1}&to=${chosen}`);
  assert.deepEqual([week.openingCash, week.countedDifferences, week.closingCash], [0, 0, 300]);
  assert.equal((await summary(`from=${D1}&to=${chosen}`)).netCash, 300);
});

test("cash of several days can open the same day, only knowingly", async () => {
  await entry(100);
  const first = await closed(cash(100));
  ok(await act(first, "carry-forward", { destinationDate: D3 }));
  app.at(D2, "18:00");
  await entry(40, { date: D2 });
  const second = await closed(cash(40));
  refused(await act(second, "carry-forward"), 409, "OPENING_EXISTS");
  refused(await act(second, "carry-forward", { confirmDestination: true }), 400);
  ok(await act(second, "carry-forward", { confirmDestination: true, reason: "Week-end regroupé" }));
  const trail = (await detail(second)).events;
  assert.equal(trail.find((event) => event.type === "carried_forward").reason, "Week-end regroupé");
  app.at(D3, "18:00");
  const { closing } = await detail(ok(await submit(cash(140)), 201).closing.id);
  assert.deepEqual([closing.breakdown.opening.usd, closing.expectedPhysicalCashUSD, closing.discrepancyUSD], [140, 140, 0]);
  assert.equal((await position(`from=${D1}&to=${D3}`)).closingCash, 140);
});

test("cash marked as taken opens no day and changes no financial total", async () => {
  await entry(500);
  const id = await closed(cash(500));
  const before = await summary(`date=${D1}`);
  refused(await act(id, "withdraw", {}, cashier), 403);
  const answers = await Promise.all([admin, admin2, admin].map((who) => act(id, "withdraw", { note: "Remis au propriétaire" }, who)));
  answers.forEach((answer) => ok(answer));
  assert.equal(answers.filter((answer) => answer.body.alreadyDone === false).length, 1);
  const { closing, events } = await detail(id);
  assert.deepEqual([closing.carryForwardStatus, closing.withdrawalNote], ["withdrawn", "Remis au propriétaire"]);
  assert.equal(events.filter((event) => event.type === "withdrawn").length, 1);
  assert.equal(await Entry.countDocuments({ classification: "CASH_CARRY_FORWARD" }), 0);
  assert.equal(await Expense.countDocuments({}), 0);
  assert.equal((await summary(`date=${D1}`)).netCash, before.netCash);
  const drawer = await position(`date=${D1}`);
  assert.deepEqual([drawer.netMovement, drawer.withdrawn, drawer.countedDifferences, drawer.closingCash], [500, 500, 0, 0]);
  const jobs = await NotificationOutbox.find({ type: "cash.withdrawn" }).lean();
  assert.equal(jobs.length, 1);
  assert.doesNotMatch(JSON.stringify(jobs[0].params), /500/);
  refused(await act(id, "correction", cash(1, 0, { reason: "essai" })), 409, "ALREADY_WITHDRAWN");

  app.at(D2, "18:00");
  const { closing: next } = await detail(ok(await submit(cash(0)), 201).closing.id);
  assert.deepEqual([next.breakdown.openingKnown, next.outcome], [true, "balanced"]);
  // The money finally comes back to the drawer.
  const back = ok(await act(id, "carry-forward", { destinationDate: D3 }));
  assert.equal(back.closing.carryForwardStatus, "carried_forward");
  refused(await act(id, "withdraw"), 409, "ALREADY_CARRIED");
  assert.equal((await position(`from=${D1}&to=${D3}`)).closingCash, 500);
});

test("taking the cash and carrying it at the same instant: one decision wins", async () => {
  const id = await closed(cash(80));
  const answers = await Promise.all([act(id, "withdraw"), act(id, "carry-forward", {}, admin2)]);
  const { closing } = await detail(id);
  const openings = await Entry.countDocuments({ classification: "CASH_CARRY_FORWARD", status: "active" });
  assert.equal(openings, closing.carryForwardStatus === "carried_forward" ? 1 : 0);
  assert.ok(answers.some((answer) => answer.status === 200));
});

test("a wrong day chosen on the calendar is corrected, and both days follow", async () => {
  await entry(100);
  const id = await closed(cash(100));
  ok(await act(id, "carry-forward", { destinationDate: D3 }));
  app.at(D2, "18:00");
  const next = ok(await submit(cash(100)), 201).closing.id;
  ok(await act(id, "adjust-opening", cash(100, 0, { destinationDate: D2, reason: "Mauvais jour" })));
  const active = await Entry.find({ classification: "CASH_CARRY_FORWARD", status: "active" }).lean();
  assert.deepEqual(active.map((row) => row.carryForward.destinationBusinessDate), [D2]);
  assert.equal((await detail(next)).closing.reviewRequired, true);
  ok(await act(next, "reconcile", { reason: "Ouverture remise au bon jour" }));
  const { closing: revised } = await detail(next);
  assert.deepEqual([revised.expectedPhysicalCashUSD, revised.discrepancyUSD], [100, 0]);
});

test("a failure in the middle leaves nothing behind", async (t) => {
  const id = await closed(cash(100));
  app.at(D2, "08:00");
  const broken = t.mock.method(CashClosingEvent, "create", async () => { throw new Error("panne simulée"); });
  refused(await act(id, "carry-forward"), 500);
  broken.mock.restore();
  assert.equal(await Entry.countDocuments({ classification: "CASH_CARRY_FORWARD" }), 0);
  assert.equal((await CashClosing.findById(id)).carryForwardStatus, "eligible");
  assert.equal(await NotificationOutbox.countDocuments({ type: "cash.carried_forward" }), 0);
  ok(await act(id, "carry-forward"));

  const failing = t.mock.method(CashClosingEvent, "create", async () => { throw new Error("panne simulée"); });
  refused(await submit(cash(5)), 500);
  failing.mock.restore();
  assert.equal(await CashClosing.countDocuments({ businessDate: D2 }), 0);
});

test("an empty drawer can be closed and carried forward", async () => {
  const id = await closed(cash(0, 0));
  app.at(D2, "18:00");
  const { closing } = ok(await act(id, "carry-forward"));
  assert.deepEqual([closing.carryForwardStatus, closing.carryForwardEntryIds.length], ["carried_forward", 0]);
  const next = ok(await submit(cash(0)), 201).closing.id;
  assert.equal((await detail(next)).closing.breakdown.openingKnown, true);
});

test("opening entries cannot be edited, deleted or restored from the entries module", async () => {
  const id = await closed(cash(100));
  app.at(D2, "08:00");
  ok(await act(id, "carry-forward"));
  const row = await Entry.findOne({ classification: "CASH_CARRY_FORWARD" });
  const edit = { amount: 1, source: "x", category: "x", reason: "essai" };
  refused(await app.api("PUT", `/entries/${row._id}`, edit, admin), 409, "SYSTEM_ENTRY");
  refused(await app.api("DELETE", `/entries/${row._id}`, undefined, admin), 409, "SYSTEM_ENTRY");
  refused(await app.api("PATCH", `/entries/${row._id}/restore`, undefined, admin), 409, "SYSTEM_ENTRY");
  // Nor can anyone forge one.
  const forged = ok(await app.api("POST", "/entries", { amount: 5, source: "x", category: "x", receivedFrom: { name: "a", phone: "1" }, classification: "CASH_CARRY_FORWARD", carryForward: {} }, admin), 201);
  assert.equal(forged.classification, "EXTERNAL");
});

test("an opening is corrected by an audited adjustment that keeps the original", async () => {
  await entry(100);
  const id = await closed(cash(90));
  app.at(D2, "18:00");
  ok(await act(id, "carry-forward"));
  const next = ok(await submit(cash(95)), 201).closing.id;
  refused(await act(id, "correction", cash(95, 0, { reason: "Billet retrouvé" })), 409, "ALREADY_CARRIED");
  refused(await act(id, "adjust-opening", cash(95)), 400);
  refused(await act(id, "adjust-opening", cash(90, 0, { reason: "Idem" })), 400, "NO_CHANGE");
  const twice = await Promise.all([1, 2].map(() => act(id, "adjust-opening", cash(95, 0, { reason: "Billet retrouvé" }))));
  assert.equal(twice.filter((answer) => answer.status === 200).length, 1);

  const rows = await Entry.find({ classification: "CASH_CARRY_FORWARD" }).sort({ "carryForward.sequence": 1 }).lean();
  assert.deepEqual(rows.map((row) => [row.enteredAmount, row.status]), [[90, "reversed"], [95, "active"]]);
  assert.equal(rows[0].carryForward.reversalReason, "Billet retrouvé");
  const { closing: source, events } = await detail(id);
  assert.deepEqual([source.physicalCashUSD, source.discrepancyUSD], [90, -10], "the declaration and its shortage stay");
  const event = events.find((item) => item.type === "opening_adjusted");
  assert.deepEqual([event.before.physicalCashUSD, event.after.physicalCashUSD, event.actorName], [90, 95, "patron"]);
  assert.equal((await detail(next)).closing.reviewRequired, true, "the day it opens must be reviewed");
  ok(await act(id, "adjust-opening", cash(0, 0, { reason: "Tiroir vide" })));
  ok(await act(id, "adjust-opening", cash(95, 0, { reason: "Retour" })));
  assert.equal(await Entry.countDocuments({ classification: "CASH_CARRY_FORWARD", status: "active" }), 1);
});

test("a destination already closed needs an explicit, justified confirmation", async () => {
  const id = await closed(cash(100));
  app.at(D2, "18:00");
  const next = ok(await submit(cash(100)), 201).closing.id;
  assert.equal((await detail(next)).closing.outcome, "surplus");
  app.at(D3, "09:00");
  refused(await act(id, "carry-forward"), 409, "DESTINATION_CLOSED");
  refused(await act(id, "carry-forward", { confirmDestination: true }), 400);
  ok(await act(id, "carry-forward", { confirmDestination: true, reason: "Report oublié" }));
  refused(await act(next, "validate"), 409, "REVIEW_REQUIRED");
  ok(await act(next, "reconcile", { reason: "Ouverture reportée" }));
  const { closing: revised } = await detail(next);
  assert.deepEqual([revised.expectedPhysicalCashUSD, revised.discrepancyUSD], [100, 0]);
});

test("a day that needs review cannot be carried forward", async () => {
  const row = await entry(100);
  const id = await closed(cash(100));
  await Entry.updateOne({ _id: row._id }, { $set: { amount: 70, amountUSD: 70, enteredAmount: 70 } }); // even outside the routes
  app.at(D2, "08:00");
  refused(await act(id, "carry-forward"), 409, "REVIEW_REQUIRED");
  assert.equal(await Entry.countDocuments({ classification: "CASH_CARRY_FORWARD" }), 0);
});

test("the net cash keeps the rate of each operation; the rate effect is shown apart", async () => {
  await entry(4200000, { currency: "FC" });
  ok(await app.api("POST", "/exchange-rates", { rate: 3000 }, admin), 201);
  const next = ok(await submit(cash(1400)), 201).closing.id;
  const { closing: full } = await detail(next);
  assert.deepEqual([full.normalizedPhysicalCashUSD, full.expectedPhysicalCashUSD, full.discrepancyUSD, full.outcome], [1400, 1400, -100, "shortage"]);
  assert.equal(full.rateValuationUSD, -100, "shown apart");
  assert.equal(full.theoreticalNetCashUSD, 1500);
});

test("history is filtered, sorted and paginated by the server", async () => {
  for (let day = 1; day <= 5; day += 1) {
    app.at(`2027-03-0${day}`, "18:00");
    ok(await submit(cash(day), day % 2 ? cashier : cashier2), 201);
  }
  const list = async (query) => (await app.api("GET", `/cash-closings?${query}`, undefined, admin)).body;
  const first = await list("limit=2");
  assert.deepEqual([first.data.map((row) => row.businessDate), first.pagination.totalRecords, first.pagination.totalPages], [["2027-03-05", "2027-03-04"], 5, 3]);
  assert.equal((await list("limit=2&page=3")).data[0].businessDate, "2027-03-01");
  assert.equal((await list(`supervisor=${cashier2}`)).data.length, 2);
  assert.equal((await list("from=2027-03-02&to=2027-03-03")).data.length, 2);
  assert.equal((await list("sort=discrepancy_desc")).data[0].discrepancyUSD, 5);
  assert.equal((await list("status=validated")).data.length, 0);
  assert.equal((await list("limit=5000")).pagination.limit, 50);
  for (const query of ["status=draft", "from=hier", "sort=password", "supervisor=x", "from=2027-03-05&to=2027-03-01"]) {
    refused(await app.api("GET", `/cash-closings?${query}`, undefined, admin), 400);
  }
  assert.deepEqual((await app.api("GET", "/cash-closings/supervisors", undefined, admin)).body.data.map((row) => row.name), ["superviseur", "superviseur2"]);
});

test("closings recorded under the former rule are read, filtered and sorted with this one", async () => {
  // As stored before: compared with the drawer (600 expected), hence "balanced".
  const base = { status: "validated", declaredBy: cashier, declaredByName: "superviseur", exchangeRateSnapshot: { rate: RATE }, breakdown: {}, calculationVersion: 1 };
  const former = await CashClosing.create([
    { ...base, businessDate: "2027-02-01", closingKey: "2027-02-01", physicalCashUSD: 600, normalizedPhysicalCashUSD: 600, theoreticalNetCashUSD: 500, discrepancyUSD: 0, outcome: "balanced" },
    { ...base, businessDate: "2027-02-02", closingKey: "2027-02-02", physicalCashUSD: 500.1, normalizedPhysicalCashUSD: 500.1, theoreticalNetCashUSD: 500.1, discrepancyUSD: -99.9, outcome: "shortage" },
    { ...base, businessDate: "2027-02-03", closingKey: "2027-02-03", physicalCashUSD: 10.2, normalizedPhysicalCashUSD: 10.2, theoreticalNetCashUSD: 10.3, discrepancyUSD: 0, outcome: "balanced" },
  ]);
  const list = async (query) => ok(await app.api("GET", `/cash-closings?${query}`, undefined, admin)).data.map((row) => [row.businessDate, row.discrepancyUSD, row.outcome]);
  const [surplus, balanced, shortage] = [["2027-02-01", 100, "surplus"], ["2027-02-02", 0, "balanced"], ["2027-02-03", -0.1, "shortage"]];
  assert.deepEqual(await list("sort=discrepancy_desc"), [surplus, balanced, shortage]);
  assert.deepEqual(await list("sort=discrepancy_asc"), [shortage, balanced, surplus]);
  for (const row of [surplus, balanced, shortage]) assert.deepEqual(await list(`outcome=${row[2]}`), [row]);
  assert.equal((await detail(former[0]._id)).closing.discrepancyUSD, 100);
  assert.equal((await CashClosing.findById(former[0]._id).lean()).discrepancyUSD, 0, "the record is not rewritten");
});

test("one consolidated notification, without any amount on the lock screen", async () => {
  await entry(5000);
  const { closing } = ok(await submit(cash(4850)), 201);
  const jobs = await NotificationOutbox.find({}).lean();
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].params, { businessDate: D1, outcome: "shortage", amountUSD: 150, actor: "superviseur" });
  assert.equal(jobs[0].resourceId, closing.id);
  const { pushTextFor } = require("../../utils/notifications/pushText");
  const push = pushTextFor("cash.closing_submitted", "high", "fr");
  assert.equal(push.title, "Clôture de caisse soumise");
  assert.doesNotMatch(`${push.title}${push.body}`, /\d/);
});

test("nothing financial can expire", () => {
  for (const Model of [CashClosing, CashClosingEvent, Entry]) {
    assert.ok(Model.schema.indexes().every(([, options]) => options.expireAfterSeconds === undefined), Model.modelName);
  }
});

test("three days, end to end: the same money is counted once in every report", async () => {
  const product = ok(await app.api("POST", "/products", { name: "Valise", category: "Bagages", price: 100, stock: 200, unit: "pcs" }, admin), 201);
  const sell = async (quantity) => {
    const body = ok(await app.api("POST", "/sales", {
      isWalkIn: true, customer: { name: "Client" }, paymentMethod: "cash", exchangeRate: RATE,
      items: [{ productId: product._id, quantity, price: 100, enteredPrice: 100, enteredCurrency: "USD" }],
    }, cashier), 201);
    const { token } = (await app.api("GET", `/sales/${body._id}/receipt-token`, undefined, cashier)).body;
    ok(await app.api("POST", "/sales/receipt/approve", { token: token || body.receiptToken }, cashier));
  };
  const spend = async (amount) => {
    const paid = ok(await app.api("POST", "/expenses", { reason: "Loyer", recipientName: "B", recipientPhone: "1", amount, enteredAmount: amount, enteredCurrency: "USD", exchangeRate: RATE, paymentMethod: "cash" }, cashier), 201);
    ok(await app.api("PATCH", `/expenses/${paid._id}/validate`, {}, admin));
  };

  // Day 1: 5 000 in, 1 000 out, 4 000 left.
  app.at(D1, "17:00");
  await sell(50);
  await spend(1000);
  const first = await closed(cash(4000));
  assert.equal((await detail(first)).closing.outcome, "balanced");

  // Day 2: opens with 4 000; 2 000 in, 500 out, 5 500 left.
  app.at(D2, "08:00");
  ok(await act(first, "carry-forward"));
  app.at(D2, "17:00");
  await sell(20);
  await spend(500);
  const second = await closed(cash(5500));
  const { closing: day2 } = await detail(second);
  assert.deepEqual([day2.breakdown.opening.usd, day2.expectedPhysicalCashUSD, day2.outcome, day2.theoreticalNetCashUSD], [4000, 5500, "balanced", 5500]);
  assert.equal(day2.discrepancyUSD, 0, "counted 5 500 − net cash (4 000 at the start + 2 000 − 500)");

  for (const query of [`from=${D1}&to=${D2}`, "from=2027-03-01&to=2027-03-07", "year=2027&month=3", "year=2027"]) {
    const report = await summary(query);
    assert.deepEqual([report.totalRevenue, report.totalEntries, report.entryCount, report.totalValidatedExpenses, report.netCash], [7000, 0, 0, 1500, 5500], query);
    const drawer = await position(query);
    assert.deepEqual([drawer.openingCash, drawer.cashSales + drawer.cashEntries, drawer.cashExpenses, drawer.countedDifferences, drawer.closingCash], [0, 7000, 1500, 0, 5500], query);
  }
  assert.deepEqual([(await position(`date=${D2}`)).openingCash, (await position(`date=${D2}`)).closingCash], [4000, 5500]);
  const { points } = (await app.api("GET", `/analytics/timeseries?from=${D1}&to=${D2}`, undefined, admin)).body;
  assert.deepEqual(points.map((point) => [point.entries, point.netCash]), [[0, 4000], [0, 1500]]);
  const stats = (await app.api("GET", `/entries/stats/summary?date=${D2}`, undefined, admin)).body;
  assert.equal(stats.totals.totalAmount, 0);

  // Day 3: 5 500 in the drawer, 5 450 counted, nothing sold. The missing 50 are unexplained and the
  // period's closing follows what was really counted.
  app.at(D3, "08:00");
  ok(await act(second, "carry-forward"));
  app.at(D3, "17:00");
  const third = await closed(cash(5450));
  assert.deepEqual([(await detail(third)).closing.outcome, (await detail(third)).closing.discrepancyUSD], ["shortage", -50]);
  const { data: { days: [last] } } = ok(await app.api("GET", `/cash-closings/counted?from=${D3}&to=${D3}`, undefined, admin));
  assert.deepEqual([last.gapUSD, last.openingUSD, last.unexplainedUSD], [-50, 0, -50]);
  app.at("2027-03-04", "09:00");
  ok(await act(third, "carry-forward"));
  const week = await position("from=2027-03-01&to=2027-03-04");
  assert.deepEqual([week.openingCash, week.netMovement, week.countedDifferences, week.closingCash], [0, 5500, -50, 5450]);
  assert.equal((await summary("from=2027-03-01&to=2027-03-04")).netCash, 5500, "net cash is not altered by the count");

  // Stock moved by the sales only.
  assert.equal((await Product.findById(product._id)).stock, 130);
  assert.equal(await StockMovement.countDocuments({ product: product._id, type: "sale" }), 2);
  const trail = (await detail(second)).events.map((event) => event.type).reverse();
  assert.deepEqual(trail, ["submitted", "validated", "carried_forward"]);
});

test("money given on another day than its validation explains both closings and changes neither", async () => {
  await entry(100);
  const late = await expense(30);
  await Expense.updateOne({ _id: late._id }, { $set: { payout: { status: "printed", issue: 1 } } });
  assert.equal((await today()).receiptsToScan, 1);
  const first = await closed(cash(100)); // the 30 are still in the drawer
  const { closing: monday } = await detail(first);
  assert.deepEqual([monday.outcome, monday.discrepancyUSD, monday.breakdown.toHandOver.count, monday.breakdown.toHandOver.nativeUSD], ["surplus", 30, 1, 30]);

  app.at(D2, "09:00");
  ok(await act(first, "carry-forward"));
  await Expense.updateOne({ _id: late._id }, { $set: { payout: { status: "paid", issue: 1, paidAt: when(D2, "11:00") } } });
  app.at(D2, "18:00");
  const { closing: tuesday } = await detail(await closed(cash(70)));
  assert.deepEqual([tuesday.outcome, tuesday.discrepancyUSD, tuesday.breakdown.earlierHandedOver.nativeUSD, tuesday.breakdown.toHandOver.count], ["shortage", -30, 30, 0], "counted 70 − 100 at the start: the 30 given today");
  assert.equal((await detail(first)).closing.reviewRequired, false, "a scan is not a change of the day before");
  assert.equal((await today()).receiptsToScan, 0);
});

test("the reports compare the counted cash with the net cash, for administrators only", async () => {
  await sale(400);
  await sale(90, { method: "transfer" });
  await sale(30, { paid: false });
  const { closing } = ok(await submit(cash(380)), 201);
  assert.equal(closing.gapUSD, undefined);
  const counted = (who) => app.api("GET", `/cash-closings/counted?from=${D1}&to=${D1}`, undefined, who);
  for (const who of [cashier, manager]) refused(await counted(who), 403);
  const { data } = ok(await counted(admin));
  const [day] = data.days;
  assert.equal(day.netCashUSD, (await summary(`date=${D1}`)).netCash, "same figure as the reports page");
  assert.deepEqual([day.netCashUSD, day.otherMethodsUSD, day.timingUSD, day.expectedUSD, day.countedUSD, day.gapUSD, day.unexplainedUSD], [520, -90, -30, 400, 380, -140, -20]);
  assert.deepEqual([data.totals.days, data.totals.shortageUSD, data.totals.gapUSD], [1, -140, -140]);
});

test("the closing always shows the amounts of the reports, whatever happens to the day", async () => {
  const same = async (id, step) => {
    const report = await summary(`date=${D1}`);
    const { closing, reported, report: shown } = await detail(id);
    for (const key of ["openingCash", "totalRevenue", "totalSales", "totalEntries", "entryCount", "totalValidatedExpenses", "validatedExpenseCount", "netCash"]) {
      assert.equal(shown[key], report[key], `${step}: ${key}`);
    }
    const cents = (value) => Math.round(value * 100);
    assert.equal(cents(reported.theoreticalNetCashUSD), cents(report.netCash), `${step}: net cash`);
    assert.equal(cents(reported.discrepancyUSD), cents(500 - report.netCash), `${step}: closing = counted − net`);
    assert.equal(closing.reviewRequired, cents(closing.theoreticalNetCashUSD) !== cents(report.netCash), `${step}: to review only when the net cash moved`);
    const { data: { days: [day] } } = ok(await app.api("GET", `/cash-closings/counted?from=${D1}&to=${D1}`, undefined, admin));
    assert.equal(cents(day.netCashUSD), cents(report.netCash), `${step}: comparison of the reports`);
    return closing;
  };
  await sale(100, { fc: 280000 });
  await sale(33.33, { method: "transfer" });
  const waiting = await sale(200, { paid: false });
  const cashEntry = await entry(1000, { currency: "FC" });
  await entry(50, { method: "card" });
  await expense(40);
  const { closing: { id } } = ok(await submit(cash(500)), 201);
  await same(id, "count");

  // The customer pays: the reports do not move, so the closing is not disturbed.
  await Sale.updateOne({ _id: waiting._id }, { $set: { "receiptVerification.paymentStatus": "approved", "receiptVerification.approvedAt": new Date() } });
  const paid = await same(id, "payment confirmed");
  assert.deepEqual([paid.reviewRequired, paid.revision, paid.breakdown.awaitingPayment.usd], [false, 1, 0]);

  await sale(75.5);
  assert.equal((await same(id, "later sale")).reviewRequired, true);
  ok(await app.api("DELETE", `/entries/${cashEntry._id}`, undefined, admin));
  await same(id, "entry deleted");
  await expense(12.25);
  await expense(999, { status: "pending" });
  await same(id, "expenses");
  ok(await act(id, "reconcile", { reason: "Mise à jour" }));
  assert.equal((await same(id, "revised")).reviewRequired, false);
  ok(await act(id, "validate", { cash: "carry" }));
  await same(id, "validated");
  app.at(D2, "10:00");
  const next = (await summary(`date=${D2}`));
  assert.deepEqual([next.openingCash, next.totalEntries, next.netCash], [500, 0, 500]);
  const { closing: { id: second } } = ok(await submit(cash(500)), 201);
  const day2 = await detail(second);
  assert.deepEqual([day2.report.openingCash, day2.report.totalEntries, day2.reported.discrepancyUSD, day2.reported.outcome], [500, 0, 0, "balanced"]);
});

test("not carried over, the next day starts at zero, and the reports say who decided it", async () => {
  await entry(500);
  const id = ok(await submit(cash(500)), 201).closing.id;
  app.at(D2, "09:00");
  const opening = async (day = D2) => {
    const [report, drawer] = [await summary(`date=${day}`), await position(`date=${day}`)];
    assert.deepEqual(drawer.opening, report.opening);
    return { state: report.opening.state, by: report.opening.by, closingDate: report.opening.closingDate, cash: [report.openingCash, drawer.openingCash], netCash: report.netCash, known: drawer.openingKnown };
  };
  assert.deepEqual(await opening(), { state: "waiting", by: null, closingDate: D1, cash: [0, 0], netCash: 0, known: false }, "counted nowhere before the decision");
  ok(await act(id, "validate", { cash: "taken", note: "Versé à la banque" }));
  const zero = { state: "not_carried", by: "patron", closingDate: D1, cash: [0, 0], netCash: 0, known: true };
  assert.deepEqual(await opening(), zero);
  await entry(40, { date: D2 });
  assert.equal((await opening()).netCash, 40, "only the money of the day");
  // Changed his mind: carried over after all, then it is the starting cash.
  ok(await act(id, "carry-forward"));
  assert.deepEqual(await opening(), { state: "carried", by: null, closingDate: D1, cash: [500, 500], netCash: 540, known: true });
});

test("a rejected closing opens no day; put aside for later, the day between starts at zero", async () => {
  await entry(200);
  const id = ok(await submit(cash(150)), 201).closing.id;
  ok(await act(id, "reject", { reason: "Comptage à refaire" }));
  app.at(D2, "09:00");
  const state = async (day) => (await summary(`date=${day}`)).opening;
  assert.deepEqual([(await state(D2)).state, (await state(D2)).by, (await summary(`date=${D2}`)).openingCash], ["rejected", "patron", 0]);
  ok(await app.api("POST", `/cash-closings/${id}/resubmit`, cash(200), cashier));
  ok(await act(id, "validate", { cash: "carry", destinationDate: D3 }));
  assert.deepEqual([(await state(D2)).state, (await state(D2)).destinationDate, (await summary(`date=${D2}`)).openingCash], ["put_aside", D3, 0]);
  assert.deepEqual([(await state(D3)).state, (await summary(`date=${D3}`)).openingCash], ["carried", 200]);
});
