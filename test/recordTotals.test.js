// The totals, worked out by the very pipelines sent to MongoDB, on records of
// every status: what was cancelled, rejected or deleted is never counted.
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");
const test = require("node:test");
const assert = require("node:assert/strict");
const { aggregate } = require("mingo");
const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const Sale = require("../models/Sale");
const { ENTRY_SUMMARY, EXPENSE_SUMMARY, SALE_SUMMARY, dailyTotals } = require("../utils/recordTotals");
const { purchasesPipeline, recalculateCustomerStats } = require("../utils/customerStats");

const at = new Date("2026-12-10T09:00:00Z");

test("sales: only completed ones count; pending, voided, corrected and refunded are listed", () => {
  const sale = (status, total, type = "sale") => ({ type, status, total });
  const [row] = aggregate([
    sale("completed", 100), sale("completed", 50.5), sale("pending", 20), sale("voided", 1000), sale("corrected", 2000), sale("refunded", 4000),
    sale("expense", 30, "expense"), sale("voided", 500, "expense"),
  ], [SALE_SUMMARY]);
  assert.equal(row.totalRevenue, 150.5);
  assert.equal(row.saleCount, 2);
  assert.equal(row.totalExpenses, 30, "a cancelled expense is no expense");
  assert.equal(row.expenseCount, 1);
  assert.equal(row.cancelledCount, 4);
});

test("expenses: only validated ones are spent; the average too", () => {
  const [row] = aggregate([
    { status: "validated", amount: 10 }, { status: "validated", amount: 30 }, { status: "pending", amount: 500 }, { status: "rejected", amount: 9000 },
  ], [EXPENSE_SUMMARY]);
  assert.deepEqual([row.validatedAmount, row.validatedCount, row.averageAmount], [40, 2, 20]);
  assert.deepEqual([row.pendingAmount, row.rejectedAmount], [500, 9000], "apart");
  const [none] = aggregate([{ status: "rejected", amount: 7 }], [EXPENSE_SUMMARY]);
  assert.equal(none.validatedAmount, 0);
  assert.ok(!none.averageAmount);
});

test("entries: deleted and replaced ones count nowhere, not even per category", () => {
  const entry = (status, amount, category) => ({ status, amount, category, source: "s", paymentMethod: "cash" });
  const [facet] = aggregate([entry("active", 5, "A"), entry("active", 7, "B"), entry("deleted", 100, "A"), entry("reversed", 900, "C")], [ENTRY_SUMMARY]);
  assert.deepEqual([facet.totals[0].activeAmount, facet.totals[0].activeCount, facet.totals[0].deletedAmount], [12, 2, 100]);
  assert.deepEqual(facet.categories.map((row) => [row._id, row.amount]).sort(), [["A", 5], ["B", 7]]);
  assert.deepEqual(facet.paymentMethods, [{ _id: "cash", count: 2, amount: 12 }]);
});

test("days are those of Lubumbashi, and the last ones are kept", () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({ amount: index, createdAt: new Date(Date.UTC(2026, 9, 1 + index, 22, 30)) }));
  const days = aggregate(rows, dailyTotals({}, 3));
  // 22:30 UTC is already the next day in the shop.
  assert.deepEqual(days.map((day) => [day.date, day.totalAmount]), [["2026-11-08", 37], ["2026-11-09", 38], ["2026-11-10", 39]]);
});

test("a customer's purchases follow the valid sales, over a lifetime or a period", async (t) => {
  const customerId = new mongoose.Types.ObjectId();
  const sale = (status, total, createdAt = at, type = "sale") => ({ customerId, type, status, total, createdAt });
  const later = new Date("2026-12-20T09:00:00Z");
  const sales = [sale("completed", 40), sale("completed", 60, later), sale("voided", 1000), sale("corrected", 500), sale("expense", 9, at, "expense")];
  const [all] = aggregate(sales, purchasesPipeline({}));
  assert.deepEqual([all.totalPurchases, all.totalSpent, all.firstPurchaseDate, all.lastPurchaseDate], [2, 100, at, later]);
  const [period] = aggregate(sales, purchasesPipeline({ createdAt: { $gte: at, $lte: at } }));
  assert.deepEqual([period.totalPurchases, period.totalSpent], [1, 40]);

  let written;
  const rows = [...sales];
  t.mock.method(Sale, "aggregate", async (pipeline) => aggregate(rows.map((row) => ({ ...row, customerId: String(row.customerId) })), JSON.parse(JSON.stringify(pipeline))));
  t.mock.method(Customer, "findByIdAndUpdate", async (_id, update) => { written = update.$set; return update.$set; });
  await recalculateCustomerStats(String(customerId));
  assert.deepEqual([written.totalPurchases, written.totalSpent], [2, 100]);
  rows.length = 0;
  await recalculateCustomerStats(customerId);
  assert.deepEqual(written, { totalPurchases: 0, totalSpent: 0, firstPurchaseDate: null, lastPurchaseDate: null }, "everything cancelled: nothing left");
});
