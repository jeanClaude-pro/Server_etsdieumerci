// Who may type a selling price: every role but "staff". The server decides.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { once } = require("node:events");

process.env.JWT_SECRET = process.env.JWT_SECRET || "sale-price-test-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY = process.env.RECEIPT_TOKEN_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString("base64");

const ExchangeRate = require("../models/ExchangeRate");
const Product = require("../models/Product");
const RevokedToken = require("../models/RevokedToken");
const SessionActivity = require("../models/SessionActivity");
const { canSetPrices } = require("../utils/accessPolicy");
const { installFakeNotificationDb } = require("./helpers/fakeNotificationDb");
const { tokenFor } = require("./helpers/auth");

test("every role but staff sets prices; an administrator can grant it to a staff member", () => {
  for (const role of ["admin", "manager", "inventory_manager", "cashier_supervisor"]) assert.equal(canSetPrices({ role }), true, role);
  assert.equal(canSetPrices({ role: "staff" }), false);
  assert.equal(canSetPrices({ role: "staff", actionPermissions: ["reprint_receipts"] }), false);
  assert.equal(canSetPrices({ role: "staff", permissions: ["/"] }), false);
  assert.equal(canSetPrices({ role: "staff", permissions: ["/"], actionPermissions: ["edit_receipts"] }), true);
  assert.equal(canSetPrices({ role: "manager", access: [{ module: "/", actions: ["sell"] }] }), false, "an administrator can take it away");
  for (const nobody of [null, undefined, {}]) assert.equal(canSetPrices(nobody), false);
});

test("a staff member's sale is refused unless it is at the catalogue price", async (t) => {
  const oid = () => new mongoose.Types.ObjectId();
  const people = {
    staff: { _id: oid(), username: "awa", role: "staff", permissions: ["/"] },
    supervisor: { _id: oid(), username: "ben", role: "cashier_supervisor" },
    stock: { _id: oid(), username: "luc", role: "inventory_manager" },
  };
  installFakeNotificationDb(t, { users: Object.values(people) });
  t.mock.method(RevokedToken, "exists", async () => null);
  t.mock.method(SessionActivity, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  t.mock.method(ExchangeRate, "getCurrentRate", async () => ({ rate: 2800 }));
  let price = 12.5;
  t.mock.method(Product, "findById", () => ({ lean: async () => ({ _id: oid(), name: "Sac", status: "active", stock: 9, price }) }));
  // Accepted sales stop here: what follows needs a real database.
  const reached = t.mock.method(mongoose, "startSession", async () => { throw new Error("stop"); });
  t.mock.method(console, "error", () => {});
  const app = express();
  app.use(express.json());
  app.use("/api/sales", require("../routes/sales"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const sell = async (who, item, extra = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/sales`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(String(people[who]._id))}` },
      body: JSON.stringify({ customer: { name: "Client" }, isWalkIn: true, exchangeRate: 2800, paymentMethod: "cash", items: [{ productId: String(oid()), quantity: 1, ...item }], ...extra }),
    });
    return { status: response.status, body: await response.json() };
  };
  const usd = (value) => ({ price: value, enteredPrice: value, enteredCurrency: "USD" });

  for (const item of [usd(1), usd(99), { price: 1 }, { price: 12.5, enteredPrice: 35000, enteredCurrency: "FC" }]) {
    const answer = await sell("staff", item);
    assert.deepEqual([answer.status, answer.body.code], [403, "PRICE_LOCKED"], JSON.stringify(item));
  }
  price = 0; // no catalogue price: nothing to sell at
  assert.equal((await sell("staff", usd(5))).body.code, "PRICE_LOCKED");
  price = 12.5;
  assert.equal(reached.mock.callCount(), 0);

  assert.notEqual((await sell("staff", usd(12.5))).status, 403);
  for (const who of ["supervisor", "stock"]) assert.notEqual((await sell(who, usd(20))).status, 403, who);
  assert.equal(reached.mock.callCount(), 3);

  // Refused before anything is written: another rate than the one in force, a
  // quantity that is not one, an expense passed off as a sale.
  const francs = (rate) => ({ price: 1, enteredPrice: 28000, enteredCurrency: "FC", exchangeRate: rate });
  assert.deepEqual((({ status, body }) => [status, body.code])(await sell("supervisor", francs(28))), [409, "RATE_CHANGED"]);
  for (const quantity of ["abc", -1, 0, null, "1e999", [1, 2]]) assert.equal((await sell("supervisor", { ...usd(20), quantity })).status, 400, String(quantity));
  assert.equal((await sell("supervisor", { ...usd(20), productId: "x" })).status, 400);
  assert.equal((await sell("supervisor", usd(20), { type: "expense", reason: "x", recipientName: "x", recipientPhone: "1", amount: 5 })).status, 410);
  assert.equal(reached.mock.callCount(), 3);
});
