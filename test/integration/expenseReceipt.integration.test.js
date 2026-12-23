const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const AuditLog = require("../../models/AuditLog");
const ChangeRequest = require("../../models/ChangeRequest");
const Creditor = require("../../models/Creditor");
const ExchangeRate = require("../../models/ExchangeRate");
const Expense = require("../../models/Expense");
const ExpenseReceipt = require("../../models/ExpenseReceipt");
const User = require("../../models/User");
const { startIntegrationApp } = require("../helpers/integrationApp");

let app, admin, cashier, cashier2, manager, stock, address = 0;
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); return answer.body; };
const refused = (answer, status, code) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); if (code) assert.equal(answer.body.code, code); return answer.body; };
const key = () => crypto.randomUUID();
const print = (id, who = cashier, k = key()) => app.api("POST", `/expenses/${id}/receipt`, {}, who, { "X-Idempotency-Key": k });
const scan = (token, who = cashier) => app.api("POST", "/expenses/payout/scan", { token }, who);
const reopen = (id, reason = "Imprimante bloquée", who = admin) => app.api("POST", `/expenses/${id}/receipt/reopen`, { reason }, who);
const body = (extra = {}) => ({ reason: "Transport", recipientName: "Kasongo", recipientPhone: "099", amount: 40, enteredAmount: 40, enteredCurrency: "USD", exchangeRate: 2800, paymentMethod: "cash", ...extra });
const validated = async (extra) => {
  const expense = ok(await app.api("POST", "/expenses", body(extra), cashier), 201);
  assert.equal(expense.payout, undefined, "nothing before validation");
  return ok(await app.api("PATCH", `/expenses/${expense._id}/validate`, {}, admin));
};
const legacy = () => Expense.create({ ...body(), expenseId: `OLD-${key()}`, status: "validated", recordedBy: "x", validatedBy: "patron", validatedAt: new Date() });

test.before(async () => {
  app = await startIntegrationApp("receipt-it");
  const make = async (username, role) => String((await User.create({ username, email: `${username}@it.test`, password: "x", role }))._id);
  admin = await make("patron", "admin");
  cashier = await make("awa", "cashier_supervisor");
  cashier2 = await make("ben", "cashier_supervisor");
  manager = await make("gerant", "manager");
  stock = await make("stock", "inventory_manager");
  await ExchangeRate.create({ rate: 2800, createdBy: admin, effectiveFrom: new Date("2020-01-01") });
});
test.after(async () => { await app?.stop(); });
test.beforeEach(() => { address += 1; app.from(`10.8.0.${address}`); });

test("validated, printed once, scanned once: the money is given", async () => {
  const expense = await validated();
  assert.equal(expense.payout.status, "to_print");
  const printed = ok(await print(expense._id));
  assert.match(printed.receiptToken, /^DEP:[0-9A-Z]{16}$/);
  assert.deepEqual([printed.expense.payout.status, printed.expense.payout.printedByName], ["printed", "awa"]);
  refused(await print(expense._id), 409, "ALREADY_PRINTED");
  refused(await print(expense._id, admin), 409, "ALREADY_PRINTED");

  const given = ok(await scan(printed.receiptToken));
  assert.deepEqual([given.expense.expenseId, given.expense.recipientName, given.expense.amount, given.paidByName], [expense.expenseId, "Kasongo", 40, "awa"]);
  const again = refused(await scan(printed.receiptToken, cashier2), 409, "ALREADY_PAID");
  assert.deepEqual([again.paidByName, again.expense.expenseId], ["awa", expense.expenseId]);
  refused(await print(expense._id), 409, "ALREADY_PAID");

  const stored = await Expense.findById(expense._id).lean();
  assert.deepEqual([stored.status, stored.amount, stored.payout.status], ["validated", 40, "paid"]);
});

test("a scan sent again after a lost answer is confirmed; a second use is refused", async () => {
  const expense = await validated();
  const { receiptToken } = ok(await print(expense._id));
  const k = key();
  const send = (who, value) => app.api("POST", "/expenses/payout/scan", { token: receiptToken }, who, { "X-Idempotency-Key": value });
  ok(await send(cashier, k));
  assert.equal(ok(await send(cashier, k)).expense.expenseId, expense.expenseId);
  refused(await send(cashier2, k), 409, "ALREADY_PAID");
  refused(await send(cashier, key()), 409, "ALREADY_PAID");
});

test("only the cashier supervisor scans; only an administrator gives another chance", async () => {
  const expense = await validated();
  const { receiptToken } = ok(await print(expense._id));
  for (const who of [admin, manager, stock]) refused(await scan(receiptToken, who), 403);
  refused(await scan(receiptToken, null), 401);
  for (const who of [cashier, manager]) refused(await reopen(expense._id, "encore", who), 403);
  refused(await reopen(expense._id, " "), 400, "REASON_REQUIRED");
  assert.equal((await Expense.findById(expense._id)).payout.status, "printed");
  ok(await scan(receiptToken));
});

test("another chance: the old paper is dead, one new print and one new scan are allowed", async () => {
  const expense = await validated();
  const first = ok(await print(expense._id)).receiptToken;
  ok(await reopen(expense._id));
  refused(await scan(first), 410, "REPLACED");
  refused(await reopen(expense._id), 409, "NOTHING_TO_REOPEN");
  const second = ok(await print(expense._id)).receiptToken;
  assert.notEqual(second, first);
  refused(await print(expense._id), 409);
  ok(await scan(second));
  // Even after the money was given, if the administrator decides so.
  ok(await reopen(expense._id, "Scanné par erreur"));
  refused(await scan(second), 410, "REPLACED");
  const third = ok(await print(expense._id)).receiptToken;
  ok(await scan(third));
  const { history } = ok(await app.api("GET", `/expenses/${expense._id}/history`, undefined, admin));
  assert.deepEqual(history.filter((item) => item.type).map((item) => item.type), ["printed", "reopened", "printed", "paid", "reopened", "printed", "paid"]);
  assert.equal(history.find((item) => item.type === "reopened").reason, "Imprimante bloquée");
  assert.equal(await ExpenseReceipt.countDocuments({ expense: expense._id }), 3);
});

test("simultaneous clicks and scans: exactly one succeeds", async () => {
  const expense = await validated();
  const prints = await Promise.all([cashier, cashier2, admin, cashier, manager].map((who) => print(expense._id, who)));
  const winners = prints.filter((answer) => answer.status === 200);
  assert.equal(winners.length, 1, JSON.stringify(prints.map((answer) => answer.status)));
  for (const answer of prints) assert.ok([200, 409].includes(answer.status));
  const scans = await Promise.all([cashier, cashier2, cashier, cashier2].map((who) => scan(winners[0].body.receiptToken, who)));
  assert.equal(scans.filter((answer) => answer.status === 200).length, 1);
  assert.equal(scans.filter((answer) => answer.status === 409).length, 3);
});

test("a print whose answer was lost is finished by the same person, with the same code", async () => {
  const expense = await validated();
  const k = key();
  const first = ok(await print(expense._id, cashier, k));
  assert.equal(ok(await print(expense._id, cashier, k)).receiptToken, first.receiptToken);
  refused(await print(expense._id, cashier2, k), 409, "ALREADY_PRINTED");
  ok(await scan(first.receiptToken));
  refused(await print(expense._id, cashier, k), 409, "ALREADY_PAID");
});

test("nothing changes for expenses validated before", async () => {
  const old = await legacy();
  refused(await print(old._id), 409, "NO_CONTROL");
  refused(await reopen(old._id), 409, "NOTHING_TO_REOPEN");
  const again = ok(await app.api("PATCH", `/expenses/${old._id}/validate`, {}, admin));
  assert.equal(again.payout, undefined);
  ok(await app.api("PUT", `/expenses/${old._id}`, { ...body({ amount: 55 }), updateReason: "Erreur" }, admin));
  assert.equal((await Expense.findById(old._id).lean()).payout, undefined);
});

test("pending and rejected expenses have no receipt; an administrator's own expense has one", async () => {
  const pending = ok(await app.api("POST", "/expenses", body(), cashier), 201);
  refused(await print(pending._id), 409, "NOT_VALIDATED");
  ok(await app.api("PATCH", `/expenses/${pending._id}/reject`, { reason: "non" }, admin));
  refused(await print(pending._id, admin), 409, "NOT_VALIDATED");
  const own = ok(await app.api("POST", "/expenses", body(), admin), 201);
  assert.equal(own.payout.status, "to_print");
  ok(await print(own._id, admin));
});

test("only an administrator validates or rejects; nobody else can even ask", async () => {
  const expense = ok(await app.api("POST", "/expenses", body(), cashier), 201);
  for (const who of [manager, cashier, stock]) {
    refused(await app.api("PATCH", `/expenses/${expense._id}/validate`, {}, who), 403);
    refused(await app.api("PATCH", `/expenses/${expense._id}/reject`, { reason: "non" }, who), 403);
    assert.equal(ok(await app.api("GET", "/expenses/permissions/me", undefined, who)).canValidate, false);
  }
  // Another person's expense cannot be removed by a manager instead of rejecting it.
  refused(await app.api("DELETE", `/expenses/${expense._id}`, undefined, manager), 403);
  assert.equal(await ChangeRequest.countDocuments({ resourceId: expense._id }), 0);
  assert.equal((await Expense.findById(expense._id)).status, "pending");
  assert.equal(ok(await app.api("PATCH", `/expenses/${expense._id}/validate`, {}, admin)).validatedBy, "patron");
});

test("a manager's request already waiting is still decided, in the administrator's name", async () => {
  const expense = ok(await app.api("POST", "/expenses", body(), cashier), 201);
  const waiting = await ChangeRequest.create({ action: "expense.validate", resourceType: "expense", resourceId: expense._id, reference: expense.expenseId, openKey: `expense:${expense._id}`,
    requestedBy: manager, requestedByName: "gerant", requestedByRole: "manager", requestedAt: new Date(), status: "pending", params: { id: expense._id }, payload: "{}" });
  ok(await app.api("POST", `/approvals/${waiting._id}/decision`, { decision: "approved" }, admin));
  const stored = await Expense.findById(expense._id).lean();
  assert.deepEqual([stored.status, stored.validatedBy, stored.payout.status], ["validated", "patron", "to_print"]);
});

test("repayments of debts follow the same receipt", async () => {
  const creditor = await Creditor.create({ name: "TMB", type: "bank", totalBorrowed: 100, remainingBalance: 100, createdBy: admin });
  const expense = ok(await app.api("POST", "/expenses", body({ expenseType: "repayment", creditorId: creditor._id }), admin), 201);
  ok(await scan(ok(await print(expense._id, admin)).receiptToken));
  assert.equal((await Creditor.findById(creditor._id)).remainingBalance, 60, "the debt moved at validation, once");
});

test("an edited expense cancels the paper not yet used; a deleted one cannot be paid", async () => {
  const expense = await validated();
  const first = ok(await print(expense._id)).receiptToken;
  ok(await app.api("PUT", `/expenses/${expense._id}`, { ...body({ amount: 90, enteredAmount: 90 }), updateReason: "Montant" }, admin));
  refused(await scan(first), 410, "REPLACED");
  const second = ok(await print(expense._id)).receiptToken;
  ok(await app.api("DELETE", `/expenses/${expense._id}/admin`, undefined, admin));
  refused(await scan(second), 410, "EXPENSE_GONE");

  const paid = await validated();
  ok(await scan(ok(await print(paid._id)).receiptToken));
  ok(await app.api("PUT", `/expenses/${paid._id}`, { ...body({ amount: 41, enteredAmount: 41 }), updateReason: "Montant" }, admin));
  assert.equal((await Expense.findById(paid._id)).payout.status, "paid", "money given stays given");
});

test("a receipt printed the day before is still scanned; its list stays closed", async () => {
  const expense = await validated();
  const { receiptToken } = ok(await print(expense._id));
  await Expense.collection.updateOne({ expenseId: expense.expenseId }, { $set: { createdAt: new Date(Date.now() - 2 * 86400000) } });
  refused(await app.api("GET", `/expenses/${expense._id}`, undefined, cashier), 403);
  ok(await scan(receiptToken));
});

test("sale codes, unknown codes and garbage are told apart, and give nothing", async () => {
  refused(await scan(`EDM1:${"a".repeat(43)}`), 400, "SALE_RECEIPT");
  refused(await scan("DEP:0123456789ABCDEF"), 404, "UNKNOWN_CODE");
  for (const token of ["", "x", 5, null]) refused(await scan(token), 400, "INVALID_CODE");
  refused(await scan({ $ne: null }), 400);
});

test("reports and cash are untouched; the code never leaks", async () => {
  const day = async () => { const { body: summary } = await app.api("GET", "/analytics/summary", undefined, admin); return [summary.totalValidatedExpenses, summary.netCash]; };
  const expense = await validated();
  const before = await day();
  const { receiptToken } = ok(await print(expense._id));
  ok(await scan(receiptToken));
  ok(await reopen(expense._id));
  assert.deepEqual(await day(), before);
  const drained = await require("../../middleware/auditTrail").flushAuditWrites();
  assert.equal(drained.failed, 0);
  const everywhere = JSON.stringify([
    ok(await app.api("GET", "/expenses?limit=100", undefined, admin)), await AuditLog.find({}).lean(),
    ok(await app.api("GET", `/expenses/${expense._id}/history`, undefined, admin)),
  ]);
  for (const secret of [receiptToken, receiptToken.slice(4), "tokenHash", "tokenCiphertext", "printKey"]) assert.ok(!everywhere.includes(secret), secret);
  for (const action of ["expense.receipt_print", "expense.payout_confirm", "expense.receipt_reopen"]) assert.ok(await AuditLog.findOne({ action, resourceId: String(expense._id), outcome: "success" }), action);
});

test("an expense or entry sent again after a lost answer is recorded once", async () => {
  const Entry = require("../../models/Entry");
  const headers = { "X-Idempotency-Key": key() };
  const answers = await Promise.all([1, 2, 3].map(() => app.api("POST", "/expenses", body({ reason: "Une seule fois" }), cashier, headers)));
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 200, 201]);
  assert.equal(new Set(answers.map((answer) => answer.body.expenseId)).size, 1);
  assert.equal(await Expense.countDocuments({ reason: "Une seule fois" }), 1);
  assert.ok(answers.every((answer) => !("requestKey" in answer.body)));
  ok(await app.api("POST", "/expenses", body({ reason: "Une seule fois" }), cashier, { "X-Idempotency-Key": key() }), 201);

  const received = { amount: 25, enteredAmount: 25, enteredCurrency: "USD", source: "Autre", category: "Une seule fois", paymentMethod: "cash", receivedFrom: { name: "Alice", phone: "099" } };
  const entries = await Promise.all([1, 2].map(() => app.api("POST", "/entries", received, cashier, headers)));
  assert.deepEqual(entries.map((answer) => answer.status).sort(), [200, 201]);
  assert.equal(await Entry.countDocuments({ category: "Une seule fois" }), 1);
  refused(await app.api("POST", "/entries", received, cashier, { "X-Idempotency-Key": "x" }), 400);
});

test("personal details: administrators only, never in the journal", async () => {
  ok(await app.api("PUT", `/users/${cashier}/details`, { birthDate: "1995-03-12", address: "Avenue Secrète" }, admin));
  refused(await app.api("PUT", `/users/${cashier}/details`, { birthDate: "1990-01-01" }, cashier), 403);
  refused(await app.api("PUT", `/users/${cashier}/details`, { birthDate: "1995-02-30" }, admin), 400);
  const row = ok(await app.api("GET", "/users", undefined, admin)).find((user) => user._id === cashier);
  assert.equal(row.details.birthDate, "1995-03-12");
  assert.equal("details" in ok(await app.api("GET", "/users/me", undefined, cashier)), false);
  await require("../../middleware/auditTrail").flushAuditWrites();
  const journal = JSON.stringify(await AuditLog.find({ action: "user.details_change" }).lean());
  assert.match(journal, /birthDate/);
  assert.doesNotMatch(journal, /1995|Secrète/);
  ok(await app.api("PUT", `/users/${cashier}/details`, {}, admin));
  assert.equal((await User.findById(cashier).select("+details")).details, undefined);
});
