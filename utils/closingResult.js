// THE rule of the cash closing, in one place:
//
//   clôture de caisse = caisse physique (counted) − trésorerie nette
//
// The trésorerie nette is the one of the reports for the same day: valid sales
// + entries − validated expenses, all payment methods. Both amounts are frozen
// in the closing, so the result is worked out again from them on every read.
// Closings recorded under the former rule (counted − expected drawer) follow
// this one too, and no financial record had to be rewritten.
const { round2 } = require("./profitPipeline");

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

/** A stored closing with its result under the rule. Drafts have none. */
function withClosingResult(closing) {
  if (!closing || typeof closing.normalizedPhysicalCashUSD !== "number" || typeof closing.theoreticalNetCashUSD !== "number") return closing;
  return { ...closing, ...closingResult(closing.normalizedPhysicalCashUSD, closing.theoreticalNetCashUSD, closing.exchangeRateSnapshot?.rate || 0) };
}

/** The same rule for a database query (filters and sorting). */
const RESULT_EXPRESSION = { $round: [{ $subtract: ["$normalizedPhysicalCashUSD", "$theoreticalNetCashUSD"] }, 2] };
const OUTCOME_FILTERS = Object.freeze({
  balanced: { $eq: [RESULT_EXPRESSION, 0] },
  shortage: { $lt: [RESULT_EXPRESSION, 0] },
  surplus: { $gt: [RESULT_EXPRESSION, 0] },
});

module.exports = { OUTCOME_FILTERS, RESULT_EXPRESSION, closingResult, outcomeOf, withClosingResult };
