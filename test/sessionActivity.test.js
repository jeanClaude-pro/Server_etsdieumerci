const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const bcrypt = require("bcryptjs");
const { once } = require("node:events");

process.env.JWT_SECRET = process.env.JWT_SECRET || "session-activity-test-secret-0123456789abcdef";

const User = require("../models/User");
const Sale = require("../models/Sale");
const SecurityThrottle = require("../models/SecurityThrottle");
const { requireReportsAccess } = require("../utils/reportsAccess");
const { describeRequest, UNJOURNALED_ACTIONS } = require("../utils/auditActions");
const { tokenFor, mockSessionStore } = require("./helpers/auth");

const MINUTE = 60_000;
const PASSWORD = "correct-horse-battery";
const hash = bcrypt.hashSync(PASSWORD, 4);
const ids = { admin: "a".repeat(24), manager: "b".repeat(24), reader: "c".repeat(24) };
const roles = { admin: "admin", manager: "manager", reader: "manager" };

async function start(t) {
  mockSessionStore(t);
  const users = Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, {
    _id: { toString: () => id }, username: name, email: `${name}@shop.test`, role: roles[name], isActive: true, permissions: [], actionPermissions: [], tokenVersion: 0, password: hash,
    // An administrator opened the reports module to this manager.
    ...(name === "reader" ? { access: [{ module: "/reports", actions: [] }] } : {}),
  }]));
  t.mock.method(User, "findById", (id) => Object.assign(Promise.resolve(users[String(id)] || null), { select: async () => users[String(id)] || null }));
  // Same rule as the database pipeline of utils/securityThrottle.js.
  const attempts = new Map();
  t.mock.method(SecurityThrottle, "findOneAndUpdate", ({ key }) => ({ lean: async () => {
    const state = { count: (attempts.get(key)?.count || 0) + 1, resetAt: new Date(Date.now() + 15 * MINUTE) };
    attempts.set(key, state);
    return state;
  } }));
  t.mock.method(SecurityThrottle, "updateOne", async ({ key }) => { attempts.get(key).count -= 1; });
  t.mock.method(SecurityThrottle, "deleteOne", async ({ key }) => { attempts.delete(key); });
  const app = express();
  app.use(express.json());
  app.use("/api/auth", require("../routes/auth"));
  app.use("/api/live", require("../routes/live"));
  app.use("/api/analytics", require("../routes/analytics"));
  app.use("/api/cash-closings", require("../routes/cashClosings"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });

  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-31T10:00:00Z") });
  const call = async (method, path, token, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  return { call, wait: (ms) => t.mock.timers.tick(ms) };
}

test("the server ends a session after exactly five minutes without use, for every role", async (t) => {
  const { call, wait } = await start(t);
  const tokens = Object.values(ids).map((id) => tokenFor(id));
  wait(5 * MINUTE - 1);
  for (const token of tokens) assert.equal((await call("GET", "/auth/session", token)).status, 200);
  wait(1);
  for (const token of tokens) {
    const { status, body } = await call("GET", "/auth/session", token);
    assert.deepEqual([status, body.code], [401, "SESSION_IDLE"]);
  }
});

test("real use prolongs it; a page refreshing itself does not", async (t) => {
  const { call, wait } = await start(t);
  const token = tokenFor(ids.manager);
  for (let i = 0; i < 4; i += 1) {
    wait(4 * MINUTE);
    assert.equal((await call("POST", "/auth/activity", token, { idleMs: 0 })).status, 200);
  }
  for (let i = 0; i < 4; i += 1) { wait(MINUTE); assert.equal((await call("GET", "/auth/session", token)).status, 200); }
  wait(MINUTE);
  assert.equal((await call("GET", "/auth/session", token)).status, 401);
});

test("the five minutes count from the use itself, not from its report", async (t) => {
  const { call, wait } = await start(t);
  const token = tokenFor(ids.manager);
  wait(2 * MINUTE);
  await call("POST", "/auth/activity", token, { idleMs: 0 });
  wait(MINUTE);
  // A late report from another tab never moves the last use back.
  await call("POST", "/auth/activity", token, { idleMs: 2 * MINUTE });
  await call("POST", "/auth/activity", token, { idleMs: 30_000 });
  wait(4.5 * MINUTE - 1);
  assert.equal((await call("GET", "/auth/session", token)).status, 200);
  wait(1);
  assert.equal((await call("GET", "/auth/session", token)).status, 401);
});

test("an ended session cannot be revived, only logged out; the others go on", async (t) => {
  const { call, wait } = await start(t);
  const token = tokenFor(ids.manager);
  wait(3 * MINUTE);
  const other = tokenFor(ids.manager);
  wait(2 * MINUTE);
  assert.equal((await call("POST", "/auth/activity", token, { idleMs: 0 })).status, 401);
  assert.equal((await call("GET", "/auth/session", token)).status, 401);
  assert.equal((await call("GET", "/auth/session", other)).status, 200);
  assert.equal((await call("POST", "/auth/logout", token, { reason: "inactivity" })).status, 200);
  assert.equal((await call("POST", "/auth/logout", token)).status, 401, "already closed");
});

test("a report of use must be plausible, and is not written in the audit log", async (t) => {
  const { call } = await start(t);
  const token = tokenFor(ids.manager);
  for (const idleMs of [-1, 5 * MINUTE + 1, "0", null, undefined]) assert.equal((await call("POST", "/auth/activity", token, { idleMs })).status, 400, String(idleMs));
  assert.equal((await call("POST", "/auth/activity", undefined, { idleMs: 0 })).status, 401);
  assert.ok(UNJOURNALED_ACTIONS.has(describeRequest("POST", "/api/auth/activity").action));
});

const FIGURES = ["/analytics/summary", "/analytics/cash-position", "/analytics/timeseries", "/cash-closings/counted"];

test("the figures of the reports are refused until the password is confirmed", async (t) => {
  const { call } = await start(t);
  const read = t.mock.method(Sale, "aggregate", () => { throw new Error("no figure may be read"); });
  const token = tokenFor(ids.admin);
  const refusedFor = async (proof) => {
    for (const path of FIGURES) {
      const { status, body } = await call("GET", path, token, undefined, proof ? { "X-Reports-Access": proof } : {});
      assert.deepEqual([status, body.code], [403, "REPORTS_PASSWORD_REQUIRED"], path);
    }
  };
  await refusedFor();
  await refusedFor("anything");
  await refusedFor(token); // a session is not a proof

  const wrong = await call("POST", "/auth/verify-password", token, { password: "wrong-password", purpose: "reports" });
  assert.deepEqual([wrong.status, wrong.body.reportsAccess], [422, undefined]);
  const pdf = await call("POST", "/auth/verify-password", token, { password: PASSWORD, purpose: "pdf_report" });
  assert.deepEqual([pdf.status, pdf.body.reportsAccess], [200, undefined]);

  // The proof of another session, even of the same person.
  const elsewhere = await call("POST", "/auth/verify-password", tokenFor(ids.admin), { password: PASSWORD, purpose: "reports" });
  await refusedFor(elsewhere.body.reportsAccess);
  assert.equal(read.mock.callCount(), 0);

  const { body: { reportsAccess } } = await call("POST", "/auth/verify-password", token, { password: PASSWORD, purpose: "reports" });
  assert.equal((await call("GET", "/analytics/summary?date=x", token, undefined, { "X-Reports-Access": reportsAccess })).body.code, undefined);
  assert.notEqual((await call("GET", "/analytics/summary?date=x", token, undefined, { "X-Reports-Access": reportsAccess })).status, 403);
  assert.equal((await call("GET", "/auth/session", reportsAccess)).status, 401, "and a proof is not a session");
});

test("the proof goes to who has the reports module only, and ends with the session", async (t) => {
  const { call, wait } = await start(t);
  const confirm = async (token) => (await call("POST", "/auth/verify-password", token, { password: PASSWORD, purpose: "reports" })).body;
  assert.deepEqual(await confirm(tokenFor(ids.manager)), { verified: true });

  const token = tokenFor(ids.reader);
  const { reportsAccess } = await confirm(token);
  const open = async () => (await call("GET", "/analytics/summary?date=x", token, undefined, { "X-Reports-Access": reportsAccess })).status;
  assert.equal(await open(), 400);
  wait(5 * MINUTE);
  assert.equal(await open(), 401);
});

test("the password cannot be guessed from an open session, even with a new address each time", async (t) => {
  const { call } = await start(t);
  const token = tokenFor(ids.admin);
  const confirm = (password) => call("POST", "/auth/verify-password", token, { password, purpose: "reports" });
  for (let i = 0; i < 4; i += 1) assert.equal((await confirm(`wrong-${i}`)).status, 422);
  assert.equal((await confirm(PASSWORD)).status, 200, "the right one gives the attempts back");
  for (let i = 0; i < 5; i += 1) assert.equal((await confirm(`wrong-${i}`)).status, 422);
  const blocked = await confirm(PASSWORD);
  assert.deepEqual([blocked.status, blocked.body.code, blocked.body.reportsAccess], [429, "TOO_MANY_ATTEMPTS", undefined]);
  assert.equal((await call("POST", "/auth/verify-password", tokenFor(ids.reader), { password: PASSWORD, purpose: "reports" })).status, 200, "the others are not blocked");
});

test("no router serves the figures without the check", () => {
  const stack = require("../routes/analytics").stack;
  assert.ok(stack.findIndex((layer) => layer.handle === requireReportsAccess) < stack.findIndex((layer) => layer.route));
  const counted = require("../routes/cashClosings").stack.find((layer) => layer.route?.path === "/counted");
  assert.ok(counted.route.stack.some((layer) => layer.handle === requireReportsAccess));
});
