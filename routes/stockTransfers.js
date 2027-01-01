// Stock transfers to another shop (opened from "Nouvelle vente"). The stock
// manager, or whoever was given the action, asks; an administrator decides. Rules in utils/stockTransfers.js.
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const authMiddleware = require("../middleware/auth");
const { requireRole, validateObjectIdParam } = require("../middleware/security");
const StockTransfer = require("../models/StockTransfer");
const { canDo, requireAction, requireAdmin, requirePageAccess } = require("../utils/accessPolicy");
const { buildTimeframeFilter, paginationMetadata, parsePagination } = require("../utils/queryHelpers");
const { requestKeyOf } = require("../utils/requestKey");
const { StockChangeError } = require("../utils/stockLedger");
const service = require("../utils/stockTransfers");
const { isTransactionUnsupported } = require("../utils/transaction");

const router = express.Router();
// An administrator decides and never asks: one person must not do both.
const asks = (user) => user.role !== "admin" && canDo(user, "/", "transfer");
const canAsk = (req, res, next) => (asks(req.user) ? next() : requireRole()(req, res, next));
router.use(authMiddleware);
router.param("id", validateObjectIdParam("transfer ID"));

const handle = (work) => async (req, res) => {
  try {
    await work(req, res);
  } catch (error) {
    if (error instanceof service.TransferError) {
      return res.status(error.status).json({ code: error.code, error: error.message, message: error.message, ...error.extra });
    }
    if (error instanceof StockChangeError) {
      // Sold in the same instant: nothing was taken, the request stays pending.
      return res.status(409).json({ code: "STOCK_CHANGED", error: "Le stock vient de changer. Actualisez puis réessayez." });
    }
    if (error?.status === 400) return res.status(400).json({ error: error.message });
    if (isTransactionUnsupported(error)) {
      return res.status(503).json({ error: "Les opérations de stock exigent MongoDB en replica set pour garantir l'intégrité du stock." });
    }
    console.error("Stock transfer error:", error?.message || error);
    return res.status(500).json({ error: "L'opération de transfert a échoué" });
  }
};

const journal = (res, transfer, extra = {}) => {
  res.locals.audit = {
    resourceId: String(transfer._id),
    summary: {
      number: transfer.number, shop: transfer.shopName, requestedBy: transfer.requestedByName,
      items: transfer.items.slice(0, 20).map((item) => `${item.name} × ${item.quantity}`).join(", ").slice(0, 500), ...extra,
    },
  };
};

// ---- "Contrôle sortie": whoever has that module, not only who transfers ----

const exitScanLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  message: { code: "TOO_MANY_ATTEMPTS", message: "Too many requests. Please try again later." },
});

/** Same shape as the answer for a sale (routes/sales.js receiptResult): one screen shows both. */
const exitAnswer = (transfer, code, message) => ({
  code,
  message,
  receiptNumber: transfer.number,
  shopName: transfer.shopName,
  items: transfer.items.map(({ name, quantity, unit }) => ({ name, quantity, unit })),
  approvedBy: transfer.reviewedByName,
  approvedAt: transfer.reviewedAt,
  verifiedBy: transfer.exit.outByName,
  verifiedAt: transfer.exit.outAt,
});

router.post("/exit/scan", requirePageAccess("/payment-verification"), exitScanLimiter, handle(async (req, res) => {
  const { transfer, allowed, replayed } = await service.confirmExit(req.user, req.body?.token, requestKeyOf(req));
  journal(res, transfer, {
    allowed, ...(replayed ? { replayed } : {}),
    // Allowed (an administrator approved the transfer), but worth knowing.
    ...(String(transfer.requestedBy) === String(req.user._id) ? { controlledByRequester: true } : {}),
  });
  if (allowed) return res.json(exitAnswer(transfer, "APPROVED", "TRANSFERT CONFIRMÉ — SORTIE AUTORISÉE"));
  // A refusal, and written as one in the journal.
  return res.status(409).json(exitAnswer(transfer, "ALREADY_VERIFIED", "DÉJÀ CONTRÔLÉ À LA SORTIE"));
}));

router.use(requireAction("/", "transfer"));

router.get("/shops", handle(async (req, res) => {
  res.json({ success: true, data: await service.listShops(req.user) });
}));

router.post("/shops", requireAdmin, handle(async (req, res) => {
  const shop = await service.createShop(req.user, req.body);
  res.locals.audit = { resourceId: String(shop._id), summary: { name: shop.name } };
  res.status(201).json({ success: true, data: shop });
}));

router.put("/shops/:id", requireAdmin, handle(async (req, res) => {
  const shop = await service.updateShop(req.params.id, req.body);
  res.locals.audit = { resourceId: String(shop._id), summary: { name: shop.name, isActive: shop.isActive } };
  res.json({ success: true, data: shop });
}));

router.get("/products", canAsk, handle(async (_req, res) => {
  res.json({ success: true, data: await service.transferableProducts() });
}));

router.get("/", handle(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : "";
  if (status && status !== "to_control" && !StockTransfer.STATUSES.includes(status)) return res.status(400).json({ error: "Filtre de statut invalide" });
  const { page, limit, skip } = parsePagination(req.query, 20, 50);
  let period;
  try {
    period = buildTimeframeFilter(req.query, "requestedAt", false);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const { data, total, pendingCount, toControlCount } = await service.listTransfers(req.user, { status, skip, limit, period });
  res.json({ success: true, data, pendingCount, toControlCount, pagination: paginationMetadata(page, limit, total) });
}));

router.post("/", canAsk, handle(async (req, res) => {
  const { transfer, replayed } = await service.requestTransfer(req.user, req.body, requestKeyOf(req));
  journal(res, transfer, replayed ? { replayed: true } : {});
  res.status(replayed ? 200 : 201).json({ success: true, data: service.transferFor(req.user, transfer) });
}));

router.post("/:id/decision", requireAdmin, handle(async (req, res) => {
  const { decision, note } = req.body || {};
  if (!["approved", "rejected"].includes(decision)) return res.status(400).json({ error: "La décision doit être approved ou rejected" });
  const decide = decision === "approved" ? service.approveTransfer : service.rejectTransfer;
  const transfer = await decide(req.user, req.params.id, note);
  journal(res, transfer, { decision });
  res.json({ success: true, data: service.transferFor(req.user, transfer) });
}));

router.post("/:id/receipt", handle(async (req, res) => {
  const { transfer, code } = await service.printSlip(req.user, req.params.id);
  journal(res, transfer, { print: transfer.exit.prints });
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data: service.transferFor(req.user, transfer), code });
}));

module.exports = router;
