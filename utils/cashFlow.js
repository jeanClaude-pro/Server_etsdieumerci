// Cash figures of a period, computed by the database.
//
// Two different questions, never mixed:
//   netCash   "trésorerie nette" — the formula of the reports:
//             (starting cash + valid sales + entries) − validated expenses, all
//             payment methods, by record date. Amounts in USD. The starting
//             cash comes from closings validated by an administrator only.
//   physical  the banknotes that should be in the drawer:
//             opening cash + cash sales received + cash entries
//             − validated cash expenses, kept in USD and FC separately.
//
// When is a cash sale "received"? When the cash desk confirms its payment
// (receipt scan). A sale without confirmation is reported apart
// (awaitingPayment) and not expected in the drawer. Sales older than the
// scanner count as paid, as everywhere else in the application.
const CashClosing = require("../models/CashClosing");
const Sale = require("../models/Sale");
const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const { calculateNetCash } = require("./financialCalculations");
const { VALID_SALE_MATCH, round2 } = require("./profitPipeline");
const { RECEIPT_SCANNER_CUTOFF } = require("./scanStats");
const { businessDateOf, businessDateStart } = require("./queryHelpers");
const { CARRY_FORWARD, EXTERNAL_ENTRY_MATCH } = require("./entryClassification");

// 2: the closing is the counted cash − the net cash (utils/closingResult.js).
// 3: the net cash includes the starting cash of the day.
const CALCULATION_VERSION = 3;
const ZERO = Object.freeze({ count: 0, usd: 0, nativeUSD: 0, nativeFC: 0 });

const IS_CASH = { $eq: [{ $ifNull: ["$paymentMethod", "cash"] }, "cash"] };
const inRange = (field, range) => ({ $and: [{ $gte: [field, range.$gte] }, { $lte: [field, range.$lte] }] });

const ITEM_IN_FC = { $and: [{ $eq: ["$$item.enteredCurrency", "FC"] }, { $gt: ["$$item.enteredPrice", 0] }] };
const sumItems = (value) => ({
  $sum: { $map: { input: { $ifNull: ["$items", []] }, as: "item", in: { $cond: [ITEM_IN_FC, value, 0] } } },
});

// Moment the money of a sale came in: the payment confirmation, except when
// the confirmation came later than the payment itself (an administrator's
// catch-up validation, or a receipt re-issued after a correction). The sale's
// own date is then the best evidence.
const RECEIVED_AT = {
  $cond: [
    {
      $or: [
        { $lt: ["$createdAt", RECEIPT_SCANNER_CUTOFF] },
        { $gt: [{ $ifNull: ["$receiptVerification.version", 1] }, 1] },
        { $eq: [{ $ifNull: ["$receiptVerification.approvedAt", null] }, null] },
        {
          $and: [
            { $eq: ["$receiptVerification.manualOverride.overridden", true] },
            { $eq: ["$receiptVerification.manualOverride.overriddenAt", "$receiptVerification.approvedAt"] },
          ],
        },
      ],
    },
    "$createdAt",
    "$receiptVerification.approvedAt",
  ],
};

const totals = {
  _id: null,
  count: { $sum: 1 },
  usd: { $sum: "$_usd" },
  nativeUSD: { $sum: "$_nativeUSD" },
  nativeFC: { $sum: "$_nativeFC" },
};

function salesPipeline(range) {
  const isPaid = {
    $or: [
      { $lt: ["$createdAt", RECEIPT_SCANNER_CUTOFF] },
      { $eq: ["$receiptVerification.paymentStatus", "approved"] },
    ],
  };
  return [
    {
      $match: {
        ...VALID_SALE_MATCH,
        $or: [{ createdAt: range }, { "receiptVerification.approvedAt": range }],
      },
    },
    {
      $set: {
        _cash: IS_CASH,
        _paid: isPaid,
        _recorded: inRange("$createdAt", range),
        _received: { $and: [isPaid, inRange(RECEIVED_AT, range)] },
        _usd: "$total",
        _nativeFC: sumItems({ $multiply: ["$$item.enteredPrice", { $ifNull: ["$$item.quantity", 0] }] }),
        _nativeUSD: { $subtract: ["$total", sumItems({ $ifNull: ["$$item.total", 0] })] },
      },
    },
    {
      $facet: {
        recorded: [{ $match: { _recorded: true } }, { $group: totals }],
        cashReceived: [{ $match: { _received: true, _cash: true } }, { $group: totals }],
        awaitingPayment: [{ $match: { _recorded: true, _cash: true, _paid: false } }, { $group: totals }],
        nonCash: [{ $match: { _recorded: true, _cash: false } }, { $group: totals }],
      },
    },
  ];
}

// Entries and expenses record the currency really handled (enteredCurrency).
const RECORD_AMOUNTS = {
  _cash: IS_CASH,
  _usd: "$amount",
  _nativeFC: { $cond: [{ $eq: ["$enteredCurrency", "FC"] }, { $ifNull: ["$enteredAmount", 0] }, 0] },
  _nativeUSD: { $cond: [{ $eq: ["$enteredCurrency", "FC"] }, 0, { $ifNull: ["$enteredAmount", "$amount"] }] },
};

function entriesPipeline(range) {
  return [
    { $match: { status: "active", createdAt: range, ...EXTERNAL_ENTRY_MATCH } },
    { $set: RECORD_AMOUNTS },
    {
      $facet: {
        all: [{ $group: totals }],
        cash: [{ $match: { _cash: true } }, { $group: totals }],
        nonCash: [{ $match: { _cash: false } }, { $group: totals }],
      },
    },
  ];
}

function openingPipeline(range) {
  return [
    { $match: { status: "active", createdAt: range, classification: CARRY_FORWARD } },
    { $set: RECORD_AMOUNTS },
    {
      $group: {
        ...totals,
        _id: "$carryForward.destinationBusinessDate",
        // Same rule as openingMatch (utils/entryClassification.js).
        fromBefore: { $sum: { $cond: [{ $lt: ["$carryForward.sourceBusinessDate", businessDateOf(range.$gte)] }, "$_usd", 0] } },
      },
    },
    { $sort: { _id: 1 } },
  ];
}

function expensesPipeline(range) {
  return [
    { $match: { createdAt: range, status: { $in: ["validated", "pending"] } } },
    { $set: RECORD_AMOUNTS },
    {
      $facet: {
        validated: [{ $match: { status: "validated" } }, { $group: totals }],
        cash: [{ $match: { status: "validated", _cash: true } }, { $group: totals }],
        nonCash: [{ $match: { status: "validated", _cash: false } }, { $group: totals }],
        awaitingValidation: [{ $match: { status: "pending", _cash: true } }, { $group: totals }],
      },
    },
  ];
}

// An expense counts from its validation, the banknotes leave when its receipt
// is scanned. Between the two, the drawer and the calculation differ by exactly
// these amounts. They EXPLAIN a difference and change no figure. Expenses
// validated before the receipt control have no `payout` and never appear.
function handoverPipeline(range) {
  const cashExpense = { status: "validated", $or: [{ paymentMethod: "cash" }, { paymentMethod: null }] };
  return [
    {
      $match: {
        $and: [cashExpense, {
          $or: [
            { createdAt: range, "payout.status": { $in: ["to_print", "printed"] } },
            { createdAt: range, "payout.paidAt": { $gt: range.$lte } },
            { createdAt: { $lt: range.$gte }, "payout.status": "paid", "payout.paidAt": range },
          ],
        }],
      },
    },
    { $set: RECORD_AMOUNTS },
    {
      $facet: {
        // Of this period, money not yet given: still in the drawer (surplus).
        toHandOver: [{ $match: { createdAt: range } }, { $group: totals }],
        // Of an earlier day, money given now: gone from the drawer (shortage).
        earlierHandedOver: [{ $match: { createdAt: { $lt: range.$gte } } }, { $group: totals }],
      },
    },
  ];
}

const line = (rows) => {
  const row = rows?.[0] || ZERO;
  return { count: row.count, usd: row.usd, nativeUSD: row.nativeUSD, nativeFC: row.nativeFC };
};
const clean = (row) => ({
  count: row.count,
  usd: round2(row.usd),
  nativeUSD: round2(row.nativeUSD),
  nativeFC: Math.round(row.nativeFC),
});

/**
 * Figures of one period ({ $gte, $lte }). Within a transaction (`session`)
 * the queries run one after the other, as MongoDB requires.
 */
async function computeCashFigures(range, { session } = {}) {
  const run = (Model, pipeline) => (session ? Model.aggregate(pipeline).session(session) : Model.aggregate(pipeline));
  const jobs = [
    () => run(Sale, salesPipeline(range)),
    () => run(Entry, entriesPipeline(range)),
    () => run(Entry, openingPipeline(range)),
    () => run(Expense, expensesPipeline(range)),
    () => run(Expense, handoverPipeline(range)),
  ];
  const results = [];
  if (session) for (const job of jobs) results.push(await job());
  else results.push(...await Promise.all(jobs.map((job) => job())));

  const [saleRows, entryRows, openingDays, expenseRows, handoverRows] = results;
  const saleFacet = saleRows[0] || {};
  const entryFacet = entryRows[0] || {};
  const expenseFacet = expenseRows[0] || {};
  const handoverFacet = handoverRows?.[0] || {};
  const recorded = line(saleFacet.recorded);
  const entries = line(entryFacet.all);
  const expenses = line(expenseFacet.validated);
  const cashSales = line(saleFacet.cashReceived);
  const cashEntries = line(entryFacet.cash);
  const cashExpenses = line(expenseFacet.cash);
  // Only the opening of the period's first day: an opening found later in
  // the period is cash the period's own movements already contain.
  const first = openingDays.find((row) => row._id === businessDateOf(range.$gte));
  const opening = first ? line([first]) : { ...ZERO };
  const startingCash = openingDays.reduce((sum, row) => sum + (row.fromBefore || 0), 0);
  const movement = (key) => cashSales[key] + cashEntries[key] - cashExpenses[key];

  return {
    netCash: {
      opening: round2(startingCash),
      sales: round2(recorded.usd),
      entries: round2(entries.usd),
      expenses: round2(expenses.usd),
      netUSD: round2(calculateNetCash(recorded.usd, entries.usd, expenses.usd, startingCash)),
    },
    physical: {
      opening: clean(opening),
      cashSales: clean(cashSales),
      cashEntries: clean(cashEntries),
      cashExpenses: clean(cashExpenses),
      // Expected drawer, by currency.
      expectedUSD: round2(opening.nativeUSD + movement("nativeUSD")),
      expectedFC: Math.round(opening.nativeFC + movement("nativeFC")),
      // The same cash valued at the rate of each operation.
      bookValueUSD: round2(opening.usd + movement("usd")),
    },
    apart: {
      awaitingPayment: clean(line(saleFacet.awaitingPayment)),
      awaitingExpenses: clean(line(expenseFacet.awaitingValidation)),
      nonCashSales: clean(line(saleFacet.nonCash)),
      nonCashEntries: clean(line(entryFacet.nonCash)),
      nonCashExpenses: clean(line(expenseFacet.nonCash)),
    },
    handover: {
      toHandOver: clean(line(handoverFacet.toHandOver)),
      earlierHandedOver: clean(line(handoverFacet.earlierHandedOver)),
    },
    openingKnown: Boolean(first),
    openingDays: openingDays.map((row) => row._id),
    // A sale records the currency of the price, not of the banknotes handed
    // over: with cash sales the split between USD and FC is an estimate.
    currencySplitReliable: cashSales.count === 0,
  };
}

/**
 * Physical cash over a report period: the opening balance of the FIRST day
 * only, the new movements, the cash taken out, then the closing balance. The
 * openings posted inside the period are the same money and are never added up.
 */
async function periodPosition(range, figures) {
  const { physical } = figures;
  const firstDay = businessDateOf(range.$gte);
  const endDay = businessDateOf(range.$lte);
  const movement = round2(physical.cashSales.usd + physical.cashEntries.usd - physical.cashExpenses.usd);
  const lastOpening = figures.openingDays[figures.openingDays.length - 1];
  const restart = lastOpening && lastOpening !== firstDay ? lastOpening : null;

  // Closings of the period whose cash left the drawer: taken away, or put
  // aside for a later day (still the shop's money).
  const settled = await CashClosing.find({
    closingKey: { $gte: firstDay, $lte: endDay },
    carryForwardStatus: { $in: ["withdrawn", "carried_forward"] },
  }).select("businessDate carryForwardStatus carryForwardBusinessDate normalizedPhysicalCashUSD").lean();
  const total = (rows) => rows.reduce((sum, row) => sum + row.normalizedPhysicalCashUSD, 0);
  const taken = settled.filter((row) => row.carryForwardStatus === "withdrawn");
  const withdrawn = round2(total(taken));

  // Restarting from the last counted opening keeps the balance true to the
  // drawer; what remains unexplained is what the counts found missing or extra.
  let closing = round2(physical.opening.usd + movement - withdrawn);
  if (restart) {
    const drawer = await computeCashFigures({ $gte: businessDateStart(restart), $lte: range.$lte });
    const putAside = settled.filter((row) => row.carryForwardStatus === "carried_forward" &&
      row.businessDate < restart && row.carryForwardBusinessDate > endDay);
    closing = round2(drawer.physical.bookValueUSD + total(putAside) - total(taken.filter((row) => row.businessDate >= restart)));
  }
  return {
    openingKnown: figures.openingKnown,
    openingCash: physical.opening.usd,
    cashSales: physical.cashSales.usd,
    cashEntries: physical.cashEntries.usd,
    cashExpenses: physical.cashExpenses.usd,
    netMovement: movement,
    withdrawn,
    countedDifferences: round2(closing - (physical.opening.usd + movement - withdrawn)) + 0,
    closingCash: closing,
  };
}

module.exports = { CALCULATION_VERSION, computeCashFigures, handoverPipeline, periodPosition };
