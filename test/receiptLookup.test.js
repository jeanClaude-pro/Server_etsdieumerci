// Finding a receipt by its code or number: administrators only, read-only.
process.env.JWT_SECRET = process.env.JWT_SECRET || "receipt-lookup-test-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");

const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const { Query } = require("mingo");
const { mockSessionStore, tokenFor } = require("./helpers/auth");
const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const ExpenseReceipt = require("../models/ExpenseReceipt");
const Sale = require("../models/Sale");
const StockTransfer = require("../models/StockTransfer");
const User = require("../models/User");
const { createReceiptToken, hashReceiptToken } = require("../utils/receiptTokenCrypto");
const { createCode, hashCode } = require("../utils/expenseReceipts");

const token = createReceiptToken();
const oldToken = createReceiptToken();
const dep = createCode();
const deadDep = createCode();
const trf = createCode("TRF:");
const createdAt = new Date("2026-12-02T23:30:00+02:00");
const rows = new Map([
  [Sale, [{ _id: "s1", saleId: "SALE-1", createdAt, status: "completed", total: 120, customer: { name: "Awa", phone: "1" }, paymentMethod: "cash", items: [{ name: "Sac C12", quantity: 2, price: 60 }], receiptVerification: { tokenHash: hashReceiptToken(token), invalidatedTokenHashes: [hashReceiptToken(oldToken)], paymentStatus: "approved" } }]],
  [Expense, [{ _id: "x1", expenseId: "EXP-1", createdAt, status: "validated", amount: 10, enteredAmount: 28000, enteredCurrency: "FC", recipientName: "Kasongo", recipientPhone: "2", reason: "Transport", payout: { status: "printed" } }]],
  [ExpenseReceipt, [{ expense: "x1", tokenHash: hashCode(dep), status: "active" }, { expense: "x1", tokenHash: hashCode(deadDep), status: "revoked" }]],
  [Entry, [
    { _id: "e1", entryId: "ENTRY-1-ABC", createdAt, status: "active", amount: 50, source: "Autre Source", category: "Prêt", receivedFrom: { name: "Moke", phone: "3" }, createdBy: { username: "caisse" } },
    { _id: "e2", entryId: "REPORT-2026-12-01-2026-12-02-USD", classification: "CASH_CARRY_FORWARD", createdAt, status: "active", amount: 900 },
  ]],
  [StockTransfer, [{ _id: "t1", number: "TR-1", status: "approved", shopName: "Kasumbalesa", requestedByName: "stock", requestedAt: createdAt, items: [{ name: "Valise", quantity: 3, unit: "pcs", stockAfter: 7 }], exit: { status: "printed", codeHash: hashCode(trf) } }]],
]);

function query(run) {
  const chain = { then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject) };
  for (const name of ["lean", "populate", "select"]) chain[name] = () => chain;
  return chain;
}

async function start(t, role) {
  mockSessionStore(t);
  // The router keeps its per-user rate limiter across test servers.
  const id = new User()._id.toString();
  t.mock.method(User, "findById", async () => ({ _id: id, username: "u", role, isActive: true, tokenVersion: 0, permissions: [], actionPermissions: [] }));
  for (const [Model, data] of rows) {
    t.mock.method(Model, "findOne", (filter) => query(() => data.find((row) => new Query(filter).test(row)) || null));
    t.mock.method(Model, "findById", (key) => query(() => data.find((row) => row._id === key) || null));
    for (const write of ["findOneAndUpdate", "updateOne", "updateMany", "create"]) t.mock.method(Model, write, () => { throw new Error("a lookup never writes"); });
  }
  // The mock above replaced nothing of User: only the five receipt models.
  const app = express();
  app.use(express.json());
  app.use("/api/receipts", require("../routes/receipts"));
  const server = app.listen(0);
  await once(server, "listening");
  t.after(() => server.close());
  return async (value, headers = { Authorization: `Bearer ${tokenFor(id)}` }) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/receipts/lookup`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ token: value }) });
    return { status: response.status, body: await response.json() };
  };
}

test("every receipt is found by its code, or by its number", async (t) => {
  const find = await start(t, "admin");
  for (const [value, kind, number, obsolete] of [
    [token, "sale", "SALE-1", false], [oldToken, "sale", "SALE-1", true], ["sale-1", "sale", "SALE-1", false],
    [dep, "expense", "EXP-1", false], [deadDep, "expense", "EXP-1", true], [dep.toLowerCase(), "expense", "EXP-1", false], ["REF:EXP-1", "expense", "EXP-1", false],
    ["REF:ENTRY-1-ABC", "entry", "ENTRY-1-ABC", undefined], [" ENTRY-1-ABC ", "entry", "ENTRY-1-ABC", undefined],
    [trf, "transfer", "TR-1", undefined], ["TR-1", "transfer", "TR-1", undefined],
  ]) {
    const { status, body } = await find(value);
    assert.equal(status, 200, value);
    assert.deepEqual([body.receipt.kind, body.receipt.number, body.receipt.obsolete, body.receipt.businessDate], [kind, number, obsolete, "2026-12-02"], value);
    assert.doesNotMatch(JSON.stringify(body), /[Hh]ash|stockAfter/);
  }
  const { body } = await find(dep);
  assert.deepEqual([body.receipt.enteredAmount, body.receipt.enteredCurrency, body.receipt.amountUSD, body.receipt.paid], [28000, "FC", 10, false]);
});

test("unknown codes, opening cash and odd values find nothing", async (t) => {
  const find = await start(t, "admin");
  for (const value of [createReceiptToken(), createCode(), createCode("TRF:"), "SALE-2", "REPORT-2026-12-01-2026-12-02-USD", "", "a b", ".*", { $ne: null }, null, "x".repeat(500)]) {
    assert.equal((await find(value)).status, 404, String(value));
  }
});

test("receipt lookup limits an administrator even across fresh sessions", async (t) => {
  const find = await start(t, "admin");
  for (let i = 0; i < 60; i++) assert.equal((await find("SALE-2")).status, 404);
  const blocked = await find(token);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, "TOO_MANY_ATTEMPTS");
  assert.equal(blocked.body.receipt, undefined);
});

test("nobody but an administrator can look a receipt up", async (t) => {
  for (const role of ["manager", "inventory_manager", "cashier_supervisor", "staff"]) {
    await t.test(role, async (s) => { assert.equal((await (await start(s, role))(token)).status, 403); });
  }
  await t.test("signed out", async (s) => { assert.equal((await (await start(s, "admin"))(token, {})).status, 401); });
});
