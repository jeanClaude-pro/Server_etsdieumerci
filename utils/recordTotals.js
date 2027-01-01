// Totals of the histories, computed by MongoDB (aggregation pipelines) and in
// one place, with one rule: what was cancelled, rejected or deleted is listed,
// never counted.
//
//   sales     completed ones only, as in the reports
//             (utils/profitPipeline.js); pending, voided, corrected, refunded: never
//   expenses  validated only, as in the reports; pending and rejected apart
//   entries   active only; deleted and replaced ones apart
//
// Amounts are in USD. Days are those of the shop (Lubumbashi).
const { VALID_SALE_MATCH, round2 } = require("./profitPipeline");
const { BUSINESS_TIMEZONE } = require("./queryHelpers");

const when = (condition, value) => ({ $sum: { $cond: [condition, value, 0] } });
const is = (status) => ({ $eq: ["$status", status] });

const VALID_SALE = { $and: [{ $eq: ["$type", VALID_SALE_MATCH.type] }, { $eq: ["$status", VALID_SALE_MATCH.status] }] };
/** Expenses once recorded among the sales; the same words mean the same thing. */
const VALID_SALE_EXPENSE = { $and: [{ $eq: ["$type", "expense"] }, { $in: ["$status", ["expense", "completed"]] }] };

const SALE_SUMMARY = {
  $group: {
    _id: null,
    totalRevenue: when(VALID_SALE, "$total"),
    saleCount: when(VALID_SALE, 1),
    totalExpenses: when(VALID_SALE_EXPENSE, "$total"),
    expenseCount: when(VALID_SALE_EXPENSE, 1),
    completedCount: when(is("completed"), 1),
    pendingCount: when(is("pending"), 1),
    cancelledCount: when({ $in: ["$status", ["voided", "corrected", "refunded"]] }, 1),
  },
};

const EXPENSE_SUMMARY = {
  $group: {
    _id: null,
    validatedCount: when(is("validated"), 1),
    validatedAmount: when(is("validated"), "$amount"),
    pendingCount: when(is("pending"), 1),
    pendingAmount: when(is("pending"), "$amount"),
    rejectedCount: when(is("rejected"), 1),
    rejectedAmount: when(is("rejected"), "$amount"),
    // $avg leaves null out: the average of the validated ones only.
    averageAmount: { $avg: { $cond: [is("validated"), "$amount", null] } },
  },
};

const entriesBy = (field) => [
  { $match: { status: "active" } },
  { $group: { _id: field, count: { $sum: 1 }, amount: { $sum: "$amount" } } },
];
const ENTRY_SUMMARY = {
  $facet: {
    totals: [{
      $group: {
        _id: null,
        activeCount: when(is("active"), 1),
        activeAmount: when(is("active"), "$amount"),
        deletedCount: when(is("deleted"), 1),
        deletedAmount: when(is("deleted"), "$amount"),
      },
    }],
    categories: entriesBy("$category"),
    sources: entriesBy("$source"),
    paymentMethods: entriesBy("$paymentMethod"),
  },
};

/** Number, total and average of the records matched. */
const AMOUNT_TOTALS = {
  $group: { _id: null, count: { $sum: 1 }, totalAmount: { $sum: "$amount" }, averageAmount: { $avg: "$amount" } },
};
async function amountTotals(Model, match) {
  const [row] = await Model.aggregate([{ $match: match }, AMOUNT_TOTALS]);
  return { count: row?.count || 0, totalAmount: round2(row?.totalAmount), averageAmount: round2(row?.averageAmount) };
}

/** The last `limit` days of the shop that have records, oldest first. */
const dailyTotals = (match, limit = 31) => [
  { $match: match },
  {
    $group: {
      _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: BUSINESS_TIMEZONE } },
      count: { $sum: 1 },
      totalAmount: { $sum: "$amount" },
    },
  },
  { $sort: { _id: -1 } },
  { $limit: limit },
  { $sort: { _id: 1 } },
  { $project: { _id: 0, date: "$_id", count: 1, totalAmount: 1 } },
];

module.exports = { AMOUNT_TOTALS, ENTRY_SUMMARY, EXPENSE_SUMMARY, SALE_SUMMARY, amountTotals, dailyTotals };
