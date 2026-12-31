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

test("sale, payment scan, exit scan: the sales history follows", async () => {
  const receipt = async () => ok(await app.api("GET", "/sales", undefined, admin)).data[0].receiptVerification;
  const live = async () => ok(await app.api("GET", "/live", undefined, guard)).sales;
  const start = await live();
  const sale = ok(await app.api("POST", "/sales", {
    customer: { name: "Alice" }, isWalkIn: true, paymentMethod: "cash", exchangeRate: 2800,
    items: [{ productId: String(product._id), quantity: 2, price: 10, enteredPrice: 10, enteredCurrency: "USD" }],
  }, cashier), 201);
  assert.equal((await receipt()).paymentStatus, "pending");

  // Possessing the QR and permission to approve it do not grant financial lookup.
  const lookup = (who, token) => app.api("POST", "/receipts/lookup", { token }, who);
  const denied = await lookup(cashier, sale.receiptToken);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.receipt, undefined);
  const before = await Sale.findById(sale._id).lean();
  const found = ok(await lookup(admin, sale.receiptToken)).receipt;
  assert.deepEqual([found.number, found.amountUSD, found.paid, found.out], [sale.saleId, 20, false, false]);
  assert.doesNotMatch(JSON.stringify(found), /EDM1:|tokenHash|tokenCiphertext|approvalKey|scanKey/);
  assert.deepEqual(ok(await lookup(admin, `REF:${sale.saleId}`)).receipt, found);
  assert.deepEqual(await Sale.findById(sale._id).lean(), before);

  const scan = (mode, who, key = crypto.randomUUID()) => app.api("POST", `/sales/receipt/${mode}`, { token: sale.receiptToken }, who, { "X-Idempotency-Key": key });
  const key = crypto.randomUUID();
  assert.equal(ok(await scan("approve", cashier, key)).code, "APPROVED");
  assert.equal(ok(await scan("approve", cashier, key)).code, "APPROVED");
  assert.equal(ok(await scan("approve", cashier)).code, "ALREADY_APPROVED");
  const paid = await receipt();
  assert.deepEqual([paid.paymentStatus, paid.approvedBy.username, paid.exitVerification.verified], ["approved", "awa", false]);

  const outs = await Promise.all([1, 2, 3].map(() => scan("verify", guard)));
  assert.deepEqual(outs.map((answer) => answer.body.code).sort(), ["ALREADY_VERIFIED", "ALREADY_VERIFIED", "APPROVED"]);
  await app.settle();
  assert.ok(await live() > start);

  const list = await app.api("GET", "/sales", undefined, admin);
  const row = ok(list).data.find((item) => item.saleId === sale.saleId);
  assert.equal(row.receiptVerification.exitVerification.verifiedBy.username, "luc");
  assert.doesNotMatch(JSON.stringify(list.body), /approvalKey|scanKey|tokenHash/);
  assert.equal((await Sale.findById(sale._id).lean()).receiptVerification.approvalKey, undefined);
});
