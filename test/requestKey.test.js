const test = require("node:test");
const assert = require("node:assert/strict");
const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const { requestKeyOf, withoutRequestKey } = require("../utils/requestKey");

const req = (value) => ({ get: (name) => (name === "X-Idempotency-Key" ? value : undefined) });

test("a request key is optional, and refused when malformed", () => {
  assert.equal(requestKeyOf(req(undefined)), null);
  assert.equal(requestKeyOf(req("0123456789abcdef")), "0123456789abcdef");
  for (const bad of ["short", "x".repeat(129), "has spaces in the key"]) assert.throws(() => requestKeyOf(req(bad)), { status: 400 });
});

test("the database refuses the same key twice, only for records that have one", () => {
  for (const [Model, author] of [[Entry, "createdBy"], [Expense, "requestedBy"]]) {
    const index = Model.schema.indexes().find(([fields]) => fields.requestKey);
    assert.deepEqual(index[0], { [author]: 1, requestKey: 1 });
    assert.equal(index[1].unique, true);
    assert.deepEqual(index[1].partialFilterExpression, { requestKey: { $type: "string" } });
  }
  assert.equal(new Expense({}).requestKey, undefined);
  assert.equal("requestKey" in withoutRequestKey(new Expense({ requestKey: "0123456789abcdef" })), false);
});
