// Cash carried forward from the previous day is existing money: it opens the
// day's cash and is never a new entry. Every total of "entrées" in the
// application filters with EXTERNAL_ENTRY_MATCH, so it can be counted as new
// money nowhere. Entries recorded before this feature have no classification.
const CARRY_FORWARD = "CASH_CARRY_FORWARD";
const EXTERNAL = "EXTERNAL";

const EXTERNAL_ENTRY_MATCH = Object.freeze({ classification: { $ne: CARRY_FORWARD } });

const isCarryForward = (entry) => entry?.classification === CARRY_FORWARD;

module.exports = { CARRY_FORWARD, EXTERNAL, EXTERNAL_ENTRY_MATCH, isCarryForward };
