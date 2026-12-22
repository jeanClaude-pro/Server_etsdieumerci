const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const AuditLog = require("../../models/AuditLog");
const User = require("../../models/User");
const { startIntegrationApp } = require("../helpers/integrationApp");

const PASSWORD = "ancien-mot-de-passe";
const PHONE = "+243812345678";
let app;
let admin;
let address = 0;

const make = async (username, role, extra = {}) =>
  String((await User.create({ username, email: `${username}@it.test`, password: await bcrypt.hash(PASSWORD, 4), role, ...extra }))._id);
const login = (body) => app.api("POST", "/auth/login", { password: PASSWORD, ...body });
const setPhone = (id, phone, who = admin) => app.api("PUT", `/users/${id}/phone`, { phone }, who);

test.before(async () => { app = await startIntegrationApp("phone-it"); });
test.after(async () => { await app?.stop(); });
test.beforeEach(async () => {
  address += 1;
  app.from(`10.7.0.${address}`);
  await User.collection.deleteMany({});
  admin = await make("patron", "admin");
});

test("an existing account signs in with its phone once an administrator adds it, and still with its e-mail", async () => {
  const awa = await make("awa", "cashier_supervisor");
  assert.equal((await login({ phone: PHONE })).status, 401);
  const saved = await setPhone(awa, "+243 (0)81 234 56 78");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.phone, PHONE);
  for (const phone of [PHONE, "00243 812 345 678", "+243 0812345678"]) {
    const answer = await login({ phone });
    assert.equal(answer.status, 200, phone);
    assert.equal(answer.body.user.email, "awa@it.test");
    assert.equal(answer.body.user.phone, PHONE);
  }
  assert.equal((await login({ email: "awa@it.test" })).status, 200);
  assert.equal((await setPhone(awa, "")).status, 200);
  assert.equal((await login({ phone: PHONE })).status, 401, "a removed number no longer signs in");
  assert.equal((await login({ email: "awa@it.test" })).status, 200);
});

test("an unknown number and a wrong password give the same answer", async () => {
  await make("awa", "cashier_supervisor", { phone: PHONE });
  const unknown = await login({ phone: "+243999999999" });
  const wrong = await login({ phone: PHONE, password: "pas-le-bon" });
  assert.deepEqual([unknown.status, unknown.body], [wrong.status, wrong.body]);
  assert.equal(unknown.status, 401);
  for (const phone of ["0812345678", { $ne: null }, ["x"], "", 5]) assert.equal((await login({ phone })).status, 400, JSON.stringify(phone));
});

test("a deactivated account cannot sign in by phone either", async () => {
  await make("awa", "cashier_supervisor", { phone: PHONE, isActive: false });
  assert.notEqual((await login({ phone: PHONE })).status, 200);
});

test("only an administrator sets a number, and it belongs to one account", async () => {
  const awa = await make("awa", "cashier_supervisor");
  const ben = await make("ben", "manager");
  for (const who of [awa, ben]) assert.equal((await setPhone(awa, PHONE, who)).status, 403);
  assert.equal((await setPhone(awa, "0812345678")).status, 400);
  const race = await Promise.all([setPhone(awa, PHONE), setPhone(ben, "00243812345678")]);
  assert.deepEqual(race.map((answer) => answer.status).sort(), [200, 409]);
  assert.equal(await User.countDocuments({ phone: PHONE }), 1);
  await app.settle();
  const entry = await AuditLog.findOne({ action: "user.phone_change", outcome: "success" }).lean();
  assert.ok(entry, "journaled");
});

test("several accounts can have no number", async () => {
  await make("a", "staff");
  await make("b", "staff");
  assert.equal(await User.countDocuments({ phone: { $exists: false } }), 3);
});

test("a new account can be created with a number and an 8-character password", async () => {
  const create = (body) => app.api("POST", "/users", { username: "zoe", email: "zoe@it.test", role: "staff", password: "Kx9-zq!4", ...body }, admin);
  assert.equal((await create({ password: "Kx9-zq!" })).status, 400);
  assert.equal((await create({ password: "12345678" })).status, 400);
  assert.equal((await create({ phone: "123" })).status, 400);
  const done = await create({ phone: PHONE });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal((await login({ phone: PHONE, password: "Kx9-zq!4" })).status, 200);
  const twin = await create({ phone: PHONE, email: "autre@it.test", username: "autre" });
  assert.equal(twin.status, 400);
  assert.match(twin.body.message, /téléphone/);
});

test("sign-in by phone and the open-correction check read their index, not the whole collection", async () => {
  const ChangeRequest = require("../../models/ChangeRequest");
  const plan = async (Model, filter) => JSON.stringify((await Model.find(filter).explain("queryPlanner")).queryPlanner.winningPlan);
  assert.match(await plan(User, { phone: PHONE }), /one_account_per_phone/);
  assert.match(await plan(ChangeRequest, { openKey: { $eq: "cashClosing:x", $type: "string" } }), /one_open_request_per_record/);
});
