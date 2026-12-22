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

async function person(role = "admin", permissions = [], extra = {}) {
  n += 1;
  const user = await User.create({ username: `Agent${n}`, email: `agent${n}@it.test`, password: await bcrypt.hash(OLD, 4), role, permissions, ...extra });
  return { id: String(user._id), email: user.email };
}
const login = (email, password) => app.api("POST", "/auth/login", { email, password });
const session = async (email, password = OLD) => ({ token: (await login(email, password)).body.token });
const change = (who, body = {}, headers) =>
  app.api("POST", "/auth/change-password", { currentPassword: OLD, newPassword: NEW, confirmPassword: NEW, ...body }, who, headers);

/** An administrator (`who`) gives `target` a new password. */
const reset = (target, who, body = {}) =>
  app.api("PUT", `/users/${target}/password`, { adminPassword: OLD, newPassword: NEW, confirmPassword: NEW, ...body }, who);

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
  assert.equal(after.role, "admin");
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

test("nobody but an administrator can change a password, even with the old page permission", async () => {
  for (const [role, permissions] of [["cashier_supervisor", ["/admin"]], ["manager", ["/admin"]], ["inventory_manager", []], ["staff", ["/admin"]]]) {
    const { id, email } = await person(role, permissions);
    const who = await session(email);
    assert.equal((await change(who)).status, 403, role);
    assert.equal((await app.api("GET", "/auth/account", undefined, who)).status, 403, role);
    const other = await person("staff");
    for (const target of [id, other.id]) assert.equal((await reset(target, who)).status, 403, role);
    assert.equal((await login(email, OLD)).status, 200, "unchanged");
    assert.equal((await login(other.email, OLD)).status, 200, "unchanged");
  }
  assert.equal((await app.api("POST", "/auth/change-password", {})).status, 401);
  assert.equal((await reset((await person("staff")).id, null)).status, 401);
});

test("the Administration page can no longer be granted; the role's other pages do not move", async () => {
  const admin = await person();
  const { id } = await person("cashier_supervisor");
  const saved = await app.api("PUT", `/users/${id}/permissions`, { permissions: ["/admin"] }, admin.id);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.permissions, []);
  assert.equal((await app.api("GET", "/entries", undefined, id)).status, 200, "default pages kept");
});

test("an administrator gives a user a new password: the old one and every session end", async () => {
  const admin = await person();
  const user = await person("cashier_supervisor", [], { phone: "+243812345678" });
  const open = await session(user.email);
  await PushSubscription.collection.insertOne({ user: (await User.findById(user.id))._id, active: true, endpointHash: `h${user.id}` });
  await NotificationOutbox.deleteMany({});
  const done = await reset(user.id, admin.id);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body, { success: true });
  assert.equal((await app.api("GET", "/auth/session", undefined, open)).status, 401);
  assert.equal((await login(user.email, OLD)).status, 401);
  assert.equal((await login(user.email, NEW)).status, 200);
  assert.equal((await app.api("POST", "/auth/login", { phone: "+243812345678", password: NEW })).status, 200);
  assert.equal((await PushSubscription.findOne({ endpointHash: `h${user.id}` }).lean()).active, false);
  assert.equal((await login(admin.email, OLD)).status, 200, "the administrator's own password does not move");
  const stored = await User.findById(user.id).select("+password").lean();
  assert.ok(stored.password.startsWith("hs384:$2") && stored.passwordChangedAt instanceof Date);
  assert.deepEqual([stored.role, stored.isActive], ["cashier_supervisor", true]);

  await app.settle();
  const rows = await AuditLog.find({ action: "user.password_reset", resourceId: user.id }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.summary.sessionsInvalidated, true);
  assert.ok(!("body" in rows[0].details));
  const jobs = await NotificationOutbox.find({ type: "user.password_reset" }).lean();
  assert.equal(jobs.length, 1);
  for (const secret of [OLD, NEW, "hs384:"]) assert.ok(!JSON.stringify([await AuditLog.find({}).lean(), jobs]).includes(secret));
});

test("a refused reset changes nothing and keeps the administrator signed in", async () => {
  const admin = await person();
  const user = await person("staff");
  const who = await session(admin.email);
  for (const [body, status, code] of [
    [{ adminPassword: "pas-le-bon" }, 422, "WRONG_ADMIN_PASSWORD"],
    [{ adminPassword: undefined }, 400, "INVALID_REQUEST"],
    [{ confirmPassword: "autre chose" }, 400, "PASSWORD_MISMATCH"],
    [{ newPassword: "Kx9-zq!", confirmPassword: "Kx9-zq!" }, 400, "PASSWORD_TOO_SHORT"],
    [{ newPassword: "motdepasse", confirmPassword: "motdepasse" }, 400, "PASSWORD_TOO_COMMON"],
    [{ role: "admin" }, 400, "INVALID_REQUEST"],
    [{ newPassword: { $ne: null } }, 400, undefined],
  ]) {
    const answer = await reset(user.id, who, body);
    assert.deepEqual([answer.status, answer.body.code], [status, code], JSON.stringify(body));
  }
  assert.equal((await reset(admin.id, who)).body.code, "OWN_ACCOUNT");
  assert.equal((await reset("a".repeat(24), who)).status, 404);
  assert.equal((await reset("pas-un-id", who)).status, 400);
  assert.equal((await login(user.email, OLD)).status, 200);
  assert.equal((await app.api("GET", "/auth/session", undefined, who)).status, 200);
});

test("an open administrator screen cannot be used to guess the administrator's password", async () => {
  const admin = await person();
  const user = await person("staff");
  const answers = await Promise.all(Array.from({ length: 8 }, () => reset(user.id, admin.id, { adminPassword: "pas-le-bon" })));
  assert.equal(answers.filter((answer) => answer.status === 422).length, 5);
  assert.equal(answers.filter((answer) => answer.status === 429).length, 3);
  assert.equal((await reset(user.id, admin.id)).status, 429, "even with the right one, for a while");
  assert.equal((await login(user.email, OLD)).status, 200);
});

test("of two administrators resetting at once, one succeeds and the other is told", async () => {
  const [first, second, user] = [await person(), await person(), await person("staff")];
  const other = "tortue orange dans le brouillard";
  const answers = await Promise.all([reset(user.id, first.id), reset(user.id, second.id, { newPassword: other, confirmPassword: other })]);
  const winners = answers.filter((answer) => answer.status === 200);
  assert.ok(winners.length >= 1);
  for (const answer of answers) assert.ok([200, 409].includes(answer.status), JSON.stringify(answer.body));
  const works = await Promise.all([NEW, other].map(async (password) => (await login(user.email, password)).status === 200));
  assert.equal(works.filter(Boolean).length, 1);
});

test("a deactivated account stays deactivated after a reset", async () => {
  const admin = await person();
  const user = await person("staff", [], { isActive: false });
  assert.equal((await reset(user.id, admin.id)).status, 200);
  assert.notEqual((await login(user.email, NEW)).status, 200);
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
