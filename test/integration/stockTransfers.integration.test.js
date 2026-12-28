// Stock sent to another shop, on real routes and a real database: who may ask,
// who decides, and that the stock moves once, entirely, or not at all.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const AuditLog = require("../../models/AuditLog");
const LiveCounter = require("../../models/LiveCounter");
const NotificationOutbox = require("../../models/NotificationOutbox");
const Product = require("../../models/Product");
const Shop = require("../../models/Shop");
const StockMovement = require("../../models/StockMovement");
const StockTransfer = require("../../models/StockTransfer");
const User = require("../../models/User");
const { flushAuditWrites } = require("../../middleware/auditTrail");
const { canAccessPage } = require("../../utils/accessPolicy");
const { routeFor } = require("../../utils/notifications/registry");
const { startIntegrationApp } = require("../helpers/integrationApp");

let app;
let shop;
const people = {};

test.before(async () => {
  app = await startIntegrationApp("transfers-it");
  for (const [name, role] of [["patron", "admin"], ["associe", "admin"], ["stock", "inventory_manager"], ["stock2", "inventory_manager"], ["gerant", "manager"], ["caisse", "cashier_supervisor"], ["vendeur", "staff"]]) {
    people[name] = String((await User.create({ username: name, email: `${name}@it.test`, password: "x", role }))._id);
  }
});
test.after(async () => { await app?.stop(); });
test.beforeEach(async () => {
  for (const Model of [Product, StockMovement, StockTransfer, Shop, NotificationOutbox, AuditLog]) await Model.collection.deleteMany({});
  shop = ok(await call("POST", "/shops", { name: "Mitwaba" }, "patron"), 201).data;
});

const call = (method, path, body, who, headers) => app.api(method, `/stock-transfers${path}`, body, people[who], headers);
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); return answer.body; };
const refused = (answer, status, code) => { assert.equal(answer.status, status, JSON.stringify(answer.body)); if (code) assert.equal(answer.body.code, code); return answer.body; };
const product = async (name, stock, extra = {}) => ok(await app.api("POST", "/products", { name, category: "Sacs", price: 10, stock, unit: "pcs", ...extra }, people.patron), 201);
const ask = (items, who = "stock", extra = {}, headers) => call("POST", "", { shopId: shop._id, items: items.map(([one, quantity]) => ({ productId: one._id, quantity })), ...extra }, who, headers);
const decide = (id, decision, who = "patron", note) => call("POST", `/${id}/decision`, { decision, note }, who);
const stockOf = async (one) => (await Product.findById(one._id)).stock;
const offered = async (who = "stock") => ok(await call("GET", "/products", undefined, who)).data.map((row) => row.name).sort();
const print = (id, who = "stock") => call("POST", `/${id}/receipt`, {}, who);
const scan = (token, who = "stock2", headers) => call("POST", "/exit/scan", { token }, who, headers);
const approved = async (items) => { const { data } = ok(await ask(items), 201); ok(await decide(data._id, "approved")); return data; };

test("asking moves nothing; the approval takes each quantity once and writes it in the stock ledger", async () => {
  const [bag, belt] = [await product("Sac", 20), await product("Ceinture", 5)];
  const { data: request } = ok(await ask([[bag, 8], [belt, 5]], "stock", { note: "Pour samedi" }), 201);
  assert.match(request.number, /^TR-\d{8}-[0-9A-F]{6}$/);
  assert.deepEqual([request.status, request.shopName, request.requestedByName, request.note], ["pending", "Mitwaba", "stock", "Pour samedi"]);
  assert.deepEqual([await stockOf(bag), await stockOf(belt)], [20, 5]);

  const queue = ok(await call("GET", "?status=pending", undefined, "patron"));
  assert.equal(queue.pendingCount, 1);
  assert.deepEqual(queue.data[0].items.map((item) => [item.name, item.quantity, item.currentStock]), [["Sac", 8, 20], ["Ceinture", 5, 5]]);

  const { data: approved } = ok(await decide(request._id, "approved", "patron", "Bien reçu"));
  assert.deepEqual([approved.status, approved.reviewedByName, approved.reviewNote], ["approved", "patron", "Bien reçu"]);
  assert.deepEqual(approved.items.map((item) => [item.stockBefore, item.stockAfter]), [[20, 12], [5, 0]]);
  assert.deepEqual([await stockOf(bag), await stockOf(belt)], [12, 0]);

  const moves = await StockMovement.find({ type: "transfer_out" }).sort({ quantity: 1 }).lean();
  assert.deepEqual(moves.map((move) => [move.quantity, move.stockBefore, move.stockAfter, move.userName]), [[-8, 20, 12, "patron"], [-5, 5, 0, "patron"]]);
  assert.match(moves[0].reason, /vers Mitwaba, demandé par stock$/);
  refused(await decide(request._id, "approved"), 409, "ALREADY_DECIDED");
  refused(await decide(request._id, "rejected"), 409, "ALREADY_DECIDED");
  assert.equal(await stockOf(bag), 12);
  const stored = await StockTransfer.findById(request._id).lean();
  assert.deepEqual(stored.items.map((item) => item.stockAfter), [12, 0]);
});

test("while a request waits, its author can do nothing more; the decision frees them", async () => {
  const [bag, belt] = [await product("Sac", 10), await product("Ceinture", 10)];
  const first = ok(await ask([[bag, 4]]), 201).data;
  refused(await ask([[belt, 1]]), 409, "REQUEST_PENDING");
  refused(await ask([[bag, 1]]), 409, "REQUEST_PENDING");
  assert.equal((await call("POST", `/${first._id}/cancel`, {}, "stock")).status, 404, "no withdrawal either");
  refused(await print(first._id), 409, "NOT_APPROVED");
  refused(await print(first._id, "patron"), 409, "NOT_APPROVED");
  ok(await ask([[belt, 1]], "stock2"), 201); // a colleague is not concerned
  assert.equal(ok(await decide(first._id, "rejected", "patron", "Pas maintenant")).data.reviewNote, "Pas maintenant");
  refused(await print(first._id), 409, "NOT_APPROVED");
  const second = ok(await ask([[bag, 4]]), 201).data;
  ok(await decide(second._id, "approved"));
  ok(await ask([[bag, 1]]), 201);
  assert.equal(await stockOf(bag), 6);

  await StockTransfer.collection.deleteMany({});
  await StockTransfer.init();
  const burst = await Promise.all(Array.from({ length: 6 }, (_, index) => ask([[index % 2 ? bag : belt, 1]], "stock", {}, { "X-Idempotency-Key": crypto.randomUUID() })));
  assert.deepEqual(burst.map((answer) => answer.status).sort(), [201, 409, 409, 409, 409, 409], "even at the same instant");
  assert.equal(await StockTransfer.countDocuments(), 1);
});

test("only available articles, within the stock and what is already asked for; no figure is told", async () => {
  const [bag, empty, off] = [await product("Sac", 10), await product("Vide", 0), await product("Retiré", 9, { status: "inactive" })];
  const cloth = await product("Tissu", 2.5, { unit: "kg" });
  assert.deepEqual(await offered(), ["Sac", "Tissu"]);
  const refusal = refused(await ask([[bag, 11]]), 409, "INSUFFICIENT_STOCK");
  assert.ok(!/10/.test(JSON.stringify({ ...refusal, productId: "" })), JSON.stringify(refusal));
  refused(await ask([[empty, 1]]), 409, "INSUFFICIENT_STOCK");
  refused(await ask([[off, 1]]), 409, "PRODUCT_UNAVAILABLE");
  refused(await ask([[bag, 1.5]]), 400, "INVALID_QUANTITY");
  for (const quantity of [0, -1, "abc", null, true, 1e9, 0.00001]) refused(await ask([[bag, quantity]]), 400, "INVALID_QUANTITY");
  refused(await ask([[bag, 1], [bag, 1]]), 400, "DUPLICATE_ITEM");
  refused(await ask([]), 400, "NO_ITEMS");
  refused(await call("POST", "", { shopId: "x", items: [{ productId: bag._id, quantity: 1 }] }, "stock"), 400, "NO_SHOP");
  ok(await ask([[cloth, 2.5], [bag, 7]]), 201);
  assert.deepEqual(await offered(), ["Sac"], "all the cloth is already asked for");
  refused(await ask([[bag, 4]], "stock2"), 409, "INSUFFICIENT_STOCK");
  ok(await ask([[bag, 3]], "stock2"), 201);

  const figures = /"(stock|available|pending|currentStock|stockBefore|stockAfter|pendingOf)":/;
  const mine = ok(await call("GET", "", undefined, "stock"));
  assert.ok(!figures.test(JSON.stringify(mine)), JSON.stringify(mine));
  ok(await decide(mine.data[0]._id, "approved"));
  const after = await print(mine.data[0]._id);
  for (const body of [ok(await call("GET", "", undefined, "stock")), ok(after), ok(await call("GET", "/products", undefined, "stock"))]) assert.ok(!figures.test(JSON.stringify(body)), JSON.stringify(body));
  assert.equal(ok(await call("GET", "", undefined, "patron")).data.find((row) => row.status === "pending").items[0].currentStock, 3, "the administrator sees it");
});

test("the slip is printed after the approval and lets the goods out once, on paper only", async () => {
  const bag = await product("Sac", 10);
  const request = await approved([[bag, 4]]);
  assert.equal(await stockOf(bag), 6);
  const listed = ok(await call("GET", "?status=to_control", undefined, "patron"));
  assert.deepEqual([listed.toControlCount, listed.data[0].exit.status], [1, "to_print"]);
  assert.ok(!/code/i.test(JSON.stringify(listed.data[0].exit)), "the code is never listed");
  refused(await print(request._id, "stock2"), 404); // somebody else's
  for (const who of ["gerant", "caisse", "vendeur"]) refused(await print(request._id, who), 403);

  const first = ok(await print(request._id));
  assert.match(first.code, /^TRF:[0-9A-HJKMNP-TV-Z]{16}$/);
  assert.deepEqual([first.data.exit.status, first.data.exit.prints, first.data.exit.printedByName], ["printed", 1, "stock"]);
  const again = ok(await print(request._id, "patron"));
  assert.deepEqual([again.code, again.data.exit.prints], [first.code, 2], "a torn slip: same code, numbered copy");

  for (const who of ["gerant", "caisse", "vendeur"]) refused(await scan(first.code, who), 403);
  for (const wrong of ["", "TRF:", `EDM1:${"A".repeat(43)}`, "DEP:0123456789ABCDEF", { $ne: "" }, [first.code]]) assert.equal((await scan(wrong)).status, 400, JSON.stringify(wrong));
  refused(await scan("TRF:0000000000000000"), 404, "NOT_FOUND");

  const key = { "X-Idempotency-Key": crypto.randomUUID() };
  const answers = await Promise.all([scan(first.code.toLowerCase(), "stock2", key), scan(first.code, "patron"), scan(first.code, "stock")]);
  assert.deepEqual(answers.map((answer) => answer.body.code).sort(), ["ALREADY_VERIFIED", "ALREADY_VERIFIED", "APPROVED"]);
  const winner = answers.find((answer) => answer.body.code === "APPROVED").body;
  assert.deepEqual([winner.receiptNumber, winner.shopName, winner.items, winner.approvedBy], [request.number, "Mitwaba", [{ name: "Sac", quantity: 4, unit: "pcs" }], "patron"]);
  assert.equal(refused(await scan(first.code, "stock2"), 409).code, "ALREADY_VERIFIED");
  refused(await print(request._id), 409, "ALREADY_OUT");
  assert.equal(ok(await call("GET", "?status=to_control", undefined, "patron")).toControlCount, 0);
  assert.equal(await stockOf(bag), 6, "leaving changes no stock: the approval did");

  const other = await approved([[bag, 1]]);
  const { code } = ok(await print(other._id));
  assert.equal(ok(await scan(code, "stock2", key)).code, "APPROVED");
  assert.equal(ok(await scan(code, "stock2", key)).code, "APPROVED", "the same scan, its answer lost, sent again");
  assert.equal(refused(await scan(code, "patron", key), 409).code, "ALREADY_VERIFIED", "the key of somebody else");
});

test("everything done with a transfer is in the journal, under the name of who did it", async () => {
  const bag = await product("Sac", 10);
  const request = await approved([[bag, 2]]);
  const { code } = ok(await print(request._id));
  ok(await scan(code, "stock"));
  refused(await scan(code, "stock2"), 409, "ALREADY_VERIFIED");
  refused(await scan(code, "caisse"), 403);
  await app.settle();
  await flushAuditWrites();
  const rows = await AuditLog.find({ action: /^transfer\./ }).sort({ at: 1, _id: 1 }).lean();
  assert.deepEqual(rows.map((row) => `${row.userName} ${row.action} ${row.outcome}`).sort(), [
    "caisse transfer.exit_confirm denied", "patron transfer.decision success", "stock transfer.exit_confirm success",
    "stock transfer.receipt_print success", "stock transfer.request success", "stock2 transfer.exit_confirm failed",
  ]);
  const exits = rows.filter((row) => row.action === "transfer.exit_confirm" && row.outcome !== "denied");
  assert.deepEqual(exits.map((row) => [row.userName, row.resourceId, row.details.summary.allowed, row.details.summary.controlledByRequester]).sort(), [["stock", request._id, true, true], ["stock2", request._id, false, undefined]]);
  assert.ok(!JSON.stringify(rows).includes(code), "the code is not written in the journal");
});

test("stock sold in the meantime: nothing leaves at all, every missing article is named, the request waits", async () => {
  const [bag, belt, hat] = [await product("Sac", 10), await product("Ceinture", 10), await product("Chapeau", 10)];
  const { data: request } = ok(await ask([[hat, 5], [bag, 6], [belt, 6]]), 201);
  for (const one of [bag, belt]) ok(await app.api("POST", `/products/${one._id}/stock-movements`, { type: "adjustment", quantity: -5, reason: "vendu" }, people.patron), 201);
  const answer = refused(await decide(request._id, "approved"), 409, "INSUFFICIENT_STOCK");
  assert.deepEqual(answer.problems, [{ name: "Sac", quantity: 6, available: 5 }, { name: "Ceinture", quantity: 6, available: 5 }]);
  assert.match(answer.error, /Sac \(demandé 6, disponible 5\), Ceinture/);
  assert.deepEqual([await stockOf(hat), await stockOf(bag), await stockOf(belt)], [10, 5, 5]);
  assert.equal((await StockTransfer.findById(request._id)).status, "pending");
  ok(await app.api("POST", `/products/${bag._id}/stock-movements`, { type: "restock", quantity: 5 }, people.patron), 201);
  ok(await app.api("POST", `/products/${belt._id}/stock-movements`, { type: "restock", quantity: 5 }, people.patron), 201);
  ok(await decide(request._id, "approved"));
  assert.deepEqual([await stockOf(hat), await stockOf(bag), await stockOf(belt)], [5, 4, 4]);
});

test("two administrators, or a decision and a sale, at the same instant: the stock is never taken twice nor below zero", async () => {
  const bag = await product("Sac", 10);
  const { data: request } = ok(await ask([[bag, 6]]), 201);
  const answers = await Promise.all([decide(request._id, "approved"), decide(request._id, "approved", "associe"), decide(request._id, "rejected", "associe")]);
  assert.equal(answers.filter((answer) => answer.status === 200).length, 1);
  const { status } = await StockTransfer.findById(request._id);
  assert.equal(await stockOf(bag), status === "approved" ? 4 : 10);

  const belt = await product("Ceinture", 10);
  const { data: other } = ok(await ask([[belt, 6]]), 201);
  const sale = { isWalkIn: true, customer: { name: "Client" }, paymentMethod: "cash", items: [{ productId: belt._id, quantity: 6, price: 10 }] };
  const [decision, sold] = await Promise.all([decide(other._id, "approved"), app.api("POST", "/sales", sale, people.caisse)]);
  assert.equal([decision.status === 200, sold.status === 201].filter(Boolean).length, 1, `${decision.status} ${sold.status}`);
  assert.equal(await stockOf(belt), 4);
});

test("each role does its own part, whatever the screen shows", async () => {
  const bag = await product("Sac", 10);
  for (const who of ["gerant", "caisse", "vendeur"]) {
    refused(await ask([[bag, 1]], who), 403);
    refused(await call("GET", "", undefined, who), 403);
    refused(await call("GET", "/shops", undefined, who), 403);
  }
  refused(await ask([[bag, 1]], "patron"), 403);
  const { data: request } = ok(await ask([[bag, 1]]), 201);
  for (const who of ["stock", "gerant", "caisse", "vendeur"]) refused(await decide(request._id, "approved", who), 403);
  refused(await call("POST", "/shops", { name: "Pirate" }, "stock"), 403);
  assert.equal(ok(await call("GET", "", undefined, "stock")).data.length, 1);
  assert.equal(ok(await call("GET", "", undefined, "stock2")).data.length, 0, "a stock manager sees their own requests");
  assert.equal(await stockOf(bag), 10);
});

test("administrators define the shops; a closed shop receives nothing new and keeps its history", async () => {
  const bag = await product("Sac", 10);
  refused(await call("POST", "/shops", { name: "  MITWABÀ " }, "patron"), 409, "SHOP_EXISTS");
  for (const name of ["", "x", "y".repeat(81), 5, null]) refused(await call("POST", "/shops", { name }, "patron"), 400);
  const { data: request } = ok(await ask([[bag, 2]]), 201);
  ok(await call("PUT", `/shops/${shop._id}`, { name: "Mitwaba centre" }, "patron"));
  ok(await call("PUT", `/shops/${shop._id}`, { isActive: false }, "patron"));
  assert.deepEqual(ok(await call("GET", "/shops", undefined, "stock")).data, []);
  assert.equal(ok(await call("GET", "/shops", undefined, "patron")).data[0].isActive, false);
  refused(await ask([[bag, 1]], "stock2"), 409, "SHOP_UNAVAILABLE");
  assert.equal(ok(await decide(request._id, "approved")).data.shopName, "Mitwaba", "already asked: the administrator still decides");
  refused(await call("PUT", `/shops/${"a".repeat(24)}`, { isActive: true }, "patron"), 404);
  refused(await call("PUT", `/shops/${shop._id}`, { isActive: "oui" }, "patron"), 400);
});

test("a request sent twice is one request, one alert; the decision is journaled and seen by open pages", async () => {
  const bag = await product("Sac", 10);
  await LiveCounter.deleteMany({});
  await NotificationOutbox.collection.deleteMany({});
  const headers = { "X-Idempotency-Key": crypto.randomUUID() };
  const [one, two] = await Promise.all([ask([[bag, 6]], "stock", {}, headers), ask([[bag, 6]], "stock", {}, headers)]);
  assert.deepEqual([one.status, two.status].sort(), [200, 201]);
  assert.equal(one.body.data._id, two.body.data._id);
  assert.equal(one.body.data.requestKey, undefined);
  assert.equal(await StockTransfer.countDocuments(), 1);
  const jobs = await NotificationOutbox.find({ type: "stock.transfer_requested" }).lean();
  assert.deepEqual(jobs.map((job) => job.params), [{ requestedBy: "stock", shopName: "Mitwaba", count: 1 }]);
  assert.equal(routeFor("stock.transfer_requested", one.body.data._id), `/new-sale?transfer=${one.body.data._id}`);
  ok(await decide(one.body.data._id, "approved"));
  await app.settle();
  await flushAuditWrites();
  const entry = await AuditLog.findOne({ action: "transfer.decision", outcome: "success" }).lean();
  assert.deepEqual([entry.details.summary.shop, entry.details.summary.decision, entry.details.summary.items], ["Mitwaba", "approved", "Sac × 6"]);
  assert.ok((await app.api("GET", "/live", undefined, people.stock)).body.transfers >= 2);
});

test("the dashboard and the stock card count the transfer apart, and opening to closing stays exact", async () => {
  const bag = await product("Sac", 10);
  ok(await decide(ok(await ask([[bag, 4]]), 201).data._id, "approved"));
  const { body: card } = await app.api("GET", `/products/${bag._id}/stock-card`, undefined, people.patron);
  assert.deepEqual([card.summary.flows.transfersOut, card.summary.flows.adjustmentsOut, card.summary.flows.piecesOut, card.summary.closing], [4, 0, 0, 6]);
  assert.equal(card.integrity.consistent, true);
  const { body: board } = await app.api("GET", "/dashboard/summary", undefined, people.patron);
  const { opening, closing, flows } = board.stock;
  assert.equal(flows.transfersOut, 4);
  assert.equal(opening + flows.baseline + flows.entries + flows.returns - flows.piecesOut + flows.adjustmentsIn - flows.adjustmentsOut - flows.transfersOut, closing);
});

test("a new role applies at once: old session closed, pages of the former role gone", async () => {
  const user = await User.create({ username: "mutation", email: "mutation@it.test", password: "x", role: "staff", permissions: ["/entry"], actionPermissions: ["edit_receipts"] });
  const token = require("../../utils/generateToken")(user);
  const setRole = (role, who = "patron", id = String(user._id)) => app.api("PUT", `/users/${id}/role`, { role }, people[who]);
  const answer = ok(await setRole("inventory_manager"));
  assert.deepEqual([answer.role, answer.access], ["inventory_manager", null]);
  assert.equal((await app.api("GET", "/stock-transfers", undefined, { token })).status, 401, "the session of the former role is over");
  const fresh = await User.findById(user._id);
  assert.equal(canAccessPage(fresh, "/"), true);
  assert.equal(canAccessPage(fresh, "/products"), true);
  assert.equal((await app.api("GET", "/stock-transfers/products", undefined, String(user._id))).status, 200);

  await User.updateOne({ _id: user._id }, { $set: { permissions: ["/sales"] } });
  ok(await setRole("inventory_manager"));
  const same = await User.findById(user._id);
  assert.deepEqual([[...same.permissions], same.tokenVersion], [["/sales"], fresh.tokenVersion], "the same role again changes nothing");
  for (const who of ["gerant", "stock", "caisse", "vendeur"]) refused(await setRole("admin", who), 403);
  for (const role of ["root", "", null, undefined]) refused(await setRole(role), 400);
  refused(await setRole("staff", "patron", people.patron), 400);
  refused(await setRole("staff", "patron", "a".repeat(24)), 404);
});
