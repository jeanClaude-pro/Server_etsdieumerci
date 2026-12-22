const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizePhone } = require("../utils/phone");

test("one number has one form, however it is typed", () => {
  for (const typed of ["+243812345678", "+243 81 234 56 78", "00243 812-345-678", "+243 (0) 812 345 678", "+2430812345678"]) {
    assert.equal(normalizePhone(typed), "+243812345678", typed);
  }
  assert.equal(normalizePhone("+39 06 1234 5678"), "+390612345678", "the 0 of an Italian number belongs to it");
});

test("anything that is not a complete international number is refused", () => {
  for (const value of ["", "0812345678", "+0812345678", "+24381", "+2438123456789012", "abc", null, undefined, 243, { $ne: null }, ["+243812345678"]]) {
    assert.equal(normalizePhone(value), null, String(value));
  }
});
