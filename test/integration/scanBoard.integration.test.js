const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const ExchangeRate = require("../../models/ExchangeRate");
const Product = require("../../models/Product");
const Sale = require("../../models/Sale");
const User = require("../../models/User");
const { startIntegrationApp } = require("../helpers/integrationApp");

let app, admin, cashier, guard, product;
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); return answer.body; };
test.before(async () => {
  app = await startIntegrationApp("scan-board-it");
  const make = async (username, role) => String((await User.create({ username, email: `${username}@it.test`, password: "x", role }))._id);
  admin = await make("patron", "admin");
  cashier = await make("awa", "cashier_supervisor");
  guard = await make("luc", "inventory_manager");
  await ExchangeRate.create({ rate: 2800, createdBy: admin, effectiveFrom: new Date("2020-01-01") });
  product = await Product.create({ name: "Sac", category: "Sacs", price: 10, stock: 50, status: "active" });
});
test.after(async () => { await app?.stop(); });

test("sale, payment scan, exit scan: each screen follows, and the sales history too", async () => {
  const board = async (stage, who) => ok(await app.api("GET", `/sales/receipt/board/${stage}`, undefined, who));
  const live = async () => ok(await app.api("GET", "/live", undefined, guard)).sales;
  const start = await live();
  const sale = ok(await app.api("POST", "/sales", {
    customer: { name: "Alice" }, isWalkIn: true, paymentMethod: "cash", exchangeRate: 2800,
    items: [{ productId: String(product._id), quantity: 2, price: 10, enteredPrice: 10, enteredCurrency: "USD" }],
  }, cashier), 201);
  assert.deepEqual((await board("payment", cashier)).waiting.map((row) => [row.receiptNumber, row.pieces]), [[sale.saleId, 2]]);
  assert.equal((await board("exit", guard)).waitingCount, 0);

  const scan = (mode, who, key = crypto.randomUUID()) => app.api("POST", `/sales/receipt/${mode}`, { token: sale.receiptToken }, who, { "X-Idempotency-Key": key });
  const key = crypto.randomUUID();
  assert.equal(ok(await scan("approve", cashier, key)).code, "APPROVED");
  assert.equal(ok(await scan("approve", cashier, key)).code, "APPROVED");
  assert.equal(ok(await scan("approve", cashier)).code, "ALREADY_APPROVED");
  const waiting = await board("exit", guard);
  assert.deepEqual([waiting.waitingCount, waiting.waiting[0].receiptNumber, waiting.waiting[0].paidBy], [1, sale.saleId, "awa"]);

  const outs = await Promise.all([1, 2, 3].map(() => scan("verify", guard)));
  assert.deepEqual(outs.map((answer) => answer.body.code).sort(), ["ALREADY_VERIFIED", "ALREADY_VERIFIED", "APPROVED"]);
  const done = await board("payment", cashier);
  assert.deepEqual([done.waitingCount, done.done[0].out, done.done[0].outBy], [0, true, "luc"]);
  await app.settle();
  assert.ok(await live() > start);

  const list = await app.api("GET", "/sales", undefined, admin);
  const row = ok(list).data.find((item) => item.saleId === sale.saleId);
  assert.equal(row.receiptVerification.exitVerification.verifiedBy.username, "luc");
  assert.doesNotMatch(JSON.stringify(list.body), /approvalKey|scanKey|tokenHash/);
  assert.equal((await Sale.findById(sale._id).lean()).receiptVerification.approvalKey, undefined);
});
