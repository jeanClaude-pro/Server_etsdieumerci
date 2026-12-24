const test = require("node:test");
const assert = require("node:assert/strict");
const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const Sale = require("../models/Sale");
const {
  EXPENSE_PAYMENT_METHODS, SALE_PAYMENT_METHODS, expensePaymentFilter, expensePaymentMethod, salePaymentMethod,
} = require("../utils/paymentMethods");

const stored = (Model) => Model.schema.path("paymentMethod").enumValues;

test("the supported methods are the ones the records accept", () => {
  assert.deepEqual([...SALE_PAYMENT_METHODS].sort(), [...stored(Sale)].sort());
  assert.deepEqual([...SALE_PAYMENT_METHODS].sort(), [...stored(Entry)].sort());
  // "mpesa" stays readable on old expenses; new ones are stored as "bank".
  assert.deepEqual([...EXPENSE_PAYMENT_METHODS, "mpesa"].sort(), [...stored(Expense)].sort());
  for (const name of SALE_PAYMENT_METHODS) assert.equal(salePaymentMethod(name), name);
  for (const name of EXPENSE_PAYMENT_METHODS) assert.equal(expensePaymentMethod(name), name);
});

test("mobile money and bank payments have one stored name per record", () => {
  for (const name of ["mpesa", "M-Pesa", "bank", "transfer", "wire", " Bank Transfer "]) {
    assert.deepEqual([salePaymentMethod(name), expensePaymentMethod(name)], ["transfer", "bank"], name);
  }
});

test("an unknown method is refused, never guessed", () => {
  for (const value of ["bitcoin", "espèces", "cash,card", " ", 1, true, ["cash"], { $ne: "cash" }]) {
    assert.deepEqual([salePaymentMethod(value), expensePaymentMethod(value, "cash")], [null, null], JSON.stringify(value));
  }
});

test("a missing method means cash on a new record, and no change on an existing one", () => {
  for (const value of [undefined, null, ""]) {
    assert.equal(salePaymentMethod(value), "cash");
    assert.equal(salePaymentMethod(value, "transfer"), "transfer");
    assert.equal(expensePaymentMethod(value, "mpesa"), "mpesa", "an old record is not rewritten");
  }
});

test("the transfer filter finds new and old expenses", () => {
  assert.deepEqual(expensePaymentFilter("transfer"), { $in: ["bank", "mpesa"] });
  assert.deepEqual(["cash", "card", "bank", "mpesa", "other", "", "bitcoin"].map(expensePaymentFilter),
    ["cash", "card", "bank", "mpesa", "other", undefined, undefined]);
});
