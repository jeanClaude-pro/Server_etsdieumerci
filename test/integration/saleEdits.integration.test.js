// On a real MongoDB: only completed sales count, in every module; an edit counts
// once an administrator has accepted it, and then only its last version does.
const test = require("node:test");
const assert = require("node:assert/strict");
const ExchangeRate = require("../../models/ExchangeRate");
const Product = require("../../models/Product");
const Sale = require("../../models/Sale");
const User = require("../../models/User");
const { startIntegrationApp } = require("../helpers/integrationApp");

const DAY = "2027-03-01";
const NEXT = "2027-03-02";
let app, admin, cashier, product;
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); return answer.body; };
const get = async (path, who = admin) => ok(await app.api("GET", path, undefined, who));
test.before(async () => {
  app = await startIntegrationApp("sale-edits-it");
  app.at(DAY, "09:00");
  const make = async (username, role) => String((await User.create({ username, email: `${username}@it.test`, password: "x", role }))._id);
  admin = await make("patron", "admin");
  cashier = await make("awa", "cashier_supervisor");
  await ExchangeRate.create({ rate: 2800, createdBy: admin, effectiveFrom: new Date("2020-01-01") });
});
test.beforeEach(async () => {
  app.at(DAY, "10:00");
  await app.settle(60);
  await Sale.collection.deleteMany({});
  product = await Product.create({ name: `Sac ${Math.random()}`, category: "Sacs", stock: 50, status: "active" });
});
test.after(async () => { await app?.stop(); });

const bodyOf = (quantity, phone = "0990000001", extra = {}) => ({
  customer: { name: `Client ${phone}`, phone }, isWalkIn: false, paymentMethod: "cash", exchangeRate: 2800,
  items: [{ productId: String(product._id), quantity, price: 10, enteredPrice: 10, enteredCurrency: "USD" }], ...extra,
});
const sell = async (quantity, phone) => ok(await app.api("POST", "/sales", bodyOf(quantity, phone), cashier), 201);
const edit = (sale, quantity, who, phone) => app.api("PUT", `/sales/${sale._id}`, { ...bodyOf(quantity, phone), reason: "erreur" }, who);
const decide = (sale, decision, who = admin) => app.api("POST", `/sales/edit-approvals/${sale._id}/decision`, { decision }, who);

/** The same sales, asked of every module that counts them. */
async function everywhere(day = DAY) {
  const [history, daily, report, series, dashboard, moves, customers, scans] = await Promise.all([
    get(`/sales?type=sale&date=${day}`), get(`/sales/stats/daily?date=${day}`), get(`/analytics/summary?date=${day}`), get(`/analytics/timeseries?from=${day}&to=${day}`),
    get(`/dashboard/summary?from=${day}&to=${day}`), get(`/products/movements?date=${day}`), get(`/customers?date=${day}`), get(`/sales/scan-stats?date=${day}`),
  ]);
  const sum = (rows, key) => (rows || []).reduce((total, row) => total + (row[key] || 0), 0);
  return {
    history: [history.summary.salesCount, history.summary.revenue],
    daily: [daily.totalSales, daily.totalRevenue],
    report: [report.data.totalSales, report.data.totalRevenue],
    series: [sum(series.points, "sales"), sum(series.points, "revenue")],
    dashboard: [dashboard.transactions.sales, null],
    articles: [null, 10 * sum(moves.data.filter((row) => row.product === String(product._id)), "sold")],
    customers: [customers.summary.purchases, customers.summary.spent],
    scans: [scans.data?.total ?? scans.total, null],
  };
}
async function counts(sales, revenue, day) {
  for (const [module, [count, amount]] of Object.entries(await everywhere(day))) {
    assert.notEqual(count, undefined, module);
    if (count !== null) assert.equal(count, sales, `${module}: number of sales`);
    if (amount !== null) assert.equal(amount, revenue, `${module}: amount`);
  }
}
const stock = async () => (await Product.findById(product._id)).stock;
const drawer = async (day = DAY) => (await get(`/analytics/summary?date=${day}`)).data.netCash;

test("only completed sales count, in every module", async () => {
  await sell(2);
  for (const status of ["pending", "voided", "corrected", "refunded"]) {
    const other = await sell(5);
    await Sale.collection.updateOne({ _id: (await Sale.findById(other._id))._id }, { $set: { status } });
  }
  await counts(1, 20);
  assert.equal(await drawer(), 20);
  assert.equal((await get(`/sales?type=sale&date=${DAY}`)).data.length, 5, "all of them stay listed");
});

test("a proposed edit changes nothing until the administrator accepts it", async () => {
  const sale = await sell(2);
  ok(await edit(sale, 5, cashier), 202);
  await counts(1, 20);
  assert.equal(await stock(), 48);
  assert.equal((await edit(sale, 7, admin)).status, 409, "one proposal at a time, for the administrator too");
  assert.equal((await decide(sale, "approved", cashier)).status, 403, "the administrator only");
  await counts(1, 20);
  ok(await decide(sale, "rejected"));
  await counts(1, 20);
  assert.equal(await stock(), 48);
});

test("accepted, the last version is the one counted, once, on the day of the sale", async () => {
  const sale = await sell(2);
  ok(await edit(sale, 5, cashier), 202);
  app.at(NEXT, "10:00");
  const answers = await Promise.all([decide(sale, "approved"), decide(sale, "approved")]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409], "two presses, one decision");
  await counts(1, 50);
  await counts(0, 0, NEXT);
  assert.equal(await stock(), 45);
  // Again, by the administrator, for another customer.
  ok(await edit(sale, 3, admin, "0990000002"));
  await counts(1, 30);
  assert.equal(await stock(), 47);
  const people = (await get("/customers")).customers;
  const spent = (phone) => people.find((one) => one.phone === phone)?.totalSpent;
  assert.deepEqual([spent("0990000001"), spent("0990000002")], [0, 30]);
  const saved = await Sale.findById(sale._id).lean();
  assert.deepEqual([saved.status, saved.total, saved.editHistory.length], ["completed", 30, 2]);
  assert.equal(await Sale.countDocuments(), 1);
});

test("the former receipt is refused after an edit; the new one is scanned", async () => {
  const sale = await sell(2);
  ok(await edit(sale, 4, cashier), 202);
  const scan = (token) => app.api("POST", "/sales/receipt/approve", { token }, cashier);
  assert.equal((await scan(sale.receiptToken)).body.code, "EDIT_PENDING");
  ok(await decide(sale, "approved"));
  assert.equal((await scan(sale.receiptToken)).body.code, "OBSOLETE");
  const answer = await get(`/sales/${sale._id}/receipt-token`, admin);
  const token = answer.token ?? answer.receiptToken;
  const paid = ok(await scan(token));
  assert.equal(paid.code, "APPROVED");
  await counts(1, 40);
});

test("a cancelled sale is closed: no edit, no scan, its articles return once", async () => {
  const sale = await sell(4);
  ok(await app.api("PATCH", `/sales/${sale._id}/void`, { reason: "erreur" }, admin));
  assert.equal(await stock(), 50);
  for (const status of ["voided", "corrected", "refunded"]) {
    await Sale.updateOne({ _id: sale._id }, { $set: { status } });
    assert.equal((await app.api("PATCH", `/sales/${sale._id}/void`, { reason: "encore" }, admin)).status, 409, status);
    assert.ok([400, 409].includes((await edit(sale, 1, admin)).status), status);
    assert.equal((await app.api("POST", "/sales/receipt/approve", { token: sale.receiptToken }, cashier)).body.code, "CANCELLED", status);
  }
  await counts(0, 0);
  ok(await app.api("DELETE", `/sales/${sale._id}`, undefined, admin));
  assert.equal(await stock(), 50);
});

test("an edit keeps at least one article and stays a sale", async () => {
  const sale = await sell(2);
  for (const body of [{ items: [] }, { items: undefined }]) assert.equal((await app.api("PUT", `/sales/${sale._id}`, { ...bodyOf(2), ...body, reason: "x" }, admin)).status, 400);
  assert.equal((await app.api("PUT", `/sales/${sale._id}`, { type: "expense", reason: "x", recipientName: "K", recipientPhone: "1", amount: 999 }, admin)).status, 400);
  await counts(1, 20);
});
