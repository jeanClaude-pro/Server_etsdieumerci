// Modules and actions an administrator chooses for a user, on real routes and
// a real database. Which endpoint each one opens: endpointAccess.integration.
const test = require("node:test");
const assert = require("node:assert/strict");
const AuditLog = require("../../models/AuditLog");
const ExchangeRate = require("../../models/ExchangeRate");
const Product = require("../../models/Product");
const User = require("../../models/User");
const generateToken = require("../../utils/generateToken");
const { startIntegrationApp } = require("../helpers/integrationApp");

let app;
const people = {};

test.before(async () => {
  app = await startIntegrationApp("module-access-it");
  for (const role of ["admin", "manager", "inventory_manager", "cashier_supervisor", "staff"]) {
    people[role] = String((await User.create({ username: role, email: `${role}@it.test`, password: "x", role }))._id);
  }
  await ExchangeRate.create({ rate: 2800, createdBy: people.admin, effectiveFrom: new Date("2020-01-01") });
});
test.after(async () => { await app?.stop(); });
test.beforeEach(async () => {
  for (const role of Object.keys(people)) await User.updateOne({ _id: people[role] }, { $unset: { access: "" }, $set: { permissions: [], actionPermissions: [], role, isActive: true } });
});

const give = (who, access, by = "admin") => app.api("PUT", `/users/${people[who]}/access`, { access }, people[by]);
const status = async (method, path, who, body) => (await app.api(method, path, body, people[who])).status;
const sessionAccess = async (who) => Object.fromEntries((await app.api("GET", "/auth/session", undefined, people[who])).body.user.access.map(({ module, actions }) => [module, actions]));

test("the choice replaces the role's access at once, in the same session, and can be undone", async () => {
  const session = { token: generateToken(await User.findById(people.manager)) };
  const get = async (path) => (await app.api("GET", path, undefined, session)).status;
  assert.deepEqual([await get("/sales"), await get("/customers")], [200, 403]);

  const saved = await give("manager", [{ module: "/customers", actions: [] }, { module: "/", actions: ["price", "sell"] }]);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.access, [{ module: "/", actions: ["sell", "price"] }, { module: "/customers", actions: [] }], "in the order of the menu");
  assert.equal(saved.body.permissions, undefined);
  assert.deepEqual([await get("/sales"), await get("/customers")], [403, 200]);
  assert.deepEqual(await sessionAccess("manager"), { "/": ["sell", "price"], "/customers": [] });

  assert.equal((await give("manager", [])).status, 200);
  assert.deepEqual([await get("/sales"), await get("/customers"), await get("/products")], [403, 403, 403], "nothing at all is a choice too");
  assert.deepEqual(await sessionAccess("manager"), {});

  assert.equal((await give("manager", null)).body.access, null);
  assert.deepEqual([await get("/sales"), await get("/customers")], [200, 403]);
});

test("only an administrator chooses, never for an administrator, and every choice is in the journal", async () => {
  await AuditLog.collection.deleteMany({});
  for (const who of ["manager", "inventory_manager", "cashier_supervisor", "staff"]) assert.equal((await give("staff", [{ module: "/reports", actions: [] }], who)).status, 403, who);
  const admin = await give("admin", [{ module: "/entry", actions: [] }]);
  assert.deepEqual([admin.status, admin.body.code], [409, "ADMIN_HAS_ALL"]);
  assert.equal((await app.api("PUT", `/users/${"a".repeat(24)}/access`, { access: null }, people.admin)).status, 404);
  assert.equal((await give("staff", [{ module: "/reports", actions: [] }])).status, 200);
  await app.settle();
  const entry = await AuditLog.findOne({ action: "user.access_change", outcome: "success" }).lean();
  assert.equal(entry.resourceId, people.staff);
  assert.match(JSON.stringify(entry), /"after":\["\/reports"\]/);
  assert.equal((await User.findById(people.staff)).role, "staff");
});

test("a former role's modules do not follow the user, nor reach an administrator", async () => {
  await give("staff", [{ module: "/reports", actions: [] }]);
  const promoted = await app.api("PUT", `/users/${people.staff}/role`, { role: "manager" }, people.admin);
  assert.deepEqual([promoted.body.role, promoted.body.access], ["manager", null]);
  assert.deepEqual([await status("GET", "/analytics/summary", "staff"), await status("GET", "/sales", "staff")], [403, 200]);
  await User.updateOne({ _id: people.admin }, { $set: { access: [{ module: "/entry", actions: [] }] } });
  assert.equal(await status("GET", "/audit", "admin"), 200, "nothing stored restricts an administrator");
});

test("permissions given before keep the meaning they had, until the access is saved", async () => {
  await User.updateOne({ _id: people.cashier_supervisor }, { $set: { permissions: ["/sales", "/dashboard"] } });
  assert.deepEqual(await sessionAccess("cashier_supervisor"), { "/sales": ["edit", "print"], "/payment-approval": ["expenses"], "/reports/cash-closing": [] });
  await User.updateOne({ _id: people.staff }, { $set: { permissions: ["/", "/admin"], actionPermissions: ["edit_receipts"] } });
  assert.deepEqual(await sessionAccess("staff"), { "/": ["sell", "price"] });
  const row = (await app.api("GET", "/users", undefined, people.admin)).body.find((user) => user._id === people.staff);
  assert.deepEqual(row.access, [{ module: "/", actions: ["sell", "price"] }], "shown to the administrator as it is");
  await User.updateOne({ _id: people.manager }, { $set: { actionPermissions: ["reprint_receipts"] } });
  assert.deepEqual(await sessionAccess("manager"), await (async () => { await User.updateOne({ _id: people.manager }, { $set: { actionPermissions: [] } }); return sessionAccess("manager"); })());

  assert.equal((await give("staff", null)).status, 200);
  assert.deepEqual(await sessionAccess("staff"), {});
  assert.deepEqual([(await User.findById(people.staff)).permissions.length, (await User.findById(people.staff)).actionPermissions.length], [0, 0]);
});

test("a delivery may be entered by whom it was given to; correcting the stock stays with administrators", async () => {
  await give("staff", [{ module: "/products", actions: ["create", "restock"] }]);
  const created = await app.api("POST", "/products", { name: "Sac", category: "Sacs", price: 10, stock: 5, unit: "pcs" }, people.staff);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const move = (type, quantity) => status("POST", `/products/${created.body._id}/stock-movements`, "staff", { type, quantity, reason: "Livraison" });
  assert.ok([200, 201].includes(await move("restock", 3)));
  assert.equal(await move("adjustment", -2), 403);
  assert.equal(await move("restock", -2), 400);
  assert.equal((await Product.findById(created.body._id)).stock, 8);
  assert.equal(await status("PUT", `/products/${created.body._id}`, "staff", { price: 1 }), 403);
  assert.equal(await status("DELETE", `/products/${created.body._id}`, "staff"), 403);
});

test("without the price action a sale only passes at the catalogue price", async () => {
  await give("manager", [{ module: "/", actions: ["sell"] }]);
  const product = await Product.create({ name: "Montre", category: "Montres", price: 12, stock: 9, unit: "pcs", status: "active" });
  const sell = (price) => app.api("POST", "/sales", { customer: { name: "Client" }, isWalkIn: true, exchangeRate: 2800, paymentMethod: "cash", items: [{ productId: String(product._id), quantity: 1, price, enteredPrice: price, enteredCurrency: "USD" }] }, people.manager);
  assert.deepEqual((({ status: code, body }) => [code, body.code])(await sell(5)), [403, "PRICE_LOCKED"]);
  assert.equal((await sell(12)).status, 201);
});

test("no stock figure ever reaches somebody else than an administrator", async () => {
  const product = await Product.create({ name: "Ceinture", category: "Sacs", price: 12, stock: 7654, minStock: 4321, unit: "pcs", status: "active", stockTrackedSince: new Date() });
  const everything = [{ module: "/", actions: ["sell", "price", "transfer"] }, { module: "/products", actions: ["create", "restock"] }, { module: "/sales", actions: ["edit", "print"] },
    { module: "/reports", actions: [] }, { module: "/customers", actions: [] }, { module: "/payment-verification", actions: [] }];
  const hidden = (answer, what) => {
    const text = JSON.stringify(answer.body);
    assert.ok(!/7654|7655|7656|4321|"(stock|minStock|available|currentStock|stockBefore|stockAfter|lastStockUpdatedAt)"/.test(text), `${what}: ${text.slice(0, 300)}`);
    return answer;
  };
  for (const who of ["manager", "inventory_manager", "cashier_supervisor", "staff"]) {
    assert.equal((await give(who, everything)).status, 200);
    const call = async (method, path, body) => hidden(await app.api(method, path, body, people[who]), `${who} ${method} ${path}`);
    const list = await call("GET", "/products?availability=sellable");
    assert.equal(list.body.find((row) => row.name === "Ceinture").availability, "in", "available or not: that much is told");
    await call("GET", "/products?includeInactive=true");
    await call("GET", `/products/${product._id}`);
    await call("GET", "/stock-transfers/products");
    assert.equal((await call("POST", `/products/${product._id}/stock-movements`, { type: "restock", quantity: 1 })).status, 201);
    await Product.updateOne({ _id: product._id }, { $set: { stock: 7654 } });
    const items = (quantity) => [{ productId: String(product._id), quantity, price: 12, enteredPrice: 12, enteredCurrency: "USD" }];
    const sale = await call("POST", "/sales", { customer: { name: "Client" }, isWalkIn: true, exchangeRate: 2800, paymentMethod: "cash", items: items(9999) });
    assert.deepEqual([sale.status, sale.body.code], [400, "INSUFFICIENT_STOCK"]);
    for (const path of [`/products/${product._id}/stock-card`, "/dashboard/summary", "/dashboard/stock-alerts?kind=low"]) assert.equal((await call("GET", path)).status, 403, path);
  }
  const seen = await app.api("GET", `/products/${product._id}`, undefined, people.admin);
  assert.deepEqual([seen.body.stock, seen.body.minStock], [7654, 4321]);
  assert.match((await app.api("POST", "/sales", { customer: { name: "Client" }, isWalkIn: true, exchangeRate: 2800, paymentMethod: "cash", items: [{ productId: String(product._id), quantity: 9999, price: 12 }] }, people.admin)).body.error, /Available: 7654/);
});

test("a module or an action withdrawn since it was saved opens nothing", async () => {
  await User.updateOne({ _id: people.staff }, { $set: { access: [{ module: "/dashboard", actions: [] }, { module: "/products", actions: ["card", "restock"] }] } });
  assert.deepEqual(await sessionAccess("staff"), { "/products": ["restock"] });
  assert.equal(await status("GET", "/dashboard/summary", "staff"), 403);
});

test("whoever counts the cash never receives the day's net, whatever the role", async () => {
  const net = async (who) => JSON.stringify((await app.api("GET", "/sales", undefined, people[who])).body).includes('"net":');
  assert.equal(await net("manager"), true);
  await give("manager", [{ module: "/sales", actions: [] }, { module: "/reports/cash-closing", actions: [] }]);
  assert.equal(await net("manager"), false);
  assert.equal(await status("GET", "/cash-closings/today", "manager"), 200);
  assert.equal(await status("GET", "/cash-closings/counted?from=2026-12-01&to=2026-12-02", "manager"), 403);
});
