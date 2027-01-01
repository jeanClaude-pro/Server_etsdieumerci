// Every modification made by a non-administrator waits for an administrator.
// Real routers; the database is the in-memory stand-in used by the
// notification suites, so the approval queries run unchanged.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { once } = require("node:events");

process.env.JWT_SECRET = process.env.JWT_SECRET || "admin-approval-test-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY = process.env.RECEIPT_TOKEN_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString("base64");

const ChangeRequest = require("../models/ChangeRequest");
const ExchangeRate = require("../models/ExchangeRate");
const Expense = require("../models/Expense");
const RevokedToken = require("../models/RevokedToken");
const SessionActivity = require("../models/SessionActivity");
const User = require("../models/User");
const { installFakeNotificationDb } = require("./helpers/fakeNotificationDb");
const { tokenFor } = require("./helpers/auth");

const oid = () => new mongoose.Types.ObjectId();
const wait = () => new Promise((resolve) => setTimeout(resolve, 20));

async function startApi(t) {
  const people = {
    admin: { _id: oid(), username: "admin", email: "admin@x.test", role: "admin" },
    manager: { _id: oid(), username: "gerant", email: "gerant@x.test", role: "manager" },
    cashier: { _id: oid(), username: "caisse", email: "caisse@x.test", role: "cashier_supervisor" },
  };
  const db = installFakeNotificationDb(t, {
    users: Object.values(people),
    extra: [
      [ChangeRequest, "requests", [["openKey"]]],
      [ExchangeRate, "rates"],
      [Expense, "expenses"],
    ],
  });
  t.mock.method(RevokedToken, "exists", async () => null);
  t.mock.method(SessionActivity, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  // Document-style writes used by the handlers.
  t.mock.method(ExchangeRate.prototype, "save", async function save() {
    const doc = this.toObject();
    db.rates.docs.push(doc);
    return this;
  });
  t.mock.method(Expense, "findByIdAndDelete", async (id) => {
    const index = db.expenses.docs.findIndex((doc) => String(doc._id) === String(id));
    return index < 0 ? null : db.expenses.docs.splice(index, 1)[0];
  });
  t.mock.method(User.prototype, "save", async function save() { return this; });

  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => { res.on("finish", () => { app.locals.lastAudit = res.locals.audit || null; }); next(); });
  app.use("/api/exchange-rates", require("../routes/exchangeRates"));
  app.use("/api/expenses", require("../routes/expenses"));
  app.use("/api/users", require("../routes/users"));
  app.use("/api/sales", require("../routes/sales"));
  app.use("/api/approvals", require("../routes/approvals"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const call = async (method, route, who, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${route}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(String(people[who]._id))}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  return { app, db, people, call };
}

function addExpense(db, recordedBy, extra = {}) {
  const doc = {
    _id: oid(), expenseId: "EXP-701", reason: "Transport", recipientName: "Kasongo", recipientPhone: "0812345678",
    amount: 20, amountUSD: 20, enteredAmount: 20, enteredCurrency: "USD", paymentMethod: "cash",
    status: "pending", recordedBy: String(recordedBy), createdAt: new Date(), ...extra,
  };
  db.expenses.docs.push(doc);
  return doc;
}

test("a manager's new exchange rate waits for an administrator; nothing changes before", async (t) => {
  const { db, people, call } = await startApi(t);
  db.rates.docs.push({ _id: oid(), rate: 2800, isActive: true, effectiveFrom: new Date(), notes: "" });

  const answer = await call("POST", "/exchange-rates", "manager", { rate: 2850, notes: "Hausse du marché" });
  assert.equal(answer.status, 202);
  assert.equal(answer.body.pendingApproval, true);
  assert.equal(db.rates.docs.length, 1, "the rate in force is unchanged");
  assert.equal(db.rates.docs[0].isActive, true);

  const [request] = db.requests.docs;
  assert.equal(request.action, "rate.create");
  assert.equal(request.status, "pending");
  assert.equal(String(request.requestedBy), String(people.manager._id));
  assert.deepEqual({ before: request.before.rate, after: request.after.rate }, { before: 2800, after: 2850 });

  await wait();
  const job = db.outbox.docs.find((doc) => doc.type === "approval.requested");
  assert.ok(job, "administrators are told a change awaits them");
  assert.deepEqual(job.params, { action: "rate.create", requestedBy: "gerant", reference: "2850" });

  const again = await call("POST", "/exchange-rates", "manager", { rate: 2900 });
  assert.equal(again.status, 409, "one open request per record");
});

test("approval applies the request through the original rules, as the requester", async (t) => {
  const { db, people, call } = await startApi(t);
  db.rates.docs.push({ _id: oid(), rate: 2800, isActive: true, effectiveFrom: new Date(), notes: "" });
  const { body } = await call("POST", "/exchange-rates", "manager", { rate: 2850 });

  const denied = await call("POST", `/approvals/${body.requestId}/decision`, "manager", { decision: "approved" });
  assert.equal(denied.status, 403, "a manager cannot approve, not even their own request");

  const approved = await call("POST", `/approvals/${body.requestId}/decision`, "admin", { decision: "approved", note: "OK" });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const active = db.rates.docs.filter((rate) => rate.isActive);
  assert.equal(active.length, 1);
  assert.equal(active[0].rate, 2850);
  assert.equal(String(active[0].createdBy), String(people.manager._id), "recorded as the manager's change");

  const request = db.requests.docs[0];
  assert.equal(request.status, "approved");
  assert.equal(request.reviewedByName, "admin");
  assert.equal(request.reviewNote, "OK");
  assert.equal(request.openKey, undefined, "the record is free for a new request");

  const twice = await call("POST", `/approvals/${body.requestId}/decision`, "admin", { decision: "approved" });
  assert.equal(twice.status, 409, "a request is applied once");
  assert.equal((await call("POST", "/exchange-rates", "manager", { rate: 2900 })).status, 202);
});

test("rejection changes nothing and the requester sees the outcome", async (t) => {
  const { db, people, call } = await startApi(t);
  const expense = addExpense(db, people.cashier._id);
  const { body } = await call("DELETE", `/expenses/${expense._id}`, "cashier", {});
  assert.equal(db.expenses.docs.length, 1, "not deleted yet");

  const rejected = await call("POST", `/approvals/${body.requestId}/decision`, "admin", { decision: "rejected", note: "Sortie justifiée" });
  assert.equal(rejected.status, 200);
  assert.equal(db.expenses.docs.length, 1, "still there");

  const mine = await call("GET", "/approvals/mine", "cashier");
  assert.equal(mine.status, 200);
  assert.equal(mine.body.data.length, 1);
  assert.equal(mine.body.data[0].status, "rejected");
  assert.equal(mine.body.data[0].reviewNote, "Sortie justifiée");
  assert.equal((await call("GET", "/approvals/mine", "manager")).body.data.length, 0, "only one's own requests");
  assert.equal((await call("GET", "/approvals/pending", "cashier")).status, 403);
});

test("an administrator acts directly; a deletion approved later is applied then", async (t) => {
  const { db, people, call } = await startApi(t);
  const own = addExpense(db, people.cashier._id);
  const { status, body } = await call("DELETE", `/expenses/${own._id}`, "cashier", {});
  assert.equal(status, 202);
  assert.equal((await call("POST", `/approvals/${body.requestId}/decision`, "admin", { decision: "approved" })).status, 200);
  assert.equal(db.expenses.docs.length, 0, "deleted once approved");

  const direct = addExpense(db, people.cashier._id, { expenseId: "EXP-702" });
  const answer = await call("DELETE", `/expenses/${direct._id}`, "admin", {});
  assert.equal(answer.status, 200, "no approval for an administrator");
  assert.equal(db.expenses.docs.length, 0);
  assert.equal(db.requests.docs.length, 1);
});

test("requests that could never be applied are refused at once", async (t) => {
  const { db, people, call } = await startApi(t);
  const someoneElses = addExpense(db, people.manager._id);
  assert.equal((await call("DELETE", `/expenses/${someoneElses._id}`, "cashier", {})).status, 403);
  assert.equal((await call("PATCH", `/expenses/${someoneElses._id}/validate`, "cashier", {})).status, 403, "only administrators");
  assert.equal((await call("PATCH", `/expenses/${someoneElses._id}/validate`, "manager", {})).status, 403, "not even as a request");
  assert.equal((await call("PATCH", `/expenses/${someoneElses._id}/reject`, "manager", { reason: "non" })).status, 403, "only administrators");
  assert.equal((await call("POST", "/exchange-rates", "cashier", { rate: 3000 })).status, 403);
  assert.equal((await call("POST", "/exchange-rates", "manager", { rate: -1 })).status, 400);
  assert.equal(db.requests.docs.length, 0);
});

test("when the record changed meanwhile, approval applies nothing and keeps the request with the reason", async (t) => {
  const { db, people, call } = await startApi(t);
  const expense = addExpense(db, people.cashier._id);
  const { body } = await call("DELETE", `/expenses/${expense._id}`, "cashier", {});
  db.expenses.docs[0].status = "validated"; // validated by an administrator in the meantime

  const answer = await call("POST", `/approvals/${body.requestId}/decision`, "admin", { decision: "approved" });
  assert.equal(answer.status, 409);
  assert.match(answer.body.error, /n'a pas pu être appliquée/);
  assert.equal(db.expenses.docs.length, 1, "nothing deleted");
  const request = db.requests.docs[0];
  assert.equal(request.status, "pending");
  assert.match(request.applyError, /Cannot delete validated expense/);
  assert.equal((await call("POST", `/approvals/${body.requestId}/decision`, "admin", { decision: "rejected" })).status, 200);
});

test("a request from a deactivated account is never applied", async (t) => {
  const { db, people, call } = await startApi(t);
  db.rates.docs.push({ _id: oid(), rate: 2800, isActive: true, effectiveFrom: new Date(), notes: "" });
  const { body } = await call("POST", "/exchange-rates", "manager", { rate: 2850 });
  db.users.docs.find((user) => String(user._id) === String(people.manager._id)).isActive = false;

  const answer = await call("POST", `/approvals/${body.requestId}/decision`, "admin", { decision: "approved" });
  assert.equal(answer.status, 409);
  assert.equal(db.rates.docs.filter((rate) => rate.isActive)[0].rate, 2800);
  assert.equal(db.requests.docs[0].status, "pending");
});

test("a non-administrator may only ask to rename their own account", async (t) => {
  const { db, people, call } = await startApi(t);
  assert.equal((await call("PUT", `/users/${people.admin._id}/username`, "manager", { username: "x" })).status, 403);
  const answer = await call("PUT", `/users/${people.manager._id}/username`, "manager", { username: "Gérant Principal" });
  assert.equal(answer.status, 202);
  assert.equal(db.users.docs.find((user) => String(user._id) === String(people.manager._id)).username, "gerant", "unchanged until approved");
  assert.deepEqual(db.requests.docs[0].after, { username: "Gérant Principal" });
});

test("the pending request is recorded as such in the audit trail", async (t) => {
  const { app, db, people, call } = await startApi(t);
  const expense = addExpense(db, people.cashier._id);
  const { body } = await call("DELETE", `/expenses/${expense._id}`, "cashier", {});
  assert.equal(app.locals.lastAudit.pendingApproval, true);
  assert.equal(app.locals.lastAudit.summary.requestId, body.requestId);

  const { evaluateAuditFlags } = require("../utils/auditRules");
  const at = new Date("2026-12-21T10:00:00Z");
  const flags = (action, hints) => evaluateAuditFlags({ action, method: "DELETE", outcome: "success", at }, { hints }).flags || [];
  assert.ok(!flags("expense.delete", { pendingApproval: true }).includes("DESTRUCTIVE_ACTION"), "a request destroys nothing");
  assert.ok(flags("approval.decision", { appliedAction: "expense.delete" }).includes("DESTRUCTIVE_ACTION"), "the approval that deletes is flagged");
});

test("every modification route reachable by a non-administrator is gated or creates a new record", () => {
  // Routes a non-administrator may call that are not modifications of an
  // existing record: new records and the receipt scans at the till.
  const NOT_MODIFICATIONS = new Set([
    "POST /sales/", "POST /expenses/", "POST /entries/",
    "POST /sales/receipt/approve", "POST /sales/receipt/verify",
    // The expense itself does not change: its receipt is printed, then scanned.
    "POST /expenses/:id/receipt", "POST /expenses/payout/scan",
    // The same for an entry: its papers are printed, then one is scanned.
    "POST /entries/:id/receipt", "POST /entries/reception/scan",
    // Records an administrator may let a user add (utils/accessCatalogue.js);
    // of the stock movements, deliveries only (see moduleAccess.integration).
    "POST /products/", "POST /products/:id/stock-movements", "POST /categories/", "POST /creditors/", "POST /creditors/:id/loans",
  ]);
  // Guarded by requireReceiptRight for administrators, checked against the source below.
  const ADMIN_ROLE_ROUTES = new Set([
    "POST /sales/receipt-control/admin-mark-complete", "POST /sales/edit-approvals/:id/decision",
  ]);
  const salesSource = require("node:fs").readFileSync(require("node:path").join(__dirname, "../routes/sales.js"), "utf8");
  for (const key of ADMIN_ROLE_ROUTES) {
    const path = key.split(" /sales")[1];
    assert.match(salesSource, new RegExp(`"${path.replace(/[/:]/g, (c) => `\\${c}`)}",\\s*authMiddleware,\\s*requireReceiptRight\\(\\(user\\) => user\\.role === "admin"\\)`), key);
  }
  const routers = ["sales", "expenses", "entries", "exchangeRates", "users", "products", "creditors", "customers", "categories", "settings"];
  const adminOnly = /isAdmin|requireAdmin|adminOnly|role !== "admin"|role !== 'admin'|!isAdminUser\(req\.user\)|status\(410\)|Le module Réservation a été supprimé|status\(405\)/;
  const unprotected = [];
  for (const name of routers) {
    const router = require(`../routes/${name}`);
    const routerGuards = router.stack.filter((layer) => !layer.route).map((layer) => layer.name + String(layer.handle)).join("\n");
    for (const layer of router.stack.filter((entry) => entry.route)) {
      const { route } = layer;
      for (const method of Object.keys(route.methods).filter((verb) => verb !== "get" && verb !== "_all")) {
        const key = `${method.toUpperCase()} /${name === "exchangeRates" ? "exchange-rates" : name}${route.path}`;
        const handlers = route.stack.map((entry) => entry.handle);
        const gated = route.stack.some((entry) => entry.name === "gate");
        const handlerHead = handlers.map((fn) => `${fn.name} ${String(fn).slice(0, 700)}`).join("\n");
        const guarded = adminOnly.test(handlerHead) || /adminOnly|requireAdmin|customersPage/.test(routerGuards);
        if (!gated && !guarded && !NOT_MODIFICATIONS.has(key) && !ADMIN_ROLE_ROUTES.has(key)) unprotected.push(key);
      }
    }
  }
  assert.deepEqual(unprotected, [], "a non-administrator could modify data directly through these routes");
});
