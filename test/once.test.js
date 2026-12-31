// An operation sent again after a lost answer is done once.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { once: event } = require("node:events");
const once = require("../middleware/once");
const CompletedRequest = require("../models/CompletedRequest");

const KEY = "0123456789abcdef";

async function start(t, handler) {
  const rows = new Map();
  t.mock.method(CompletedRequest, "create", async (row) => {
    if (rows.has(row._id)) throw Object.assign(new Error("duplicate"), { code: 11000 });
    rows.set(row._id, { ...row });
  });
  t.mock.method(CompletedRequest, "findById", (id) => ({ lean: async () => rows.get(id) || null }));
  t.mock.method(CompletedRequest, "updateOne", async ({ _id }, { $set }) => { Object.assign(rows.get(_id), $set); });
  t.mock.method(CompletedRequest, "deleteOne", async ({ _id }) => { rows.delete(_id); });
  const app = express();
  app.use(express.json());
  app.post("/loans/:id", (req, _res, next) => { req.user = { _id: req.get("X-User") || "u1" }; next(); }, once("loan"), handler);
  const server = app.listen(0, "127.0.0.1");
  await event(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return async (body, { key = KEY, id = "a", user = "u1" } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/loans/${id}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-User": user, ...(key ? { "X-Idempotency-Key": key } : {}) }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), replayed: response.headers.get("Idempotency-Replayed") };
  };
}

test("the second request receives the first answer and does nothing", async (t) => {
  let done = 0;
  const send = await start(t, (req, res) => { done += 1; res.status(201).json({ number: done, amount: req.body.amount }); });
  const first = await send({ amount: 5 });
  const again = await send({ amount: 5 });
  assert.deepEqual([first.status, first.body, first.replayed], [201, { number: 1, amount: 5 }, null]);
  assert.deepEqual([again.status, again.body, again.replayed], [201, first.body, "true"]);
  assert.equal(done, 1);
  assert.equal((await send({ amount: 6 })).body.code, "KEY_REUSED");
  assert.equal((await send({ amount: 5 }, { id: "b" })).body.code, "KEY_REUSED");
  assert.equal(done, 1);
  assert.equal((await send({ amount: 5 }, { user: "u2" })).status, 201, "the key of somebody else is another one");
  assert.equal((await send({ amount: 5 }, { key: "fedcba9876543210" })).status, 201);
  assert.equal((await send({ amount: 5 }, { key: "short" })).status, 400);
  assert.equal((await send({ amount: 5 }, { key: null })).status, 201, "an app not updated yet still works");
  assert.equal(done, 4);
});

test("two requests at the same time: one is done, the other is refused", async (t) => {
  let done = 0;
  let finish;
  const send = await start(t, async (_req, res) => { done += 1; await new Promise((resolve) => { finish = resolve; }); res.status(201).json({ done }); });
  const first = send({ amount: 5 });
  while (!finish) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual((({ status, body }) => [status, body.code])(await send({ amount: 5 })), [409, "ALREADY_SENT"]);
  finish();
  assert.equal((await first).status, 201);
  assert.equal(done, 1);
});

test("a refusal leaves the key free for the next attempt", async (t) => {
  let refusing = true;
  const send = await start(t, (_req, res) => (refusing ? res.status(400).json({ error: "no" }) : res.status(201).json({ ok: true })));
  assert.equal((await send({ amount: 5 })).status, 400);
  refusing = false;
  assert.equal((await send({ amount: 5 })).status, 201);
});

test("every creation is protected against being recorded twice", () => {
  const read = (file) => require("node:fs").readFileSync(require("node:path").join(__dirname, "../routes", file), "utf8");
  for (const [file, name] of [["creditors.js", "creditor.create"], ["creditors.js", "loan.create"], ["products.js", "product.create"], ["products.js", "stock.movement"], ["exchangeRates.js", "rate.create"]]) {
    assert.ok(read(file).includes(`once("${name}")`), name);
  }
  for (const file of ["sales.js", "entries.js", "expenses.js", "cashClosings.js", "stockTransfers.js"]) assert.match(read(file), /X-Idempotency-Key|requestKeyOf/, file);
});
