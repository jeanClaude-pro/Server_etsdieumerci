const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const User = require("../../models/User");
const AuditLog = require("../../models/AuditLog");
const PushSubscription = require("../../models/PushSubscription");
const SecurityThrottle = require("../../models/SecurityThrottle");
const NotificationOutbox = require("../../models/NotificationOutbox");
const { startIntegrationApp } = require("../helpers/integrationApp");

const OLD = "ancien-mot-de-passe";
const NEW = "girafe violette sous la pluie";
let app;
let n = 0;

test.before(async () => { app = await startIntegrationApp("password-it"); });
test.after(async () => { await app?.stop(); });
let address = 0;
// Each test comes from its own address, so that the general per-address
// limits of the API do not interfere with what is being checked.
test.beforeEach(async () => { address += 1; app.from(`10.0.0.${address}`); await SecurityThrottle.deleteMany({}); });

async function person(role = "cashier_supervisor", permissions = ["/admin"], extra = {}) {
  n += 1;
  const user = await User.create({ username: `Agent${n}`, email: `agent${n}@it.test`, password: await bcrypt.hash(OLD, 4), role, permissions, ...extra });
  return { id: String(user._id), email: user.email };
}
const login = (email, password) => app.api("POST", "/auth/login", { email, password });
const session = async (email, password = OLD) => ({ token: (await login(email, password)).body.token });
const change = (who, body = {}, headers) =>
  app.api("POST", "/auth/change-password", { currentPassword: OLD, newPassword: NEW, confirmPassword: NEW, ...body }, who, headers);

test("changing the password ends every session, and only the new password works", async () => {
  const { id, email } = await person();
  const phone = await session(email);
  const desk = await session(email);
  await PushSubscription.collection.insertOne({ user: (await User.findById(id))._id, active: true, endpointHash: `h${id}` });

  const done = await change(desk);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(Object.keys(done.body).sort(), ["message", "success"]);

  assert.equal((await app.api("GET", "/auth/session", undefined, desk)).status, 401, "this session is closed too");
  assert.equal((await app.api("GET", "/auth/session", undefined, phone)).status, 401);
  assert.equal((await app.api("GET", "/users/me", undefined, phone)).status, 401);
  assert.equal((await login(email, OLD)).status, 401);
  assert.equal((await login(email, NEW)).status, 200);
  const stored = await User.findById(id).select("+password").lean();
  assert.ok(stored.password.startsWith("hs384:$2"));
  assert.ok(stored.passwordChangedAt instanceof Date);
  assert.equal((await PushSubscription.findOne({ endpointHash: `h${id}` }).lean()).active, false, "devices are disconnected");
});

test("wrong, weak, mismatched, reused and malformed requests change nothing", async () => {
  const { id, email } = await person();
  const who = await session(email);
  const before = (await User.findById(id).select("+password").lean()).password;
  const expectations = [
    [{ currentPassword: "pas-le-bon" }, 422, "WRONG_CURRENT_PASSWORD"],
    [{ newPassword: "court", confirmPassword: "court" }, 400, "PASSWORD_TOO_SHORT"],
    [{ newPassword: "motdepasse2026", confirmPassword: "motdepasse2026" }, 400, "PASSWORD_TOO_COMMON"],
    [{ confirmPassword: `${NEW}!` }, 400, "PASSWORD_MISMATCH"],
    [{ newPassword: OLD, confirmPassword: OLD }, 400, "PASSWORD_UNCHANGED"],
    [{ currentPassword: { $ne: "" } }, 400, undefined], // stopped by the injection guard
    [{ currentPassword: ["x"] }, 400, "INVALID_REQUEST"],
    [{ role: "admin" }, 400, "INVALID_REQUEST"],
  ];
  for (const [body, status, code] of expectations) {
    const answer = await change(who, body);
    assert.equal(answer.status, status, JSON.stringify(body));
    assert.equal(answer.body.code, code);
  }
  const after = await User.findById(id).select("+password").lean();
  assert.equal(after.password, before);
  assert.equal(after.role, "cashier_supervisor");
  assert.equal((await app.api("GET", "/auth/session", undefined, who)).status, 200, "a mistake does not end the session");

  assert.equal((await change(who)).status, 200);
  const again = await session(email, NEW);
  const reuse = await change(again, { currentPassword: NEW });
  assert.equal(reuse.body.code, "PASSWORD_UNCHANGED");
});

test("the target is always the session's own account", async () => {
  const victim = await person("manager");
  const { email } = await person();
  const who = await session(email);
  for (const body of [{ userId: victim.id }, { username: "Agent" }, { email: victim.email }]) {
    assert.equal((await change(who, body)).status, 400);
  }
  assert.equal((await login(victim.email, OLD)).status, 200, "the other account is untouched");
});

test("the page permission is required, and gives a non-administrator nothing but their own account", async () => {
  const outsider = await person("manager", []);
  assert.equal((await change(await session(outsider.email))).status, 403);
  assert.equal((await app.api("GET", "/auth/account", undefined, outsider.id)).status, 403);
  assert.equal((await app.api("POST", "/auth/change-password", {})).status, 401);

  const other = await person("staff", []);
  const { id } = await person("cashier_supervisor");
  const own = await app.api("GET", "/auth/account", undefined, id);
  assert.equal(own.status, 200);
  assert.equal(own.body.user.id, id);
  assert.ok(!JSON.stringify(own.body).includes("$2"), "no hash in the answer");
  const refused = [
    ["GET", "/users"], ["POST", "/users", { username: "x", email: "x@x.test", password: "0123456789", role: "admin" }],
    ["PUT", `/users/${id}/role`, { role: "admin" }], ["PUT", `/users/${id}/permissions`, { permissions: ["/", "/admin"] }],
    ["PUT", `/users/${id}/actions`, { actionPermissions: ["edit_receipts"] }], ["PUT", `/users/${other.id}/status`, {}],
    ["PUT", `/users/${other.id}/username`, { username: "pirate" }], ["PUT", `/users/${other.id}/profile`, { username: "pirate" }],
    ["DELETE", `/users/${other.id}`], ["POST", `/users/${other.id}/revoke-sessions`, {}],
    ["PUT", "/settings/receipt", { shopName: "x" }], ["GET", "/audit"],
  ];
  for (const [method, path, body] of refused) {
    assert.equal((await app.api(method, path, body, id)).status, 403, `${method} ${path}`);
  }
  assert.equal((await User.findById(id)).role, "cashier_supervisor");
});

test("an administrator grants and revokes the page; the role's other pages do not move", async () => {
  const admin = await person("admin", []);
  const { id } = await person("cashier_supervisor", []);
  assert.equal((await app.api("GET", "/auth/account", undefined, id)).status, 403);
  assert.equal((await app.api("PUT", `/users/${id}/permissions`, { permissions: ["/admin"] }, admin.id)).status, 200);
  assert.equal((await app.api("GET", "/auth/account", undefined, id)).status, 200);
  assert.equal((await app.api("GET", "/entries", undefined, id)).status, 200, "default pages kept");
  await app.api("PUT", `/users/${id}/permissions`, { permissions: [] }, admin.id);
  assert.equal((await app.api("GET", "/auth/account", undefined, id)).status, 403);
});

test("a deactivated account cannot change its password", async () => {
  const { id, email } = await person();
  const who = await session(email);
  await User.updateOne({ _id: id }, { $set: { isActive: false } });
  assert.equal((await change(who)).status, 401);
});

test("five wrong passwords block the account for a while, even with the right one, even in parallel", async () => {
  const { id, email } = await person();
  const who = await session(email);
  const answers = await Promise.all(Array.from({ length: 9 }, () => change(who, { currentPassword: "pas-le-bon" })));
  const statuses = answers.map((answer) => answer.status);
  assert.equal(statuses.filter((status) => status === 422).length, 5);
  assert.equal(statuses.filter((status) => status === 429).length, 4);
  const blocked = await change(who);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.equal((await login(email, OLD)).status, 200, "signing in is not blocked");

  // The restriction ends by itself.
  await SecurityThrottle.updateMany({}, { $set: { resetAt: new Date(Date.now() - 1000) } });
  assert.equal((await change(who)).status, 200);
  assert.equal(await SecurityThrottle.countDocuments({ key: `password:account:${id}` }), 0);
});

test("one address cannot try many accounts", async () => {
  const statuses = [];
  const people = [];
  for (let index = 0; index < 6; index += 1) people.push(await person());
  for (const { id } of people) for (let index = 0; index < 4; index += 1) {
    statuses.push((await change(id, { currentPassword: "pas-le-bon" })).status);
  }
  assert.equal(statuses.filter((status) => status === 422).length, 20);
  assert.equal(statuses.filter((status) => status === 429).length, 4);
});

test("of two simultaneous changes exactly one succeeds", async () => {
  const { email } = await person();
  const who = await session(email);
  const other = "tortue orange dans le brouillard";
  const answers = await Promise.all([change(who), change(who, { newPassword: other, confirmPassword: other })]);
  const winners = answers.filter((answer) => answer.status === 200);
  assert.equal(winners.length, 1, JSON.stringify(answers.map((answer) => answer.body)));
  const loser = answers.find((answer) => answer.status !== 200);
  assert.ok(["PASSWORD_CHANGED_ELSEWHERE", "WRONG_CURRENT_PASSWORD", "SESSION_INVALID"].includes(loser.body.code), JSON.stringify(loser.body));
  const kept = answers[0].status === 200 ? NEW : other;
  assert.equal((await login(email, kept)).status, 200);
  assert.equal((await login(email, kept === NEW ? other : NEW)).status, 401);
});

test("everything is journaled, nothing secret is, and nobody is notified", async () => {
  const { id, email } = await person();
  const who = await session(email);
  await NotificationOutbox.deleteMany({});
  await change(who, { currentPassword: "pas-le-bon" });
  const done = await change(who);
  // The journal is written after the response: wait for its lines.
  const journal = () => AuditLog.find({ user: id, action: "auth.change_password" }).sort({ at: 1 }).lean();
  let rows = await journal();
  for (let tries = 0; rows.length < 2 && tries < 40; tries += 1) { await app.settle(50); rows = await journal(); }
  assert.deepEqual(rows.map((row) => row.statusCode), [422, 200]);
  assert.equal(rows[0].details.summary.reason, "WRONG_CURRENT_PASSWORD");
  assert.equal(rows[1].details.summary.sessionsInvalidated, true);
  assert.equal(rows[1].requestId, done.headers.get("x-request-id"));
  const text = JSON.stringify(await AuditLog.find({}).lean());
  for (const secret of [OLD, NEW, "pas-le-bon", "hs384:", "$2b$", who.token]) assert.ok(!text.includes(secret), secret);
  assert.ok(!("body" in rows[1].details));
  assert.equal(await NotificationOutbox.countDocuments({}), 0);
});
