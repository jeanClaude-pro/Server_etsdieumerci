// What a day starts with, and why. The money of a closing opens a day only when
// an administrator has decided so; otherwise the day starts at zero, and every
// report says it (a zero without its reason looks like a missing figure).
//
//   carried      money of a validated closing was put on this day
//   not_carried  the administrator decided not to carry it
//   rejected     the closing itself was refused
//   put_aside    carried, but on another day
//   empty        the drawer counted was empty
//   waiting      no decision yet: nothing is counted until there is one
//   none         no closing before this day
const CashClosing = require("../models/CashClosing");
const Entry = require("../models/Entry");
const { openingMatch } = require("./entryClassification");
const { addBusinessDays } = require("./queryHelpers");

/** Further back, the last closing says nothing about the morning of this day. */
const LOOK_BACK_DAYS = 31;
/** The administrator has settled what this day starts with. */
const DECIDED = ["carried", "not_carried", "put_aside", "empty"];

const answer = (state, closing, extra = {}) => ({
  state,
  decided: DECIDED.includes(state),
  closingDate: closing?.businessDate || null,
  by: null,
  ...extra,
});

async function openingState(day) {
  const carried = await Entry.findOne({ status: "active", ...openingMatch(day), "carryForward.destinationBusinessDate": day })
    .sort({ "carryForward.sourceBusinessDate": -1 }).select("carryForward.sourceBusinessDate").lean();
  if (carried) return answer("carried", { businessDate: carried.carryForward.sourceBusinessDate });

  const last = await CashClosing.findOne({ closingKey: { $gte: addBusinessDays(day, -LOOK_BACK_DAYS), $lt: day }, status: { $ne: "draft" } })
    .sort({ businessDate: -1 })
    .select("businessDate status rejectedByName carryForwardStatus carryForwardBusinessDate carriedForwardByName withdrawnByName").lean();
  if (!last) return answer("none");
  if (last.status === "rejected") return answer("rejected", last, { by: last.rejectedByName || null });
  if (last.carryForwardStatus === "withdrawn") return answer("not_carried", last, { by: last.withdrawnByName || null });
  if (last.carryForwardStatus !== "carried_forward") return answer("waiting", last);
  const destination = last.carryForwardBusinessDate;
  if (destination === day) return answer("empty", last, { by: last.carriedForwardByName || null });
  if (destination > day) return answer("put_aside", last, { by: last.carriedForwardByName || null, destinationDate: destination });
  // It opened a day before this one, which nobody has closed since.
  return answer("none");
}

module.exports = { openingState };
