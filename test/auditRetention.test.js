const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const AuditLog = require("../models/AuditLog");
const { auditRetentionDays, startAuditCleanup } = require("../utils/auditRetention");

test("the journal keeps today and yesterday, unless the server is told otherwise", () => {
  assert.deepEqual(["", " 30 ", "0", "2 days", "2 jours", "1 day"].map((value) => auditRetentionDays(value)), [2, 30, 0, 2, 2, 1]);
  for (const value of ["-1", "1.5", "abc", "99999", "2 weeks", "days"]) assert.throws(() => auditRetentionDays(value));
});

test("the clean-up runs at the start, then once after each midnight, and again after a failure", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: new Date("2026-12-31T21:58:30Z") });
  const from = [];
  let fail = false;
  t.mock.method(console, "error", () => {});
  t.mock.method(mongoose.connection, "collection", () => ({ updateOne: async () => {}, findOne: async () => ({ done: true }) })); // not the first start
  t.mock.method(AuditLog, "deleteMany", async ({ at }) => { if (fail) throw new Error("offline"); from.push(at.$lt.toISOString()); return { deletedCount: 0 }; });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const cleanup = startAuditCleanup();
  const minute = async () => { t.mock.timers.tick(60_000); await settle(); };
  await settle();
  await minute();
  assert.deepEqual(from, ["2026-12-29T22:00:00.000Z"]);
  fail = true;
  await minute(); // midnight has passed, the database does not answer
  fail = false;
  await minute();
  await minute();
  assert.deepEqual(from, ["2026-12-29T22:00:00.000Z", "2026-12-30T22:00:00.000Z"]);
  cleanup.stop();
});
