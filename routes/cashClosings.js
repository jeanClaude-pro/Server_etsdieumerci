// Daily cash closing (/reports/cash-closing). The cashier supervisor, whoever
// was given this page, or an administrator declares the counted cash; administrators compare, review and
// carry it forward. The rules are in utils/cashClosing.js.
const express = require("express");
const mongoose = require("mongoose");
const authMiddleware = require("../middleware/auth");
const { validateObjectIdParam } = require("../middleware/security");
const { requireAdmin, requirePageAccess } = require("../utils/accessPolicy");
const { requireReportsAccess } = require("../utils/reportsAccess");
const { requireAdminApproval } = require("../utils/changeRequests");
const { addBusinessDays, businessDateEnd, businessDateStart, currentBusinessDate, nextBusinessDate, paginationMetadata, parsePagination } = require("../utils/queryHelpers");
const CashClosing = require("../models/CashClosing");
const CashClosingEvent = require("../models/CashClosingEvent");
const Entry = require("../models/Entry");
const ExchangeRate = require("../models/ExchangeRate");
const Expense = require("../models/Expense");
const service = require("../utils/cashClosing");
const { OUTCOME_FILTERS, RESULT_EXPRESSION, withClosingResult } = require("../utils/closingResult");
const { aggregatePeriod } = require("../utils/periodReport");
const { openingState } = require("../utils/openingState");
const { countedCash } = require("../utils/countedCash");

const router = express.Router();
router.use(authMiddleware, requirePageAccess("/reports/cash-closing"));
router.param("id", validateObjectIdParam("cash closing ID"));

// One closing per day, whoever counts (every user of this page may). The name
// of the person who counted and of the one who validated stay in the history.

const context = (req, res) => ({
  user: req.user,
  approvedBy: req.approval?.approvedBy || null,
  requestId: res.locals?.requestId || null,
});

function journal(res, closing, extra = {}) {
  res.locals.audit = {
    ...(res.locals.audit || {}),
    resourceId: String(closing._id),
    cashDiscrepancy: Boolean(extra.discrepancy),
    summary: {
      businessDate: closing.businessDate,
      status: closing.status,
      revision: closing.revision,
      discrepancyUSD: closing.discrepancyUSD,
      ...extra.summary,
    },
  };
}

function failure(res, error) {
  if (error instanceof service.ClosingError) {
    res.locals.audit = { ...(res.locals.audit || {}), summary: { ...(res.locals.audit?.summary || {}), refused: error.code } };
    return res.status(error.status).json({ code: error.code, error: error.message, message: error.message, ...error.extra });
  }
  if (/Invalid date|Start date/.test(error?.message || "")) return res.status(400).json({ error: error.message, message: error.message });
  console.error("Cash closing error:", error?.message || error);
  return res.status(500).json({ error: "Échec de l'opération de clôture de caisse", message: "Échec de l'opération de clôture de caisse" });
}

const handle = (work) => async (req, res) => {
  try {
    await work(req, res);
  } catch (error) {
    failure(res, error);
  }
};

// --------------------------------------------------------- counting

router.get("/today", handle(async (req, res) => {
  const businessDate = currentBusinessDate();
  const [closing, draft, rejected, rate, receiptsToScan] = await Promise.all([
    CashClosing.findOne({ closingKey: businessDate }).lean(),
    CashClosing.findOne({ closingKey: `draft:${businessDate}:${req.user._id}` }).lean(),
    // The administrator usually reviews the next morning: the supervisor can
    // still redo their own rejected count, and nothing else of the past.
    CashClosing.find({ declaredBy: req.user._id, status: "rejected", businessDate: { $lt: businessDate } })
      .sort({ businessDate: -1 }).limit(3).lean(),
    ExchangeRate.findOne({ isActive: true }).sort({ effectiveFrom: -1 }).lean(),
    // Printed receipts nobody scanned: a reminder before counting. A number
    // only, never an amount, so that nothing can be deduced from it.
    Expense.countDocuments({ status: "validated", "payout.status": "printed" }),
  ]);
  const correctionPending = closing ? await service.hasPendingCorrection(closing._id) : false;
  const own = closing && String(closing.declaredBy) === String(req.user._id);
  const isAdmin = req.user.role === "admin";
  res.json({
    success: true,
    businessDate,
    rate: rate ? { rate: rate.rate, effectiveFrom: rate.effectiveFrom } : null,
    // A note written by somebody else may speak of the difference.
    closing: service.supervisorView(closing, { correctionPending, withNote: Boolean(own || isAdmin) }),
    canCorrect: Boolean(own && closing.status === "submitted" && !correctionPending),
    canResubmit: Boolean((own || isAdmin) && closing?.status === "rejected"),
    draft: closing ? null : service.supervisorView(draft),
    rejected: rejected.map((item) => service.supervisorView(item)),
    receiptsToScan,
  });
}));

router.put("/draft", handle(async (req, res) => {
  const draft = await service.saveDraft(context(req, res), req.body);
  journal(res, draft);
  res.json({ success: true, draft: service.supervisorView(draft) });
}));

router.post("/", handle(async (req, res) => {
  const key = String(req.get("X-Idempotency-Key") || "").trim();
  if (key && !/^[A-Za-z0-9_-]{16,128}$/.test(key)) throw new service.ClosingError(400, "INVALID_KEY", "Invalid idempotency key");
  const { closing, replayed } = await service.submitClosing(context(req, res), req.body, key || null);
  journal(res, closing, { discrepancy: closing.outcome !== "balanced", summary: replayed ? { replayed: true } : {} });
  res.status(replayed ? 200 : 201).json({ success: true, closing: service.supervisorView(closing) });
}));

router.post("/:id/resubmit", handle(async (req, res) => {
  const closing = await service.resubmitClosing(context(req, res), req.params.id, req.body);
  journal(res, closing, { discrepancy: closing.outcome !== "balanced" });
  res.json({ success: true, closing: service.supervisorView(closing) });
}));

// A supervisor's correction waits for an administrator (existing approval
// queue); an administrator's own correction applies at once. Both are kept
// in the history with the values before and after.
const correctionPolicy = {
  resourceType: "cashClosing",
  pages: ["/reports/cash-closing"],
  async prepare(req) {
    try {
      const declaration = service.parseDeclaration(req.body);
      const reason = service.parseReason(req.body?.reason);
      const closing = await service.load(req.params.id);
      if (String(closing.declaredBy) !== String(req.user._id)) return { status: 403, error: "Seul le superviseur qui a déclaré la caisse peut demander une correction" };
      if (closing.businessDate !== currentBusinessDate()) return { status: 403, error: "Accès limité aux données du jour." };
      if (closing.status !== "submitted") return { status: 409, error: "Cette clôture ne peut plus être corrigée dans son état actuel" };
      const view = ({ physicalCashUSD, physicalCashFC, observations }) => ({ physicalCashUSD, physicalCashFC, observations });
      return { resourceId: closing._id, reference: closing.businessDate, before: view(closing), after: view(declaration), reason };
    } catch (error) {
      if (error instanceof service.ClosingError) return { status: error.status, error: error.message };
      throw error;
    }
  },
};
router.post("/:id/correction", ...requireAdminApproval("closing.correction", correctionPolicy, handle(async (req, res) => {
  const closing = await service.correctClosing(context(req, res), req.params.id, req.body);
  journal(res, closing, { discrepancy: closing.outcome !== "balanced" });
  // Read by the administrator: directly, or as the result of the approval.
  res.json({ success: true, closing });
})));

// ------------------------------------------------------- administrator

const LIST_FIELDS = "businessDate status declaredBy declaredByName physicalCashUSD physicalCashFC normalizedPhysicalCashUSD " +
  "normalizedPhysicalCashFC theoreticalNetCashUSD expectedPhysicalCashUSD expectedPhysicalCashFC discrepancyUSD discrepancyFC nativeDiscrepancyUSD " +
  "nativeDiscrepancyFC currencySplitReliable outcome reviewRequired revision submittedAt validatedAt carryForwardStatus " +
  "carryForwardBusinessDate withdrawnAt exchangeRateSnapshot.rate calculationVersion breakdown.opening.usd";
const SORTS = {
  date_desc: { businessDate: -1, _id: -1 },
  date_asc: { businessDate: 1, _id: 1 },
  discrepancy_asc: { _result: 1, _id: -1 },
  discrepancy_desc: { _result: -1, _id: -1 },
};

router.get("/", requireAdmin, handle(async (req, res) => {
  const { from, to, supervisor, status, outcome, carryForward, review, sort } = req.query;
  const bad = (message) => { throw new service.ClosingError(400, "INVALID_FILTER", message); };
  const filter = { status: { $ne: "draft" } };
  if (from || to) {
    if (from) businessDateStart(from);
    if (to) businessDateStart(to);
    if (from && to && from > to) throw new Error("Start date must be before or equal to end date");
    filter.businessDate = { ...(from ? { $gte: String(from) } : {}), ...(to ? { $lte: String(to) } : {}) };
  }
  if (supervisor) {
    if (!/^[a-f0-9]{24}$/i.test(String(supervisor))) bad("Filtre superviseur invalide");
    filter.declaredBy = new mongoose.Types.ObjectId(String(supervisor));
  }
  if (status) {
    if (!["submitted", "validated", "rejected"].includes(status)) bad("Filtre de statut invalide");
    filter.status = status;
  }
  if (outcome) {
    if (!CashClosing.OUTCOMES.includes(outcome)) bad("Filtre d'écart invalide");
    filter.$expr = OUTCOME_FILTERS[outcome];
  }
  if (carryForward) {
    if (!CashClosing.CARRY_FORWARD_STATUSES.includes(carryForward)) bad("Filtre de report invalide");
    filter.carryForwardStatus = carryForward;
  }
  if (review === "true") filter.reviewRequired = true;
  if (sort && !Object.hasOwn(SORTS, sort)) bad("Tri invalide");
  const { page, limit, skip } = parsePagination(req.query, 15, 50);
  const [data, total] = await Promise.all([
    CashClosing.aggregate([
      { $match: filter },
      { $set: { _result: RESULT_EXPRESSION } },
      { $sort: SORTS[sort] || SORTS.date_desc },
      { $skip: skip },
      { $limit: limit },
      { $project: Object.fromEntries(LIST_FIELDS.split(" ").map((field) => [field, 1])) },
    ]),
    CashClosing.countDocuments(filter),
  ]);
  res.json({ success: true, today: currentBusinessDate(), data: await Promise.all(data.map((row) => service.reportedNow(withClosingResult(row)))), pagination: paginationMetadata(page, limit, total) });
}));

router.get("/supervisors", requireAdmin, handle(async (_req, res) => {
  const data = await CashClosing.aggregate([
    { $match: { status: { $ne: "draft" } } },
    { $sort: { businessDate: 1 } },
    { $group: { _id: "$declaredBy", name: { $last: "$declaredByName" } } },
    { $sort: { name: 1 } },
  ]);
  res.json({ success: true, data });
}));

// Counted cash beside the net cash, for the reports page. Before "/:id".
router.get("/counted", requireAdmin, requireReportsAccess, handle(async (req, res) => {
  const { from, to } = req.query;
  if (typeof from !== "string" || typeof to !== "string") throw new service.ClosingError(400, "INVALID_FILTER", "Période invalide");
  res.json({ success: true, data: await countedCash(from, to, service.reportedNow) });
}));

// Whole reconciliation of one day. Compares the frozen figures with the day
// as it stands now, so a change made since the closing is always shown.
router.get("/:id", requireAdmin, handle(async (req, res) => {
  const { closing, figures } = await service.recheckClosing(req.params.id);
  const [events, entries, correctionPending, report, opening] = await Promise.all([
    CashClosingEvent.find({ closing: closing._id }).sort({ at: -1, _id: -1 }).limit(100).lean(),
    Entry.find({ classification: "CASH_CARRY_FORWARD", "carryForward.closing": closing._id })
      .select("entryId status enteredAmount enteredCurrency carryForward createdAt").sort({ _id: 1 }).lean(),
    service.hasPendingCorrection(closing._id),
    aggregatePeriod({ $gte: businessDateStart(closing.businessDate), $lte: businessDateEnd(closing.businessDate) }),
    openingState(closing.businessDate),
  ]);
  const today = currentBusinessDate();
  const destinationDate = nextBusinessDate(closing.businessDate);
  const lastDate = addBusinessDays(today > closing.businessDate ? today : closing.businessDate, 31);
  res.json({
    success: true,
    today,
    closing,
    // The same amounts as under "Rapports" for that day, whatever changed since the count.
    reported: service.reported(closing, figures),
    report: { ...report, opening },
    live: {
      theoreticalNetCashUSD: figures.netCash.netUSD,
      expectedNativeUSD: figures.physical.expectedUSD,
      expectedNativeFC: figures.physical.expectedFC,
    },
    correctionPending: Boolean(correctionPending),
    carryForward: {
      destinationDate,
      lastDate,
      entries,
    },
    events,
  });
}));

const adminAction = (work) => [requireAdmin, handle(async (req, res) => {
  const result = await work(context(req, res), req.params.id, req.body || {});
  const closing = result.closing || result;
  journal(res, closing, { summary: result.replayed ? { duplicateAttempt: true } : {} });
  res.json({ success: true, closing, ...(result.replayed === undefined ? {} : { alreadyDone: result.replayed }) });
})];

router.post("/:id/validate", ...adminAction(service.validateClosing));
router.post("/:id/reject", ...adminAction(service.rejectClosing));
router.post("/:id/reconcile", ...adminAction(service.reconcileClosing));
router.post("/:id/carry-forward", ...adminAction(service.carryForward));
router.post("/:id/withdraw", ...adminAction(service.withdrawCash));
router.post("/:id/adjust-opening", ...adminAction(service.adjustOpening));

module.exports = router;
