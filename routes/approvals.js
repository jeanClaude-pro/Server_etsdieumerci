// Queue of modifications waiting for an administrator (see
// utils/changeRequests.js). Administrators list and decide; any signed-in
// user can follow the requests they made themselves.
const express = require("express");
const mongoose = require("mongoose");
const authMiddleware = require("../middleware/auth");
const { requireAdmin } = require("../utils/accessPolicy");
const ChangeRequest = require("../models/ChangeRequest");
const Sale = require("../models/Sale");
const { buildTimeframeFilter, paginationMetadata, parsePagination } = require("../utils/queryHelpers");
const {
  ApprovalError,
  approveChangeRequest,
  rejectChangeRequest,
} = require("../utils/changeRequests");

const router = express.Router();
router.use(authMiddleware);

const LIST_FIELDS = "action resourceType resourceId reference before after reason status requestedBy requestedByName requestedByRole requestedAt reviewedByName reviewedAt reviewNote applyError";
const RESOURCE_TYPES = new Set(["expense", "exchangeRate", "sale", "user", "cashClosing"]);
const MINE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

router.param("id", (req, res, next, value) => {
  if (!mongoose.isObjectIdOrHexString(value)) return res.status(400).json({ error: "Identifiant de demande invalide" });
  return next();
});

// GET /api/approvals/pending — every open request, oldest first (admin).
router.get("/pending", requireAdmin, async (_req, res) => {
  try {
    const data = await ChangeRequest.find({ status: { $in: ["pending", "applying"] } })
      .select(LIST_FIELDS)
      .sort({ requestedAt: 1 })
      .limit(200)
      .lean();
    return res.json({ success: true, data });
  } catch (error) {
    console.error("Approval queue error:", error?.message || error);
    return res.status(500).json({ error: "Impossible de charger les demandes en attente" });
  }
});

// GET /api/approvals/history?from=&to= — every decision of a period, sales included (admin).
router.get("/history", requireAdmin, async (req, res) => {
  let range;
  try {
    range = buildTimeframeFilter(req.query).createdAt;
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const { page, limit, skip } = parsePagination(req.query);
  try {
    const [facet = {}] = await ChangeRequest.aggregate([
      { $match: { status: { $in: ["approved", "rejected"] }, reviewedAt: range } },
      { $project: { action: 1, resourceType: 1, reference: 1, reason: 1, status: 1, requestedByName: 1, requestedAt: 1, reviewedByName: 1, reviewedAt: 1, reviewNote: 1 } },
      // Modified sales keep their own history of decisions.
      { $unionWith: { coll: Sale.collection.name, pipeline: [
        { $match: { "saleEditApprovalHistory.reviewedAt": range } },
        { $unwind: "$saleEditApprovalHistory" },
        { $match: { "saleEditApprovalHistory.reviewedAt": range } },
        { $replaceRoot: { newRoot: { $mergeObjects: [
          { action: "sale.update", resourceType: "sale", reference: "$saleId" },
          { _id: "$saleEditApprovalHistory._id", reason: "$saleEditApprovalHistory.reason", status: "$saleEditApprovalHistory.status", requestedByName: "$saleEditApprovalHistory.requestedByName", requestedAt: "$saleEditApprovalHistory.requestedAt", reviewedByName: "$saleEditApprovalHistory.reviewedByName", reviewedAt: "$saleEditApprovalHistory.reviewedAt", reviewNote: "$saleEditApprovalHistory.reviewNote" },
        ] } } },
      ] } },
      { $facet: {
        rows: [{ $sort: { reviewedAt: -1, _id: -1 } }, { $skip: skip }, { $limit: limit }],
        totals: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
      } },
    ]);
    const counts = Object.fromEntries((facet.totals || []).map((row) => [row._id, row.count]));
    const summary = { approved: counts.approved || 0, rejected: counts.rejected || 0 };
    return res.json({ success: true, data: facet.rows || [], summary, pagination: paginationMetadata(page, limit, summary.approved + summary.rejected) });
  } catch (error) {
    console.error("Approval history error:", error?.message || error);
    return res.status(500).json({ error: "Impossible de charger les demandes" });
  }
});

// GET /api/approvals/mine — the caller's own recent requests and their outcome.
router.get("/mine", async (req, res) => {
  try {
    const filter = { requestedBy: req.user._id, requestedAt: { $gte: new Date(Date.now() - MINE_WINDOW_MS) } };
    const type = String(req.query.resourceType || "");
    if (type) {
      if (!RESOURCE_TYPES.has(type)) return res.status(400).json({ error: "Type de demande invalide" });
      filter.resourceType = type;
    }
    const data = await ChangeRequest.find(filter)
      .select(LIST_FIELDS)
      .sort({ requestedAt: -1 })
      .limit(30)
      .lean();
    return res.json({ success: true, data });
  } catch (error) {
    console.error("Own approval requests error:", error?.message || error);
    return res.status(500).json({ error: "Impossible de charger vos demandes" });
  }
});

// POST /api/approvals/:id/decision { decision: "approved" | "rejected", note }
router.post("/:id/decision", requireAdmin, async (req, res) => {
  const decision = String(req.body?.decision || "").toLowerCase();
  const note = String(req.body?.note || "").trim().slice(0, 500);
  if (!["approved", "rejected"].includes(decision)) {
    return res.status(400).json({ error: "La décision doit être approved ou rejected" });
  }
  try {
    if (decision === "rejected") {
      const request = await rejectChangeRequest(req.params.id, req.user, note);
      res.locals.audit = {
        resourceId: request.resourceId ? String(request.resourceId) : undefined,
        summary: { decision, requestAction: request.action, requestedBy: request.requestedByName },
      };
      return res.json({ success: true, message: "Demande rejetée; rien n'a été modifié", data: request });
    }

    const { request, result } = await approveChangeRequest(req.params.id, req.user, note, { ip: req.ip });
    res.locals.audit = {
      resourceId: request.resourceId ? String(request.resourceId) : undefined,
      appliedAction: request.action,
      summary: { decision, requestAction: request.action, requestedBy: request.requestedByName },
    };
    return res.json({ success: true, message: "Modification approuvée et appliquée", data: request, result });
  } catch (error) {
    if (error instanceof ApprovalError) {
      res.locals.audit = { summary: { decision, failed: true } };
      return res.status(error.status).json({ error: error.message, ...(error.detail ? { detail: error.detail } : {}) });
    }
    console.error("Approval decision error:", error?.message || error);
    return res.status(500).json({ error: "Échec du traitement de la demande" });
  }
});

module.exports = router;
