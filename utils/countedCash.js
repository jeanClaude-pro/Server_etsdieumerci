// The cash counted by the cashier supervisor beside the "trésorerie nette",
// for the administrator's reports. Reads the closings already recorded and
// changes nothing: every amount was computed and frozen by the server when the
// supervisor sent the count (utils/cashClosing.js).
//
//   closing (gap) = cash counted − net cash (utils/closingResult.js)
//
// The net cash is not the content of the drawer: it covers all payment
// methods. It includes the money already there in the morning, except in the
// closings made before calculationVersion 3, where the step "opening" says so. The steps below
// say where the gap comes from, to the cent:
//   gap = opening − other payment methods ± payments confirmed another day
//         ± exchange rate + what nothing recorded explains (unexplained).
const CashClosing = require("../models/CashClosing");
const { withClosingResult } = require("./closingResult");
const { round2 } = require("./profitPipeline");
const { businessDateStart } = require("./queryHelpers");

/** Days listed one by one; the totals always cover the whole period. */
const MAX_DAYS = 62;

function dayView(closing) {
  const parts = closing.breakdown || {};
  const usd = (key) => parts[key]?.usd || 0;
  const netCashUSD = closing.theoreticalNetCashUSD || 0;
  const expectedUSD = closing.expectedPhysicalCashUSD || 0;
  // Only the part of the morning's cash that the net cash does not contain.
  const openingUSD = round2(usd("opening") - (parts.netCash?.opening || 0)) + 0;
  const otherMethodsUSD = round2(-(usd("nonCashSales") + usd("nonCashEntries") - usd("nonCashExpenses"))) + 0;
  const rateUSD = closing.rateValuationUSD || 0;
  return {
    id: String(closing._id),
    businessDate: closing.businessDate,
    status: closing.status,
    declaredByName: closing.declaredByName,
    submittedAt: closing.submittedAt,
    reviewRequired: Boolean(closing.reviewRequired),
    outcome: closing.outcome,
    netCashUSD,
    openingKnown: Boolean(parts.openingKnown),
    openingUSD,
    otherMethodsUSD,
    // Cash sales of the day not confirmed at the desk yet, or confirmed on another day.
    timingUSD: round2(expectedUSD - netCashUSD - openingUSD - otherMethodsUSD - rateUSD) + 0,
    rateUSD,
    expectedUSD,
    countedUSD: closing.normalizedPhysicalCashUSD || 0,
    // Francs only in the closings made before the count in dollars only.
    counted: { usd: closing.physicalCashUSD, fc: closing.physicalCashFC },
    // The closing: counted − net cash. The steps explain it, except `unexplained`.
    gapUSD: closing.discrepancyUSD || 0,
    unexplainedUSD: round2((closing.normalizedPhysicalCashUSD || 0) - expectedUSD) + 0,
    // Sold for cash, payment not confirmed: if the money is there, it is extra.
    awaitingPayment: { count: parts.awaitingPayment?.count || 0, usd: usd("awaitingPayment") },
    toHandOver: { count: parts.toHandOver?.count || 0, usd: usd("toHandOver") },
    earlierHandedOver: { count: parts.earlierHandedOver?.count || 0, usd: usd("earlierHandedOver") },
  };
}

/** `asReported`: puts a closing at the figures of the reports (utils/cashClosing.js). */
async function countedCash(from, to, asReported) {
  businessDateStart(from);
  businessDateStart(to);
  if (from > to) throw new Error("Start date must be before or equal to end date");
  // closingKey is the day itself for an official closing: drafts never match.
  const closings = await CashClosing.find({ closingKey: { $gte: from, $lte: to } }).sort({ businessDate: -1 }).lean();
  const days = [];
  for (const closing of closings) days.push(dayView(await asReported(withClosingResult(closing))));
  // A rejected count is wrong by decision: shown, never added up.
  const counted = days.filter((day) => day.status !== "rejected");
  const sum = (pick) => round2(counted.reduce((total, day) => total + pick(day), 0)) + 0;
  return {
    from,
    to,
    totals: {
      days: counted.length,
      balancedDays: counted.filter((day) => day.outcome === "balanced").length,
      rejectedDays: days.length - counted.length,
      reviewDays: counted.filter((day) => day.reviewRequired).length,
      netCashUSD: sum((day) => day.netCashUSD),
      shortageUSD: sum((day) => Math.min(0, day.gapUSD)),
      surplusUSD: sum((day) => Math.max(0, day.gapUSD)),
      gapUSD: sum((day) => day.gapUSD),
      unexplainedUSD: sum((day) => day.unexplainedUSD),
    },
    truncated: days.length > MAX_DAYS,
    days: days.slice(0, MAX_DAYS),
  };
}

module.exports = { countedCash };
