// THE rule of the cash closing, in one place:
//
//   clôture de caisse = caisse physique (counted) − trésorerie nette
//
// The trésorerie nette is the one of the reports for the same day: starting cash
// + valid sales + entries − validated expenses, all payment methods. Both amounts are frozen
// in the closing, so the result is worked out again from them on every read.
// Closings recorded under the former rule (counted − expected drawer) follow
// this one too, and no financial record had to be rewritten.
const { round2 } = require("./profitPipeline");

// Before calculationVersion 3 the frozen net cash left the starting cash of the
// day out. The reports count it, and it was frozen beside: added on reading.
const BEFORE_STARTING_CASH = 3;

const outcomeOf = (discrepancy) => (discrepancy < 0 ? "shortage" : discrepancy > 0 ? "surplus" : "balanced");

function closingResult(countedUSD, netCashUSD, rate) {
  const discrepancyUSD = round2(countedUSD - netCashUSD) + 0;
  return {
    discrepancyUSD,
    discrepancyFC: Math.round(discrepancyUSD * rate) + 0,
    // The net cash has one currency, so the result has one too.
    nativeDiscrepancyUSD: discrepancyUSD,
    nativeDiscrepancyFC: 0,
    outcome: outcomeOf(discrepancyUSD),
  };
}

function withStartingCash(closing) {
  const opening = closing.breakdown?.opening?.usd || 0;
  if (typeof closing.calculationVersion !== "number" || closing.calculationVersion >= BEFORE_STARTING_CASH || !opening) return closing;
  const netUSD = round2(closing.theoreticalNetCashUSD + opening);
  return {
    ...closing,
    theoreticalNetCashUSD: netUSD,
    calculationVersion: BEFORE_STARTING_CASH, // read again, it is not added twice
    breakdown: { ...closing.breakdown, netCash: { ...closing.breakdown.netCash, opening, netUSD } },
  };
}

/** A stored closing with its result under the rule. Drafts have none. */
function withClosingResult(closing) {
  if (!closing || typeof closing.normalizedPhysicalCashUSD !== "number" || typeof closing.theoreticalNetCashUSD !== "number") return closing;
  const current = withStartingCash(closing);
  return { ...current, ...closingResult(current.normalizedPhysicalCashUSD, current.theoreticalNetCashUSD, current.exchangeRateSnapshot?.rate || 0) };
}

/** The same rule for a database query (filters and sorting). */
const LEFT_OUT = {
  $cond: [
    { $and: [{ $isNumber: "$calculationVersion" }, { $lt: ["$calculationVersion", BEFORE_STARTING_CASH] }] },
    { $ifNull: ["$breakdown.opening.usd", 0] },
    0,
  ],
};
const RESULT_EXPRESSION = { $round: [{ $subtract: ["$normalizedPhysicalCashUSD", { $add: ["$theoreticalNetCashUSD", LEFT_OUT] }] }, 2] };
const OUTCOME_FILTERS = Object.freeze({
  balanced: { $eq: [RESULT_EXPRESSION, 0] },
  shortage: { $lt: [RESULT_EXPRESSION, 0] },
  surplus: { $gt: [RESULT_EXPRESSION, 0] },
});

module.exports = { OUTCOME_FILTERS, RESULT_EXPRESSION, closingResult, outcomeOf, withClosingResult };
