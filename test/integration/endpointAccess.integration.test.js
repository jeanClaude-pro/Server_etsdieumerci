// Every address of the server, called without a session, with a false one and
// with each role. The routes are read from the application itself: a new one is
// refused by this test until its access has been decided in ACCESS below.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const jwt = require("jsonwebtoken");
const Sale = require("../../models/Sale");
const ShopSettings = require("../../models/ShopSettings");
const User = require("../../models/User");
const generateToken = require("../../utils/generateToken");
const { issueReportsAccess } = require("../../utils/reportsAccess");
const { ROUTERS, startIntegrationApp } = require("../helpers/integrationApp");

const ROLES = ["admin", "manager", "cashier_supervisor", "inventory_manager", "staff"];
const ADMIN = ["admin"];
const SHOP = ["admin", "manager", "cashier_supervisor", "inventory_manager"];
const CASH = ["admin", "cashier_supervisor"];
const EXIT = ["admin", "inventory_manager"];
const RATE = ["admin", "manager"];
const SIGNED_IN = ROLES;
const PUBLIC = "public";

const ACCESS = {
  "GET /live": SIGNED_IN,
  "POST /auth/register": PUBLIC, // always refused: accounts are created by an administrator
  "POST /auth/login": PUBLIC,
  "GET /auth/session": SIGNED_IN, "POST /auth/activity": SIGNED_IN, "POST /auth/logout": SIGNED_IN, "POST /auth/logout-all": SIGNED_IN, "POST /auth/verify-password": SIGNED_IN,
  "GET /auth/account": ADMIN, "POST /auth/change-password": ADMIN,

  "GET /users/me": SIGNED_IN, "GET /users": ADMIN, "POST /users": ADMIN,
  "PUT /users/:userId/username": SIGNED_IN, "PUT /users/:userId/profile": SIGNED_IN, // their own, through an approval (tested below)
  "PUT /users/:userId/phone": ADMIN, "PUT /users/:userId/details": ADMIN, "PUT /users/:userId/password": ADMIN, "PUT /users/:userId/role": ADMIN,
  "PUT /users/:userId/status": ADMIN, "DELETE /users/:userId": ADMIN, "PUT /users/:userId/access": ADMIN,
  "POST /users/:userId/revoke-sessions": ADMIN,

  "GET /products": SHOP, "GET /products/:id": SHOP, "GET /products/:id/stock-card": ADMIN, "GET /products/movements": ADMIN, "POST /products": ADMIN,
  "POST /products/:id/stock-movements": ADMIN, "PUT /products/:id": ADMIN, "DELETE /products/:id": ADMIN,
  "GET /categories": SIGNED_IN, "POST /categories": ADMIN,
  "GET /customers": ADMIN, "GET /customers/:id": ADMIN, "GET /customers/phone/:phone": SHOP, "POST /customers/:id/recalculate": ADMIN,
  "PUT /customers/:id": ADMIN, "GET /customers/stats/top": ADMIN,

  "GET /sales": SHOP, "GET /sales/scan-stats": SHOP, "GET /sales/stats/daily": SHOP, "POST /sales": SHOP, "GET /sales/expenses/all": SHOP,
  "GET /sales/reservations/all": SHOP, "GET /sales/:id": SHOP, "PUT /sales/:id": SHOP, "PATCH /sales/:id/complete": SHOP, "PATCH /sales/:id/pending": SHOP,
  "PATCH /sales/:id/void": ADMIN, "DELETE /sales/:id": ADMIN, "GET /sales/:id/receipt-token": SHOP,
  "POST /sales/receipt/approve": CASH, "POST /sales/receipt/verify": EXIT, "POST /sales/receipt-control/admin-mark-complete": ADMIN,
  "GET /sales/edit-approvals/pending": ADMIN, "POST /sales/edit-approvals/:id/decision": ADMIN,
  "POST /print/receipt": SHOP, "POST /print/stub": SHOP,

  "GET /entries": SHOP, "POST /entries": SHOP, "GET /entries/:id": SHOP, "GET /entries/:id/history": SHOP, "GET /entries/stats/daily": SHOP,
  "GET /entries/stats/summary": SHOP, "GET /entries/category/:category": SHOP, "GET /entries/source/:source": SHOP, "GET /entries/payment/:method": SHOP,
  "GET /entries/user/me": SHOP, "GET /entries/permissions/me": SHOP,
  "POST /entries/:id/receipt": SHOP, "POST /entries/reception/scan": ["cashier_supervisor"],
  "PUT /entries/:id": ADMIN, "DELETE /entries/:id": ADMIN, "PATCH /entries/:id/restore": ADMIN,

  "GET /expenses": SHOP, "POST /expenses": SHOP, "GET /expenses/:id": SHOP, "PUT /expenses/:id": SHOP, "DELETE /expenses/:id": SHOP,
  "GET /expenses/:id/history": SHOP, "GET /expenses/stats/summary": SHOP, "GET /expenses/recipient/:phone": SHOP, "GET /expenses/status/:status": SHOP,
  "GET /expenses/permissions/me": SHOP, "POST /expenses/:id/receipt": SHOP,
  "POST /expenses/payout/scan": ["cashier_supervisor"], "POST /expenses/:id/receipt/reopen": ADMIN,
  "PATCH /expenses/:id/validate": ADMIN, "PATCH /expenses/:id/reject": ADMIN, "DELETE /expenses/:id/admin": ADMIN,

  "GET /exchange-rates/current": SIGNED_IN, "GET /exchange-rates/history": RATE, "POST /exchange-rates": RATE, "PUT /exchange-rates/:id": RATE,
  "PATCH /exchange-rates/:id/deactivate": RATE,
  "GET /analytics/summary": ADMIN, "GET /analytics/cash-position": ADMIN, "GET /analytics/timeseries": ADMIN,
  "GET /approvals/pending": ADMIN, "GET /approvals/history": ADMIN, "GET /approvals/mine": SIGNED_IN, "POST /approvals/:id/decision": ADMIN,

  "GET /cash-closings/today": CASH, "PUT /cash-closings/draft": CASH, "POST /cash-closings": CASH, "POST /cash-closings/:id/resubmit": CASH,
  "POST /cash-closings/:id/correction": CASH,
  "GET /cash-closings": ADMIN, "GET /cash-closings/supervisors": ADMIN, "GET /cash-closings/counted": ADMIN, "GET /cash-closings/:id": ADMIN,
  "POST /cash-closings/:id/validate": ADMIN, "POST /cash-closings/:id/reject": ADMIN, "POST /cash-closings/:id/reconcile": ADMIN,
  "POST /cash-closings/:id/carry-forward": ADMIN, "POST /cash-closings/:id/withdraw": ADMIN, "POST /cash-closings/:id/adjust-opening": ADMIN,

  "GET /stock-transfers": EXIT, "GET /stock-transfers/shops": EXIT, "POST /stock-transfers/shops": ADMIN, "PUT /stock-transfers/shops/:id": ADMIN,
  "GET /stock-transfers/products": ["inventory_manager"], "POST /stock-transfers": ["inventory_manager"], "POST /stock-transfers/:id/receipt": EXIT, "POST /stock-transfers/exit/scan": EXIT,
  "POST /stock-transfers/:id/decision": ADMIN,

  "GET /creditors/selector": SHOP, "GET /creditors": ADMIN, "POST /creditors": ADMIN, "PUT /creditors/:id": ADMIN, "PATCH /creditors/:id/archive": ADMIN,
  "POST /creditors/:id/loans": ADMIN, "GET /creditors/:id/history": ADMIN, "GET /creditors/overview": ADMIN,
  "GET /dashboard/summary": ADMIN, "GET /dashboard/stock-alerts": ADMIN,

  "GET /notifications": ADMIN, "GET /notifications/unread-count": ADMIN, "PATCH /notifications/read-all": ADMIN, "DELETE /notifications/read": ADMIN,
  "GET /notifications/preferences": ADMIN, "PATCH /notifications/preferences": ADMIN, "GET /notifications/push/public-key": ADMIN,
  "POST /notifications/push/subscribe": ADMIN, "DELETE /notifications/push/subscribe": ADMIN, "GET /notifications/stream": ADMIN,
  "GET /notifications/:id/target": ADMIN, "PATCH /notifications/:id/read": ADMIN, "PATCH /notifications/:id/unread": ADMIN, "DELETE /notifications/:id": ADMIN,

  "POST /receipts/lookup": ADMIN,
  "GET /settings/receipt": SIGNED_IN, "PUT /settings/receipt": ADMIN,
  "GET /audit": ADMIN, "PATCH /audit/:id/review": ADMIN, "ALL /audit": ADMIN, "ALL /audit/:id": ADMIN, // the journal cannot be written or deleted
};

let app;
let endpoints;
const people = {};
let address = 0;

test.before(async () => {
  app = await startIntegrationApp("endpoint-access-it");
  for (const role of ROLES) people[role] = await User.create({ username: role, email: `${role}@it.test`, password: "x", role });
  endpoints = Object.entries(ROUTERS).flatMap(([name, file]) => require(`../../routes/${file}`).stack.filter((layer) => layer.route)
    .flatMap(({ route }) => Object.keys(route.methods).flatMap((method) => [].concat(route.path)
      .map((one) => `${method.replace("_", "").toUpperCase()} /${name}${one === "/" ? "" : one}`))));
});
test.after(async () => { await app?.stop(); });

/** The password confirmed for the reports, when the session is a real one. */
function proofFor(token) {
  try { return { "X-Reports-Access": issueReportsAccess(generateToken.verifyToken(token)) }; } catch { return {}; }
}

/** Only the status is read: one of the answers is a stream without an end. */
async function call(endpoint, token, body = {}, id = "a".repeat(24)) {
  const [verb, route] = endpoint.split(" ");
  const method = verb === "ALL" ? "DELETE" : verb;
  const controller = new AbortController();
  address += 1; // each request from its own address: the limits have their own tests
  const response = await fetch(`${app.base}${route.replace(/:(id|userId)/g, id).replace(/:\w+/g, "x")}`, {
    method, signal: controller.signal, ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.9.${address >> 8}.${address & 255}`, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...proofFor(token) },
  });
  controller.abort();
  return response.status;
}
const sessionOf = async (role) => generateToken(await User.findById(people[role]._id));

test("every endpoint has a decided access, and the server has no other", () => {
  assert.deepEqual([...endpoints].sort(), Object.keys(ACCESS).sort());
  const source = fs.readFileSync(path.join(__dirname, "../../index.js"), "utf8").replace(/require\(['"]\.\/routes\/print['"]\);/, "").replace("printRoutes)", 'require("./routes/print"))');
  const mounted = [...source.matchAll(/app\.use\(['"]\/api\/([\w-]+)['"], require\("\.\/routes\/(\w+)"\)\)/g)].map(([, at, file]) => [at, file]);
  assert.deepEqual(Object.fromEntries(mounted), ROUTERS, "the tested routers are those of index.js");
  assert.equal(source.match(/require\("\.\/routes\//g).length, mounted.length, "no router is mounted another way");
  assert.deepEqual([...source.matchAll(/app\.(get|post|put|patch|delete|all)\("([^"]+)"/g)].map((match) => match[2]), ["/api/health", "/"]);
});

test("without a valid session nothing answers", async () => {
  const claims = { id: String(people.admin._id), jti: "forged-session", v: 0 };
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const disabled = await User.create({ username: "parti", email: "parti@it.test", password: "x", role: "admin", isActive: false });
  const tokens = {
    none: undefined,
    garbage: "not-a-token",
    unsigned: `${part({ alg: "none", typ: "JWT" })}.${part({ ...claims, exp: Math.floor(Date.now() / 1000) + 3600 })}.`,
    "signed with another key": jwt.sign(claims, "another-secret-0123456789-abcdefghijk", { expiresIn: "1h" }),
    "disabled account": generateToken(disabled),
  };
  for (const endpoint of endpoints.filter((one) => ACCESS[one] !== PUBLIC)) {
    for (const [name, token] of Object.entries(tokens)) assert.equal(await call(endpoint, token), 401, `${endpoint} — ${name}`);
  }
  assert.equal(await call("POST /auth/register"), 403);
});

test("each role reaches its own endpoints and is refused by all the others", async () => {
  for (const endpoint of endpoints.filter((one) => ACCESS[one] !== PUBLIC)) {
    for (const role of ROLES) {
      const status = await call(endpoint, await sessionOf(role));
      if (ACCESS[endpoint].includes(role)) assert.ok(![401, 403].includes(status), `${endpoint} should answer ${role}, not ${status}`);
      else assert.equal(status, 403, `${endpoint} must refuse ${role}`);
      assert.ok(status < 500 || status === 503, `${endpoint} fails for ${role}: ${status}`);
    }
  }
});

// What each module, and each action in it, opens for a user it is given to.
// Everything else must stay closed: opening "Articles" gives no sale.
const cash = ["GET /entries", "POST /entries/:id/receipt", "GET /entries/:id", "GET /entries/:id/history", "GET /entries/stats/daily", "GET /entries/stats/summary", "GET /entries/category/:category",
  "GET /entries/source/:source", "GET /entries/payment/:method", "GET /entries/user/me", "GET /entries/permissions/me"];
const spent = ["GET /expenses", "GET /expenses/:id", "GET /expenses/:id/history", "GET /expenses/stats/summary", "GET /expenses/recipient/:phone", "GET /expenses/status/:status",
  "GET /expenses/permissions/me", "GET /creditors/selector"];
const catalogue = ["GET /products", "GET /products/:id"];
const OPENS = {
  "/": [...catalogue, "GET /customers/phone/:phone", "GET /sales/:id", "POST /print/receipt", "POST /print/stub"],
  "/ sell": ["POST /sales", "GET /sales/:id/receipt-token"],
  "/ price": [],
  "/ transfer": ["GET /stock-transfers", "GET /stock-transfers/shops", "GET /stock-transfers/products", "POST /stock-transfers", "POST /stock-transfers/:id/receipt"],
  "/entry": [...cash, "POST /entries"],
  "/entryhistory": cash,
  "/sortie": [...spent, "POST /expenses"],
  "/sortiehistory": spent,
  "/sortiehistory edit": ["PUT /expenses/:id"],
  "/sortiehistory delete": ["DELETE /expenses/:id"],
  "/sortiehistory print": ["POST /expenses/:id/receipt"],
  "/rate": ["GET /exchange-rates/history"],
  "/rate propose": ["POST /exchange-rates", "PUT /exchange-rates/:id", "PATCH /exchange-rates/:id/deactivate"],
  "/sales": [...catalogue, "GET /customers/phone/:phone", "GET /sales", "GET /sales/scan-stats", "GET /sales/stats/daily", "GET /sales/expenses/all", "GET /sales/reservations/all",
    "GET /sales/:id", "PATCH /sales/:id/complete", "PATCH /sales/:id/pending", "POST /print/receipt", "POST /print/stub"], // the last four are withdrawn: always 410
  "/sales edit": ["PUT /sales/:id"],
  "/sales print": ["GET /sales/:id/receipt-token"],
  "/products": catalogue,
  "/products create": ["POST /products", "POST /categories"],
  "/products restock": [], // depends on the movement: next test
  "/customers": ["GET /customers", "GET /customers/:id", "GET /customers/phone/:phone", "GET /customers/stats/top"],
  "/payment-approval": ["GET /sales/:id", "POST /sales/receipt/approve"],
  "/payment-approval expenses": [], // the scans of entries and expenses stay with the cashier supervisor
  "/payment-verification": ["GET /sales/:id", "POST /sales/receipt/verify", "POST /stock-transfers/exit/scan"],
  "/reports": ["GET /analytics/summary", "GET /analytics/cash-position", "GET /analytics/timeseries"],
  "/reports/cash-closing": ["GET /cash-closings/today", "PUT /cash-closings/draft", "POST /cash-closings", "POST /cash-closings/:id/resubmit", "POST /cash-closings/:id/correction"],
  "/remboursements": ["GET /creditors", "GET /creditors/overview", "GET /creditors/:id/history", "GET /creditors/selector"],
  "/remboursements create": ["POST /creditors"],
  "/remboursements loan": ["POST /creditors/:id/loans"],
};
const OWN_ACCOUNT = ["PUT /users/:userId/username", "PUT /users/:userId/profile"];

test("a module given to a user opens exactly its own endpoints, and each action exactly its own", async () => {
  const { MODULES } = require("../../utils/accessCatalogue");
  const grants = Object.entries(MODULES).flatMap(([module, actions]) => [[module, []], ...actions.map((action) => [module, [action]])]);
  assert.deepEqual(grants.map(([module, actions]) => [module, ...actions].join(" ")).sort(), Object.keys(OPENS).sort());
  const admin = await sessionOf("admin");
  const user = String(people.staff._id);
  const token = await sessionOf("staff"); // one session: each choice applies at once
  for (const [module, actions] of grants) {
    assert.equal(await call("PUT /users/:userId/access", admin, { access: [{ module, actions }] }, user), 200);
    const open = new Set([...OPENS[module], ...(actions.length ? OPENS[`${module} ${actions[0]}`] : [])]);
    const got = [];
    for (const endpoint of endpoints.filter((one) => ACCESS[one] !== PUBLIC && ACCESS[one] !== SIGNED_IN && !OWN_ACCOUNT.includes(one))) {
      const status = await call(endpoint, token);
      assert.ok(status === 403 || status < 500 || status === 503, `${endpoint} fails with ${module} ${actions}: ${status}`);
      if (status !== 403) got.push(endpoint);
    }
    assert.deepEqual(got.sort(), [...open].sort(), `${module} ${actions}`);
  }
  assert.equal(await call("PUT /users/:userId/access", admin, { access: null }, user), 200);
});

test("nobody but an administrator asks to change somebody else's account", async () => {
  const other = String(people.manager._id);
  for (const role of ROLES.filter((one) => !["admin", "manager"].includes(one))) {
    const token = await sessionOf(role);
    assert.equal(await call("PUT /users/:userId/username", token, { username: "pris" }, other), 403, role);
    assert.equal(await call("PUT /users/:userId/profile", token, { email: "pris@it.test" }, other), 403, role);
  }
  assert.equal((await User.findById(other)).username, "manager");
});

test("the code of a receipt needs a sales screen or the right to reprint", async () => {
  const sale = await Sale.create({
    saleId: "S1", saleNumber: "SN1", customer: { name: "Client" }, isWalkIn: true, salesPerson: "x", paymentMethod: "cash", total: 5, subtotal: 5,
    items: [{ name: "Sac", quantity: 1, price: 5, total: 5 }], receiptVerification: { tokenCiphertext: require("../../utils/receiptTokenCrypto").encryptReceiptToken(`EDM1:${"A".repeat(43)}`) },
  });
  const read = async () => call("GET /sales/:id/receipt-token", await sessionOf("staff"), {}, String(sale._id));
  assert.equal(await read(), 403);
  await User.updateOne({ _id: people.staff._id }, { $set: { actionPermissions: ["reprint_receipts"] } });
  assert.equal(await read(), 200);
  await User.updateOne({ _id: people.staff._id }, { $set: { actionPermissions: [], permissions: ["/sales"] } });
  assert.equal(await read(), 200);
  await User.updateOne({ _id: people.staff._id }, { $set: { permissions: [] } });
});

test("the receipt settings accept short texts only", async () => {
  const token = await sessionOf("admin");
  await call("PUT /settings/receipt", token, { shopName: "ETS. DIEU MERCI" });
  for (const shopName of [{ a: 1 }, ["x"], 5, null, "x".repeat(301)]) assert.equal(await call("PUT /settings/receipt", token, { shopName }), 400, JSON.stringify(shopName).slice(0, 20));
  assert.equal((await ShopSettings.findOne()).shopName, "ETS. DIEU MERCI");
});

test("the message of a season is published with valid dates and short texts", async () => {
  const token = await sessionOf("admin");
  const put = (festive) => call("PUT /settings/receipt", token, { festive });
  const festive = { enabled: true, start: "2026-11-10", end: "2027-01-05", title: "JOYEUX NOËL", subtitle: "", wishes: "", year: "2027", message: "" };
  assert.equal(await put(festive), 200);
  const refused = [
    null, [], "x", {}, { ...festive, enabled: "yes" }, { ...festive, title: { $ne: 1 } }, { ...festive, title: "x".repeat(41) }, { ...festive, message: "x".repeat(201) },
    { ...festive, end: "2026-11-09" }, { ...festive, end: "2027-02-30" }, { ...festive, start: "" }, { ...festive, end: { $gt: "" } }, { ...festive, title: "  ", year: "" },
  ];
  for (const value of refused) assert.equal(await put(value), 400, JSON.stringify(value));
  const saved = await ShopSettings.findOne().lean();
  assert.deepEqual([saved.festive.end, saved.festive.title, saved.shopName], ["2027-01-05", "JOYEUX NOËL", "ETS. DIEU MERCI"]);
  assert.equal(await put({ ...festive, end: festive.start }), 200, "a single day");
  assert.equal(await call("PUT /settings/receipt", await sessionOf("manager"), { festive }), 403);
});

test("the audit journal only keeps the days it is set to keep", async () => {
  const AuditLog = require("../../models/AuditLog");
  const { deleteOldAudit } = require("../../utils/auditRetention");
  const write = (at) => ({ at: new Date(at), method: "POST", path: "/x", route: "/x", action: "test.retention", category: "test", statusCode: 200, outcome: "success" });
  // Midnight in Lubumbashi is 22:00 UTC the day before.
  await AuditLog.create([write("2020-03-08T10:00:00Z"), write("2020-03-09T21:59:59Z"), write("2020-03-09T22:00:00Z"), write("2020-03-10T10:00:00Z")]);
  const left = async () => (await AuditLog.find({ action: "test.retention" }).sort({ at: 1 }).lean()).map(({ at }) => at.toISOString());
  const sales = await Sale.countDocuments();
  assert.equal(await deleteOldAudit("2020-03-10", 0), 0);
  assert.equal(await deleteOldAudit("2020-03-10", 2), 1);
  assert.equal(await deleteOldAudit("2020-03-10", 1), 1);
  assert.deepEqual(await left(), ["2020-03-09T22:00:00.000Z", "2020-03-10T10:00:00.000Z"]);
  assert.equal(await Sale.countDocuments(), sales);
});

test("the journal of before the retention is emptied once, and only once", async () => {
  const mongoose = require("mongoose");
  const AuditLog = require("../../models/AuditLog");
  const { deleteAuditBeforeRetention } = require("../../utils/auditRetention");
  const start = new Date();
  const write = (offset) => AuditLog.create({ at: new Date(start.getTime() + offset), method: "POST", path: "/x", route: "/x", action: "test.fresh", category: "test", statusCode: 200, outcome: "success" });
  const left = () => AuditLog.countDocuments({ action: "test.fresh" });
  await write(-1000);
  await write(-40 * 86400000);
  await write(1000);
  const sales = await Sale.countDocuments();
  assert.ok(await deleteAuditBeforeRetention(start) >= 2);
  assert.equal(await left(), 1, "what follows the start is kept");
  await write(-500);
  assert.equal(await deleteAuditBeforeRetention(new Date(start.getTime() + 5000)), 0, "a later start deletes nothing more");
  assert.equal(await left(), 2);
  // Interrupted before the end: resumed up to the first start, never further.
  await mongoose.connection.collection("maintenance").updateOne({ _id: "audit_retention_start" }, { $set: { done: false } });
  assert.equal(await deleteAuditBeforeRetention(new Date(start.getTime() + 5000)), 1);
  assert.equal(await left(), 1);
  assert.equal(await Sale.countDocuments(), sales);
});

test("the audit clean-up deletes nothing outside the audit journal", async () => {
  const mongoose = require("mongoose");
  const { deleteAuditBeforeRetention, deleteOldAudit } = require("../../utils/auditRetention");
  const models = fs.readdirSync(path.join(__dirname, "../../models")).filter((file) => file.endsWith(".js")).map((file) => require(`../../models/${file}`));
  const old = new Date("2020-01-01T10:00:00Z");
  // One very old record in every collection, with every kind of date a clean-up could look at.
  for (const { collection } of models) await collection.insertOne({ _id: new mongoose.Types.ObjectId(), at: old, date: old, createdAt: old, updatedAt: old, cleanupProbe: true }, { bypassDocumentValidation: true }).catch(() => collection.updateOne({}, { $set: { at: old, cleanupProbe: true } }));
  const content = async () => Object.fromEntries(await Promise.all(models.filter(({ modelName }) => modelName !== "AuditLog").map(async ({ modelName, collection }) => [modelName, JSON.stringify(await collection.find().sort({ _id: 1 }).toArray())])));
  const before = await content();
  assert.ok(Object.values(before).every((text) => text.includes("cleanupProbe")), "every collection holds an old record");
  await mongoose.connection.collection("maintenance").deleteMany({});
  assert.ok(await deleteAuditBeforeRetention() >= 1);
  await deleteOldAudit();
  assert.equal(await mongoose.connection.collection("auditlogs").countDocuments({ cleanupProbe: true }), 0);
  assert.deepEqual(await content(), before);
});
