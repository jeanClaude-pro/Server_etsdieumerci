// On a real MongoDB: the totals of every module leave out what was cancelled,
// rejected or deleted, and the periods answer with what happened during them.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const ExchangeRate = require("../../models/ExchangeRate");
const Product = require("../../models/Product");
const User = require("../../models/User");
const { startIntegrationApp } = require("../helpers/integrationApp");

let app, admin, cashier, manager, product;
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); return answer.body; };
const get = async (path, who = admin) => ok(await app.api("GET", path, undefined, who));
test.before(async () => {
  app = await startIntegrationApp("period-totals-it");
  const make = async (username, role) => String((await User.create({ username, email: `${username}@it.test`, password: "x", role }))._id);
  admin = await make("patron", "admin");
  cashier = await make("awa", "cashier_supervisor");
  manager = await make("luc", "manager");
  await ExchangeRate.create({ rate: 2800, createdBy: admin, effectiveFrom: new Date("2020-01-01") });
  product = await Product.create({ name: "Sac", category: "Sacs", stock: 50, status: "active" });
});
test.after(async () => { await app?.stop(); });

test("a cancelled sale leaves the sales, the customer and the articles", async () => {
  const sell = async (quantity) => ok(await app.api("POST", "/sales", {
    customer: { name: "Alice", phone: "0990000001" }, isWalkIn: false, paymentMethod: "cash", exchangeRate: 2800,
    items: [{ productId: String(product._id), quantity, price: 10, enteredPrice: 10, enteredCurrency: "USD" }],
  }, cashier), 201);
  await sell(2);
  const wrong = await sell(5);
  ok(await app.api("PATCH", `/sales/${wrong._id}/void`, { reason: "erreur" }, admin));
  const sales = await get("/sales?type=sale");
  assert.deepEqual([sales.summary.revenue, sales.summary.salesCount, sales.summary.cancelledCount, sales.data.length], [20, 1, 1, 2]);
  const today = sales.timeframe.end.slice(0, 10);
  for (const query of ["", `?date=${today}`]) {
    const customers = await get(`/customers${query}`);
    assert.deepEqual([customers.summary.spent, customers.summary.purchases, customers.customers[0].totalSpent], [20, 1, 20], query);
  }
  assert.equal((await get("/customers?date=2020-01-01")).summary.customers, 0);
  const [moved] = (await get("/products/movements")).data.filter((row) => row.product === String(product._id));
  assert.equal(moved.sold, 2);
});

test("an entry has two papers and one scan; deleted, it counts nowhere", async () => {
  const record = async (amount) => ok(await app.api("POST", "/entries", {
    amount, enteredAmount: amount, enteredCurrency: "USD", exchangeRate: 2800, source: "Paiement Client", category: "Prêt", paymentMethod: "cash", receivedFrom: { name: "Moke", phone: "1" },
  }, manager), 201);
  const kept = await record(30);
  const removed = await record(400);
  const scan = (who, token) => app.api("POST", "/entries/reception/scan", { token }, who, { "X-Idempotency-Key": crypto.randomUUID() });
  for (const who of [admin, manager]) assert.equal((await scan(who, kept.receiptToken)).status, 403);
  const answers = await Promise.all([1, 2, 3].map(() => scan(cashier, kept.receiptToken)));
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409, 409]);
  ok(await app.api("DELETE", `/entries/${removed._id}`, undefined, admin));
  assert.equal((await scan(cashier, removed.receiptToken)).body.code, "ENTRY_GONE");
  const list = await get("/entries?status=all");
  assert.deepEqual([list.summary.totalAmount, list.summary.categories["Prêt"].amount, list.data.length], [30, 30, 2]);
  assert.doesNotMatch(JSON.stringify(list), /codeHash|codeCiphertext|scanKey/);
  assert.equal(list.data.find((row) => row._id === kept._id).reception.status, "received");
  assert.equal((await get(`/entries/stats/summary`)).totals.totalAmount, 30);
  const again = ok(await app.api("POST", `/entries/${kept._id}/receipt`, {}, manager));
  assert.equal(again.receiptToken, kept.receiptToken);
  ok(await app.api("PUT", `/entries/${kept._id}`, { amount: 35, source: "Paiement Client", category: "Prêt", paymentMethod: "cash", receivedFrom: { name: "Moke", phone: "1" }, enteredAmount: 35, enteredCurrency: "USD", exchangeRate: 2800, reason: "erreur" }, admin));
  assert.equal((await get("/entries?edited=1")).pagination.totalRecords, 1);
});

test("a rejected expense is never spent; its author may correct a pending one", async () => {
  const spend = async (amount, who = manager) => ok(await app.api("POST", "/expenses", { reason: "Transport", recipientName: "K", recipientPhone: "1", amount, enteredAmount: amount, enteredCurrency: "USD", exchangeRate: 2800, paymentMethod: "cash" }, who), 201);
  await spend(10, admin);
  const refused = await spend(700);
  const waiting = await spend(25);
  ok(await app.api("PATCH", `/expenses/${refused._id}/reject`, { reason: "non" }, admin));
  const { summary } = await get("/expenses");
  assert.deepEqual([summary.totalAmount, summary.averageAmount, summary.pending.amount, summary.rejected.amount], [10, 10, 25, 700]);
  assert.equal((await get("/expenses/stats/summary")).totals.totalAmount, 10);
  const change = { reason: "Taxi", recipientName: "K", recipientPhone: "1", amount: 20 };
  assert.equal((await app.api("PUT", `/expenses/${waiting._id}`, change, cashier)).status, 403, "somebody else's");
  assert.equal((await app.api("PUT", `/expenses/${waiting._id}`, change, manager)).status, 202);
  const [request] = (await get("/approvals/pending")).data;
  ok(await app.api("POST", `/approvals/${request._id}/decision`, { decision: "approved" }, admin));
  const history = await get("/approvals/history");
  assert.deepEqual([history.summary.approved, history.data[0].action], [1, "expense.update"]);
  assert.equal((await get("/approvals/history?date=2020-01-01")).data.length, 0);
});

test("debts and rates answer for a period", async () => {
  const creditor = ok(await app.api("POST", "/creditors", { name: "Banque", type: "bank" }, admin, { "X-Idempotency-Key": crypto.randomUUID() }), 201);
  ok(await app.api("POST", `/creditors/${creditor._id}/loans`, { amount: 100, enteredAmount: 100, enteredCurrency: "USD", exchangeRate: 2800 }, admin, { "X-Idempotency-Key": crypto.randomUUID() }), 201);
  ok(await app.api("POST", "/expenses", { reason: "Dette", recipientName: "Banque", expenseType: "repayment", creditorId: creditor._id, amount: 40, enteredAmount: 40, enteredCurrency: "USD", exchangeRate: 2800, paymentMethod: "cash" }, admin), 201);
  const now = await get("/creditors/overview");
  assert.deepEqual(now.summary, { borrowed: 100, repaid: 40, outstanding: 60 });
  assert.equal(now.movements.length, 2);
  assert.deepEqual((await get("/creditors/overview?date=2020-01-01")).summary, { borrowed: 0, repaid: 0, outstanding: 60 });
  assert.equal((await get("/exchange-rates/history?year=2020")).total, 1);
  assert.equal((await get("/exchange-rates/history?year=2021")).total, 0);
});
