// The scans of sale receipts: what each one answers. Sales live in memory; filters run in mingo.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { once } = require("node:events");
const { Query, updateOne } = require("mingo");

process.env.JWT_SECRET = process.env.JWT_SECRET || "scan-board-test-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY = process.env.RECEIPT_TOKEN_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString("base64");

const LiveCounter = require("../models/LiveCounter");
const RevokedToken = require("../models/RevokedToken");
const SessionActivity = require("../models/SessionActivity");
const Sale = require("../models/Sale");
const liveChanges = require("../middleware/liveChanges");
const { hashReceiptToken } = require("../utils/receiptTokenCrypto");
const { installFakeNotificationDb } = require("./helpers/fakeNotificationDb");
const { tokenFor } = require("./helpers/auth");

const oid = () => new mongoose.Types.ObjectId();
const TOKEN = `EDM1:${"A".repeat(43)}`;
const KEY = "scan-key-0123456789";

async function start(t) {
  const people = Object.fromEntries([["cash", "cashier_supervisor"], ["cash2", "cashier_supervisor"], ["exit", "inventory_manager"], ["manager", "manager"], ["admin", "admin"]]
    .map(([name, role]) => [name, { _id: oid(), username: name, role }]));
  installFakeNotificationDb(t, { users: Object.values(people) });
  t.mock.method(RevokedToken, "exists", async () => null);
  t.mock.method(SessionActivity, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  const sales = [];
  const named = (sale) => {
    if (!sale) return null;
    const copy = structuredClone({ ...sale, _id: String(sale._id), receiptVerification: undefined });
    const person = (id) => (id ? { _id: id, username: Object.values(people).find((one) => String(one._id) === String(id)).username } : null);
    const { exitVerification: exit, ...receipt } = sale.receiptVerification;
    copy.receiptVerification = { ...receipt, approvedBy: person(receipt.approvedBy), exitVerification: { ...exit, verifiedBy: person(exit.verifiedBy) } };
    return copy;
  };
  const query = (run) => { const chain = { select: () => chain, populate: () => chain, then: (ok, no) => Promise.resolve().then(run).then(ok, no) }; return chain; };
  const find = (filter) => sales.find((sale) => new Query(filter).test(sale));
  const hooks = {};
  t.mock.method(Sale, "findOneAndUpdate", (filter, update) => query(() => {
    const sale = find(filter);
    if (sale) updateOne([sale], { _id: sale._id }, update);
    return named(sale);
  }));
  t.mock.method(Sale, "findOne", (filter) => query(() => { hooks.beforeRead?.(); return named(find(filter)); }));
  const counted = [];
  t.mock.method(LiveCounter, "updateOne", async (_filter, update) => { counted.push(update.$inc); });

  const app = express();
  app.use(express.json());
  app.use("/api/sales", liveChanges, require("../routes/sales"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = async (method, path, who, body, key) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/sales/receipt/${path}`, {
      method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(String(people[who]._id))}`, ...(key ? { "X-Idempotency-Key": key } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const scan = async (mode, who, key) => (await call("POST", mode, who, { token: TOKEN }, key)).body;
  sales.push({
    _id: oid(), saleId: "SALE-1", saleNumber: "SN-9", type: "sale", status: "completed", total: 30, customer: { name: "Alice" },
    items: [{ name: "Sac", quantity: 2 }, { name: "Robe", quantity: 1 }], createdAt: new Date(), saleEditApproval: null,
    receiptVerification: { tokenHash: hashReceiptToken(TOKEN), version: 1, paymentStatus: "pending", invalidatedAt: null, invalidatedTokenHashes: [], exitVerification: { verified: false } },
  });
  return { people, sales, scan, call, counted, hooks };
}

test("paid once, out once; every other scan says so and names the person", async (t) => {
  const { scan, counted } = await start(t);
  assert.equal((await scan("verify", "exit")).code, "PENDING");
  const paid = await scan("approve", "cash", KEY);
  assert.deepEqual([paid.code, paid.receiptNumber, paid.approvedBy, paid.customer], ["APPROVED", "SALE-1", "cash", "Alice"]);
  const again = await scan("approve", "cash2", "another-key-0123456789");
  assert.deepEqual([again.code, again.approvedBy], ["ALREADY_APPROVED", "cash"]);
  const out = await scan("verify", "exit", KEY);
  assert.deepEqual([out.code, out.verifiedBy, out.items], ["APPROVED", "exit", [{ name: "Sac", quantity: 2 }, { name: "Robe", quantity: 1 }]]);
  assert.equal((await scan("verify", "exit")).code, "ALREADY_VERIFIED");
  assert.equal((await scan("verify", "admin", KEY)).code, "ALREADY_VERIFIED", "the key belongs to one person");
  assert.ok(counted.length >= 2 && counted.every((change) => change.sales === 1), "open pages are told");
  assert.doesNotMatch(JSON.stringify([paid, out]), /tokenHash|approvalKey|scanKey/);
});

test("a scan sent again after a lost answer is confirmed, not called a second use", async (t) => {
  const { scan } = await start(t);
  for (let round = 0; round < 2; round += 1) assert.equal((await scan("approve", "cash", KEY)).code, "APPROVED");
  for (let round = 0; round < 2; round += 1) assert.equal((await scan("verify", "exit", KEY)).code, "APPROVED");
});

test("two people scanning at once: one is confirmed, the other told", async (t) => {
  const { scan } = await start(t);
  const answers = await Promise.all([scan("approve", "cash", "k".repeat(20)), scan("approve", "cash2", "m".repeat(20))]);
  assert.deepEqual(answers.map(({ code }) => code).sort(), ["ALREADY_APPROVED", "APPROVED"]);
});

test("a payment confirmed while the exit is being checked lets the goods out", async (t) => {
  const { scan, sales, hooks } = await start(t);
  hooks.beforeRead = () => { hooks.beforeRead = null; sales[0].receiptVerification.paymentStatus = "approved"; };
  assert.equal((await scan("verify", "exit")).code, "APPROVED");
});

test("no list of receipts is served to the scanning screens", async (t) => {
  const { call } = await start(t);
  for (const list of ["board/exit", "board/payment"]) for (const who of ["admin", "exit", "cash"]) assert.equal((await call("GET", list, who)).status, 404, `${who} ${list}`);
});

test("expenses are scanned from Validation paiement, by the cashier supervisor alone", async (t) => {
  const { people } = await start(t);
  const receipts = require("../utils/expenseReceipts");
  const paid = { _id: oid(), expenseId: "EXP-1", payout: { paidAt: new Date(), paidByName: "cash" } };
  const confirm = t.mock.method(receipts, "confirmPayout", async () => paid);
  const app = express();
  app.use(express.json());
  app.use("/api/expenses", require("../routes/expenses"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const scan = async (who) => (await fetch(`http://127.0.0.1:${server.address().port}/api/expenses/payout/scan`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(String(people[who]._id))}` }, body: JSON.stringify({ token: "DEP:0123456789ABCDEF" }),
  })).status;
  for (const who of ["admin", "manager", "exit"]) assert.equal(await scan(who), 403, who);
  assert.equal(confirm.mock.callCount(), 0);
  // Custom pages do not take away the page of the role.
  people.cash.permissions = ["/sales"];
  assert.equal(await scan("cash"), 200);
});

test("changes are counted by area; an approved request may touch them all", () => {
  assert.deepEqual(liveChanges.areasOf("/api/sales/receipt/approve?x=1"), ["sales"]);
  assert.deepEqual(liveChanges.areasOf("/api/expenses/payout/scan"), ["expenses"]);
  assert.deepEqual(liveChanges.areasOf("/api/approvals/1/decision"), ["sales", "entries", "expenses", "closings"]);
  assert.deepEqual(liveChanges.areasOf("/api/cash-closings/1/validate"), ["closings"]);
  assert.deepEqual(liveChanges.areasOf("/api/closings"), ["closings"]);
  assert.deepEqual(liveChanges.areasOf("/api/users"), []);
});
