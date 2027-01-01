// The two papers of an entry: one code, scanned once, by the cashier supervisor.
process.env.JWT_SECRET ||= "entry-receipts-test-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const mongoose = require("mongoose");
const { Query } = require("mingo");
const { mockSessionStore, tokenFor } = require("./helpers/auth");
const Entry = require("../models/Entry");
const User = require("../models/User");
const receipts = require("../utils/entryReceipts");
const { normalizeCode } = require("../utils/expenseReceipts");

const oid = () => new mongoose.Types.ObjectId();
const KEY = "k".repeat(24);

function set(row, update) {
  const write = (path, value, push) => {
    const keys = path.split(".");
    const last = keys.pop();
    const target = keys.reduce((node, key) => (node[key] ??= {}), row);
    if (push) (target[last] ??= []).push(value); else target[last] = value;
  };
  for (const [path, value] of Object.entries(update.$set || {})) write(path, value);
  for (const [path, value] of Object.entries(update.$push || {})) write(path, value, true);
}

async function start(t) {
  mockSessionStore(t);
  const people = Object.fromEntries(["admin", "manager", "inventory_manager", "cashier_supervisor", "staff"].map((role) => [role, { _id: oid(), username: role, role, isActive: true }]));
  // Given by an administrator: the role still decides who scans.
  people.manager.access = [{ module: "/payment-approval", actions: ["expenses"] }, { module: "/entry", actions: [] }];
  t.mock.method(User, "findById", async (id) => Object.values(people).find((one) => String(one._id) === String(id)) || null);
  const { code, reception } = receipts.newReception();
  const row = { _id: oid(), entryId: "ENTRY-1", status: "active", amount: 50, source: "s", category: "c", paymentMethod: "cash", receivedFrom: { name: "Moke", phone: "1" }, createdAt: new Date(), reception };
  const find = (filter) => { const plain = { ...filter }; return String(plain._id ?? row._id) === String(row._id) && new Query(Object.fromEntries(Object.entries(plain).filter(([key]) => key !== "_id"))).test(row) ? JSON.parse(JSON.stringify(row)) : null; };
  const chain = (value) => { const query = { select: () => query, lean: async () => value() }; return query; };
  t.mock.method(Entry, "findOne", (filter) => chain(() => find(filter)));
  t.mock.method(Entry, "findById", () => chain(() => row));
  t.mock.method(Entry, "findOneAndUpdate", (filter, update) => chain(() => { if (!find(filter)) return null; set(row, update); return find({}); }));
  t.mock.method(Entry, "updateOne", async (filter, update) => { if (find(filter)) set(row, update); });
  const app = express();
  app.use(express.json());
  app.use("/api/entries", require("../routes/entries"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = async (path, who, body = {}, key) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/entries${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(String(people[who]._id))}`, ...(key ? { "X-Idempotency-Key": key } : {}) }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { call, code, row, scan: (who, token, key) => call("/reception/scan", who, { token }, key) };
}

test("only the cashier supervisor scans an entry, even when the action was given to somebody else", async (t) => {
  const { scan, code, row } = await start(t);
  for (const who of ["admin", "manager", "inventory_manager", "staff"]) assert.equal((await scan(who, code)).status, 403, who);
  assert.equal(row.reception.status, "pending");
});

test("either paper confirms the money once; the other then says it is done", async (t) => {
  const { scan, code, row } = await start(t);
  const first = await scan("cashier_supervisor", ` ${code.toLowerCase()} `, KEY);
  assert.equal(first.status, 200);
  assert.deepEqual([first.body.entry.entryId, first.body.receivedByName], ["ENTRY-1", "cashier_supervisor"]);
  assert.equal(row.reception.status, "received");
  assert.equal(row.amount, 50, "no figure moves");
  assert.equal((await scan("cashier_supervisor", code, KEY)).status, 200, "the same scan after a lost answer");
  const second = await scan("cashier_supervisor", code, "m".repeat(24));
  assert.deepEqual([second.status, second.body.code], [409, "ALREADY_RECEIVED"]);
  assert.doesNotMatch(JSON.stringify([first, second]), /codeHash|codeCiphertext|scanKey/);
});

test("a deleted, modified or unknown entry is refused", async (t) => {
  const { scan, code, row, call } = await start(t);
  await receipts.replaceAfterEdit(row._id, ["description"]);
  assert.equal((await call(`/${row._id}/receipt`, "cashier_supervisor")).body.receiptToken, code, "another copy, same code");
  await receipts.replaceAfterEdit(row._id, ["amount"]);
  const old = await scan("cashier_supervisor", code);
  assert.deepEqual([old.status, old.body.code], [410, "REPLACED"]);
  const next = (await call(`/${row._id}/receipt`, "cashier_supervisor")).body.receiptToken;
  assert.notEqual(next, code);
  row.status = "deleted";
  assert.equal((await scan("cashier_supervisor", next)).body.code, "ENTRY_GONE");
  assert.equal((await call(`/${row._id}/receipt`, "cashier_supervisor")).status, 409);
  assert.equal((await scan("cashier_supervisor", "ENT:0123456789ABCDEF")).status, 404);
  for (const wrong of ["DEP:0123456789ABCDEF", "", null, { $ne: "" }]) assert.equal((await scan("cashier_supervisor", wrong)).status, 400);
  assert.equal(normalizeCode(next), null, "never taken for an expense");
});
