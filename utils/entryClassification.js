// Cash carried forward from a validated closing is existing money: it is the
// starting budget of its day. It is no new entry: every list and total of
// "entrées" filters with EXTERNAL_ENTRY_MATCH. It is counted as money in on its
// own line, in the trésorerie nette (openingMatch). Entries recorded before this feature have no classification.
const CARRY_FORWARD = "CASH_CARRY_FORWARD";
const EXTERNAL = "EXTERNAL";

const EXTERNAL_ENTRY_MATCH = Object.freeze({ classification: { $ne: CARRY_FORWARD } });

/**
 * Starting cash to count in a period: the money that comes from a closing made
 * BEFORE the period. The cash of a day of the period put on another of its days
 * is already there, as the sales and entries it came from: never counted twice.
 */
const openingMatch = (firstDay) => ({ classification: CARRY_FORWARD, "carryForward.sourceBusinessDate": { $lt: firstDay } });

const isCarryForward = (entry) => entry?.classification === CARRY_FORWARD;

module.exports = { CARRY_FORWARD, EXTERNAL, EXTERNAL_ENTRY_MATCH, isCarryForward, openingMatch };
