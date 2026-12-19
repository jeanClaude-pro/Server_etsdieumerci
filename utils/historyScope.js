/**
 * Who may look at which day in the histories (sales, cash in, cash out).
 *
 * Administrators (the protected super administrator is one of them) see every
 * period. Every other role sees the current business day (Lubumbashi) only.
 * The interface hides the calendar; THIS file is what enforces the rule, on
 * lists, statistics and single records alike. Refusals are written to the
 * audit log.
 */
const { buildTimeframeFilter, currentBusinessDate } = require("./queryHelpers");

const PERIOD_KEYS = ["from", "to", "date", "year", "month"];

const seesFullHistory = (user) => user?.role === "admin";

function isWithinToday(value) {
  const time = value ? new Date(value).getTime() : NaN;
  const { createdAt } = buildTimeframeFilter({});
  return time >= createdAt.$gte.getTime() && time <= createdAt.$lte.getTime();
}

function asksForTodayOnly(query) {
  if (!PERIOD_KEYS.some((key) => query[key])) return true;
  try {
    const { createdAt } = buildTimeframeFilter(query);
    return isWithinToday(createdAt.$gte) && isWithinToday(createdAt.$lte);
  } catch {
    return false;
  }
}

function refuse(res, reason) {
  res.locals.accessDenied = { reason };
  return res.status(403).json({
    code: "TODAY_ONLY",
    // Both fields: the history screens read one or the other.
    error: "Accès limité aux données du jour.",
    message: "Accès limité aux données du jour.",
  });
}

/**
 * Lists and statistics. Must run after the authentication middleware.
 * Another period is refused; otherwise today is imposed on the query, so a
 * route that returns everything when no period is given is covered as well.
 */
function limitHistoryToToday(req, res, next) {
  if (seesFullHistory(req.user)) return next();
  if (!asksForTodayOnly(req.query)) return refuse(res, "history_period");
  const query = { ...req.query, date: currentBusinessDate() };
  for (const key of PERIOD_KEYS) if (key !== "date") delete query[key];
  // Express 5 recomputes req.query on each access: replace the getter.
  Object.defineProperty(req, "query", { value: query, configurable: true, enumerable: true, writable: true });
  return next();
}

/** Routes on one record (:id): refuses a record of another day. */
function limitRecordToToday(Model) {
  return async (req, res, next) => {
    if (seesFullHistory(req.user)) return next();
    let record;
    try {
      record = await Model.findById(req.params.id).select("createdAt").lean();
    } catch (error) {
      // Malformed id: the route answers with its own message.
      if (error?.name === "CastError") return next();
      console.error("History scope check failed:", error?.name || "Error");
      return res.status(503).json({ error: "Service temporarily unavailable", message: "Service temporarily unavailable" });
    }
    if (record && !isWithinToday(record.createdAt)) return refuse(res, "history_record");
    return next();
  };
}

module.exports = { limitHistoryToToday, limitRecordToToday, seesFullHistory };
