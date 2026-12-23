// Expenses whose money moved on another day than their validation: they
// explain a difference at the closing and never change the calculation.
const test = require("node:test");
const assert = require("node:assert/strict");
const { aggregate } = require("mingo");
const { computeCashFigures, handoverPipeline } = require("../utils/cashFlow");
const { businessDateEnd, businessDateStart } = require("../utils/queryHelpers");
const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const Sale = require("../models/Sale");

const range = { $gte: businessDateStart("2027-03-02"), $lte: businessDateEnd("2027-03-02") };
const when = (day, time = "10:00") => new Date(`2027-03-0${day}T${time}:00+02:00`);
const expense = (amount, day, payout, extra = {}) => ({ amount, enteredAmount: amount, enteredCurrency: "USD", status: "validated", paymentMethod: "cash", createdAt: when(day), ...(payout ? { payout } : {}), ...extra });
const paid = (day) => ({ status: "paid", paidAt: when(day, "16:00") });

const rows = [
  expense(1, 2, { status: "to_print", paidAt: null }),
  expense(2, 2, { status: "printed", paidAt: null }),
  expense(4, 2, paid(3)), // given the next day
  expense(8, 2, paid(2)), // given the same day: nothing to explain
  expense(16, 1, paid(2)), // of the day before, given today
  expense(32, 1, paid(1)),
  expense(64, 1, { status: "printed", paidAt: null }), // explained on its own day
  expense(128, 2, null), // before the receipt control
  expense(256, 2, { status: "printed", paidAt: null }, { paymentMethod: "mpesa" }),
  expense(512, 2, undefined, { status: "pending" }),
  expense(1024, 1, paid(2), { status: "rejected" }),
  expense(28000, 2, { status: "printed", paidAt: null }, { amount: 10, enteredCurrency: "FC" }),
];

test("money not yet given and money of an earlier day are told apart, by currency", () => {
  const [facet] = aggregate(rows, handoverPipeline(range));
  const pick = ({ count, usd, nativeUSD, nativeFC }) => ({ count, usd, nativeUSD, nativeFC });
  assert.deepEqual(facet.toHandOver.map(pick), [{ count: 4, usd: 17, nativeUSD: 7, nativeFC: 28000 }]);
  assert.deepEqual(facet.earlierHandedOver.map(pick), [{ count: 1, usd: 16, nativeUSD: 16, nativeFC: 0 }]);
});

test("the expected drawer and the net cash do not depend on the scans", async (t) => {
  t.mock.method(Sale, "aggregate", async () => [{}]);
  t.mock.method(Entry, "aggregate", async (pipeline) => (pipeline.some((stage) => stage.$facet) ? [{}] : []));
  let documents = rows;
  t.mock.method(Expense, "aggregate", async (pipeline) => aggregate(documents, pipeline));
  const before = await computeCashFigures(range);
  documents = rows.map((row) => (row.payout && row.createdAt.getTime() === when(2).getTime() ? { ...row, payout: paid(2) } : row));
  const after = await computeCashFigures(range);
  assert.equal(before.handover.toHandOver.count, 4);
  assert.equal(after.handover.toHandOver.count, 0);
  assert.deepEqual({ ...after, handover: null }, { ...before, handover: null });
  assert.equal(before.physical.expectedUSD, -(1 + 2 + 4 + 8 + 128));
});
