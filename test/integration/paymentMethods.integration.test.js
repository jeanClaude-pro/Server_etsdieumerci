// Payment methods from the request to the reports, through the real routes.
// Records are never inserted directly here, except the ones older than the
// current names.
const test = require("node:test");
const assert = require("node:assert/strict");
const ChangeRequest = require("../../models/ChangeRequest");
const CashClosing = require("../../models/CashClosing");
const Entry = require("../../models/Entry");
const ExchangeRate = require("../../models/ExchangeRate");
const Expense = require("../../models/Expense");
const Sale = require("../../models/Sale");
const User = require("../../models/User");
const { businessDateStart } = require("../../utils/queryHelpers");
const { startIntegrationApp } = require("../helpers/integrationApp");

const DAY = "2027-03-01";
const RATE = 2800;
const PERIODS = [`date=${DAY}`, "from=2027-03-01&to=2027-03-07", "year=2027&month=3", "year=2027"];
// What a screen or an older client may send, and what is stored.
const REQUESTS = { cash: ["cash", "cash"], card: ["card", "card"], mpesa: ["transfer", "bank"], bank: ["transfer", "bank"], transfer: ["transfer", "bank"], other: ["other", "other"] };
let app, admin, cashier, manager, product;

test.before(async () => {
  app = await startIntegrationApp("payments-it");
  const make = async (username, role) => String((await User.create({ username, email: `${username}@it.test`, password: "x", role }))._id);
  admin = await make("patron", "admin");
  cashier = await make("superviseur", "cashier_supervisor");
  manager = await make("gerant", "manager");
  app.at(DAY, "10:00");
  await ExchangeRate.create({ rate: RATE, createdBy: admin, effectiveFrom: businessDateStart(DAY) });
  product = ok(await app.api("POST", "/products", { name: "Valise", category: "Bagages", price: 100, stock: 500, unit: "pcs" }, admin), 201);
});
test.after(async () => { await app?.stop(); });
test.beforeEach(async () => {
  await app.settle(60);
  for (const Model of [CashClosing, ChangeRequest, Entry, Expense, Sale]) await Model.collection.deleteMany({});
  app.at(DAY, "10:00");
});

const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); return answer.body; };
const refused = (answer) => { assert.equal(answer.status, 400, JSON.stringify(answer.body)); assert.equal(answer.body.error, "Mode de paiement non pris en charge"); };
const saleBody = (paymentMethod, { usd = 100, fc } = {}) => ({
  isWalkIn: true, customer: { name: "Client" }, paymentMethod, exchangeRate: RATE,
  items: [{ productId: product._id, quantity: 1, price: usd, ...(fc ? { enteredPrice: fc, enteredCurrency: "FC" } : { enteredPrice: usd, enteredCurrency: "USD" }) }],
});
const entryBody = (paymentMethod, amount = 50, extra = {}) => ({
  amount, enteredAmount: amount, enteredCurrency: "USD", exchangeRate: RATE, source: "Investissement", category: "Investissement",
  receivedFrom: { name: "Alice", phone: "+243812345678" }, paymentMethod, ...extra,
});
const expenseBody = (paymentMethod, amount = 10, extra = {}) => ({
  reason: "Loyer", recipientName: "Bob", recipientPhone: "+243812345678", amount, enteredAmount: amount, enteredCurrency: "USD",
  exchangeRate: RATE, paymentMethod, ...extra,
});
async function sell(method, options, headers) {
  const body = ok(await app.api("POST", "/sales", saleBody(method, options), cashier, headers), 201);
  const { token } = (await app.api("GET", `/sales/${body._id}/receipt-token`, undefined, cashier)).body;
  ok(await app.api("POST", "/sales/receipt/approve", { token: token || body.receiptToken }, cashier));
  return body;
}
const counted = (who, query = `from=${DAY}&to=${DAY}`) => app.api("GET", `/cash-closings/counted?${query}`, undefined, who);
const report = async (query) => ok(await app.api("GET", `/analytics/summary?${query}`, undefined, admin)).data;

test("every supported method is stored under one name, and only cash is expected in the drawer", async () => {
  for (const [requested, [onSale, onExpense]] of Object.entries(REQUESTS)) {
    const sale = await sell(requested);
    const entry = ok(await app.api("POST", "/entries", entryBody(requested), admin), 201);
    const expense = ok(await app.api("POST", "/expenses", expenseBody(requested), admin), 201);
    assert.equal((await Sale.findById(sale._id)).paymentMethod, onSale, requested);
    assert.equal((await Entry.findById(entry._id)).paymentMethod, onSale, requested);
    assert.equal((await Expense.findById(expense._id)).paymentMethod, onExpense, requested);
  }
  // Six methods: 600 sold, 300 of entries, 60 spent. In cash: 100 + 50 − 10.
  for (const query of PERIODS) {
    const data = await report(query);
    assert.deepEqual([data.totalRevenue, data.totalEntries, data.totalValidatedExpenses, data.netCash], [600, 300, 60, 840], query);
  }
  app.at(DAY, "18:00");
  const { closing } = ok(await app.api("POST", "/cash-closings", { physicalCashUSD: 150 }, cashier), 201);
  assert.doesNotMatch(JSON.stringify(closing), /expected|discrepancy|theoretical|gap/i, "the supervisor learns nothing");
  for (const who of [cashier, manager]) assert.equal((await counted(who)).status, 403);
  const [day] = ok(await counted(admin)).data.days;
  assert.deepEqual([day.netCashUSD, day.otherMethodsUSD, day.expectedUSD, day.countedUSD, day.gapUSD, day.unexplainedUSD], [840, -700, 140, 150, -690, 10], "10 more than the drawer should hold");
});

test("an unsupported method is refused everywhere and nothing is stored", async () => {
  const stock = async () => (await app.api("GET", `/products/${product._id}`, undefined, admin)).body.stock;
  const before = await stock();
  for (const method of ["bitcoin", "espèces", 7, ["cash"]]) {
    refused(await app.api("POST", "/sales", saleBody(method), cashier));
    refused(await app.api("POST", "/entries", entryBody(method), admin));
    refused(await app.api("POST", "/expenses", expenseBody(method), admin));
  }
  assert.deepEqual([await Sale.countDocuments(), await Entry.countDocuments(), await Expense.countDocuments()], [0, 0, 0]);
  assert.equal(await stock(), before);
});

test("an edit keeps the method it does not mention and refuses an unsupported one", async () => {
  const sale = await sell("mpesa");
  const entry = ok(await app.api("POST", "/entries", entryBody("mpesa"), admin), 201);
  const expense = ok(await app.api("POST", "/expenses", expenseBody("mpesa"), admin), 201);
  const edits = [
    [Sale, `/sales/${sale._id}`, (method) => ({ ...saleBody(method), reason: "Correction" }), "transfer"],
    [Entry, `/entries/${entry._id}`, (method) => entryBody(method, 50, { reason: "Correction" }), "transfer"],
    [Expense, `/expenses/${expense._id}`, (method) => expenseBody(method, 10, { updateReason: "Correction" }), "bank"],
  ];
  for (const [Model, path, body, expected] of edits) {
    const method = async () => (await Model.findById(path.split("/").pop())).paymentMethod;
    ok(await app.api("PUT", path, body(undefined), admin));
    assert.equal(await method(), expected, `${path} without a method`);
    refused(await app.api("PUT", path, body("bitcoin"), admin));
    assert.equal(await method(), expected, `${path} refused`);
    ok(await app.api("PUT", path, body("cash"), admin));
    assert.equal(await method(), "cash", `${path} changed on purpose`);
  }
});

test("dollars and francs keep the rate of the day they were recorded", async () => {
  await sell("cash", { usd: 100, fc: 280000 });
  await sell("mpesa", { usd: 50, fc: 140000 });
  app.at(DAY, "12:00");
  const { _id: later } = await ExchangeRate.create({ rate: 3000, createdBy: admin, effectiveFrom: new Date() });
  const sales = await Sale.find().sort({ total: 1 }).lean();
  assert.deepEqual(sales.map((sale) => [sale.total, sale.exchangeRate, sale.items[0].enteredCurrency]), [[50, RATE, "FC"], [100, RATE, "FC"]]);
  for (const query of PERIODS) assert.equal((await report(query)).netCash, 150, query);
  await ExchangeRate.deleteOne({ _id: later }); // the next tests sell at RATE
});

test("old expenses recorded as M-Pesa are found, counted once and not rewritten", async () => {
  const old = await Expense.create({
    expenseId: "OLD-1", reason: "Ancienne", recipientName: "K", recipientPhone: "0", recordedBy: "x", amount: 20, amountUSD: 20,
    enteredAmount: 20, enteredCurrency: "USD", exchangeRate: 2500, paymentMethod: "mpesa", status: "validated", createdAt: new Date(),
  });
  ok(await app.api("POST", "/expenses", expenseBody("bank", 30), admin), 201);
  ok(await app.api("POST", "/expenses", expenseBody("cash", 5), admin), 201);
  const amounts = async (method) => {
    const body = ok(await app.api("GET", `/expenses?date=${DAY}&paymentMethod=${method}`, undefined, admin));
    return (body.expenses || body.data).map((expense) => expense.amount).sort((a, b) => a - b);
  };
  assert.deepEqual(await amounts("transfer"), [20, 30], "the filter of the expense history");
  assert.deepEqual(await amounts("cash"), [5]);
  for (const query of PERIODS) assert.equal((await report(query)).totalValidatedExpenses, 55, query);
  const after = await Expense.findById(old._id);
  assert.deepEqual([after.paymentMethod, after.exchangeRate], ["mpesa", 2500]);
});

test("a sale sent twice after a lost answer is recorded once", async () => {
  const headers = { "X-Idempotency-Key": "payment-method-replay-0001" };
  const first = await app.api("POST", "/sales", saleBody("mpesa"), cashier, headers);
  const second = await app.api("POST", "/sales", saleBody("mpesa"), cashier, headers);
  assert.equal(first.status, 201);
  assert.equal(second.body._id, first.body._id);
  assert.equal(await Sale.countDocuments(), 1);
  assert.equal((await report(`date=${DAY}`)).totalRevenue, 100);
});
