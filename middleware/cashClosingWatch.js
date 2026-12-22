// A sale, entry or expense changed after its day was closed must not go
// unnoticed: once such a request has succeeded, the closing of the days it
// touches is compared again (utils/cashClosing.recheckClosing). Runs after the
// response, never delays or fails it. Opening a closing, validating it or
// carrying it forward compares again anyway: this only makes the alert prompt.
const mongoose = require("mongoose");
const Sale = require("../models/Sale");
const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const ChangeRequest = require("../models/ChangeRequest");
const { businessDateOf, currentBusinessDate } = require("../utils/queryHelpers");
const { recheckDates, recheckRecent } = require("../utils/cashClosing");

const MODELS = { sales: Sale, entries: Entry, expenses: Expense };
const RESOURCE_MODELS = { sale: Sale, expense: Expense };

async function daysOf(area, id) {
  let Model = MODELS[area];
  let target = id;
  if (area === "approvals") {
    const request = await ChangeRequest.findById(id).select("resourceType resourceId").lean();
    Model = RESOURCE_MODELS[request?.resourceType];
    target = request?.resourceId;
  }
  if (!Model || !target) return [];
  const record = await Model.findById(target).select("createdAt receiptVerification.approvedAt").lean();
  return [record?.createdAt, record?.receiptVerification?.approvedAt].filter(Boolean).map(businessDateOf);
}

function cashClosingWatch(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const [, , area, ...rest] = String(req.originalUrl).split("?")[0].split("/");
  const id = rest.find((part) => mongoose.isObjectIdOrHexString(part)) || null;
  // Read before the change: a deleted record no longer tells its day.
  const before = id && req.get("authorization") ? daysOf(area, id).catch(() => []) : Promise.resolve([]);

  res.on("finish", () => {
    if (res.statusCode >= 400 || res.statusCode === 202) return;
    setImmediate(async () => {
      try {
        if (rest.includes("admin-mark-complete")) return void await recheckRecent();
        const after = id ? await daysOf(area, id) : [];
        await recheckDates([currentBusinessDate(), ...await before, ...after]);
      } catch (error) {
        console.error("Cash closing check failed:", error?.name || "Error");
      }
    });
  });
  // The day must be known before the handler can delete the record.
  before.then(() => next());
}

module.exports = cashClosingWatch;
