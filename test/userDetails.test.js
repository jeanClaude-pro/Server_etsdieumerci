const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { once } = require("node:events");

process.env.JWT_SECRET = process.env.JWT_SECRET || "user-details-test-secret-0123456789abcdef";

const RevokedToken = require("../models/RevokedToken");
const SessionActivity = require("../models/SessionActivity");
const User = require("../models/User");
const { bodyForJournal } = require("../middleware/auditTrail");
const { changedDetails, parseUserDetails } = require("../utils/userDetails");
const { currentBusinessDate } = require("../utils/queryHelpers");
const { describeRequest } = require("../utils/auditActions");
const { installFakeNotificationDb } = require("./helpers/fakeNotificationDb");
const { tokenFor } = require("./helpers/auth");

const oid = () => new mongoose.Types.ObjectId();

test("details are checked, trimmed, and empty ones removed", () => {
  assert.deepEqual(parseUserDetails({ fullName: "  Awa Ilunga ", birthDate: "1996-02-29", address: "", emergencyPhone: "+243 081 234 56 78", notes: null }),
    { details: { fullName: "Awa Ilunga", birthDate: "1996-02-29", emergencyPhone: "+243812345678" } });
  assert.deepEqual(parseUserDetails({ fullName: " ", address: "" }), { details: null });
});

test("impossible dates, wrong numbers and unknown fields are refused", () => {
  for (const birthDate of ["1995-02-29", "29/02/1996", "1899-12-31", currentBusinessDate(), "2999-01-01", 19950101, { $gt: "" }]) {
    assert.ok(parseUserDetails({ birthDate }).error, String(birthDate));
  }
  assert.ok(parseUserDetails({ birthDate: "1995-01-01", hiredOn: "1990-01-01" }).error);
  assert.ok(parseUserDetails({ emergencyPhone: "0812" }).error);
  assert.ok(parseUserDetails({ notes: "x".repeat(501) }).error);
  assert.ok(parseUserDetails({ role: "admin" }).error);
  for (const value of [null, [], "x"]) assert.ok(parseUserDetails(value).error);
});

test("the details are never loaded by default and never journaled", () => {
  const byDefault = User.findOne({});
  byDefault._applyPaths();
  assert.equal(byDefault._fields.details, 0);
  const asked = User.findOne({}).select("_id username details");
  asked._applyPaths();
  assert.equal(asked._fields.details, 1);

  const { action } = describeRequest("PUT", `/api/users/${oid()}/details`);
  assert.equal(action, "user.details_change");
  assert.equal(bodyForJournal({ body: { birthDate: "1995-01-01" } }, action), undefined);
  assert.deepEqual(bodyForJournal({ body: { username: "awa", password: "secret", details: { birthDate: "1995-01-01" } } }, "user.create"),
    { username: "awa", password: "[masqué]", details: "[masqué]" });
  assert.deepEqual(changedDetails({ birthDate: "1995-01-01", notes: "a" }, { birthDate: "1995-01-02" }), ["birthDate", "notes"]);
});

test("only an administrator records them", async (t) => {
  const people = {
    admin: { _id: oid(), username: "patron", email: "patron@x.test", role: "admin" },
    staff: { _id: oid(), username: "awa", email: "awa@x.test", role: "staff" },
    manager: { _id: oid(), username: "gerant", email: "gerant@x.test", role: "manager" },
  };
  const db = installFakeNotificationDb(t, { users: Object.values(people) });
  t.mock.method(RevokedToken, "exists", async () => null);
  t.mock.method(SessionActivity, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  t.mock.method(User, "findByIdAndUpdate", (id, update) => ({
    select: async () => {
      const doc = db.users.docs.find((item) => String(item._id) === String(id));
      if (update.$set) Object.assign(doc, update.$set);
      if (update.$unset) for (const key of Object.keys(update.$unset)) delete doc[key];
      return doc;
    },
  }));
  let audit;
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => { res.on("finish", () => { audit = res.locals.audit; }); next(); });
  app.use("/api/users", require("../routes/users"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const put = async (who, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/users/${people.staff._id}/details`, {
      method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(String(people[who]._id))}` }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const stored = () => db.users.docs.find((item) => item.username === "awa").details;

  for (const who of ["staff", "manager"]) assert.equal((await put(who, { birthDate: "1995-03-12" })).status, 403);
  assert.equal(stored(), undefined);

  const saved = await put("admin", { birthDate: "1995-03-12", address: "Av. Manono 39" });
  assert.equal(saved.status, 200);
  assert.deepEqual(stored(), { birthDate: "1995-03-12", address: "Av. Manono 39" });
  assert.deepEqual(audit.summary, { target: "awa", changed: ["birthDate", "address"] });
  assert.doesNotMatch(JSON.stringify(audit), /1995|Manono/);

  assert.equal((await put("admin", { birthDate: "2999-01-01" })).status, 400);
  assert.equal((await put("admin", {})).status, 200);
  assert.equal(stored(), undefined);
});
