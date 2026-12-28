// Stock transfers to another shop (opened from "Nouvelle vente"). The stock
// manager asks, an administrator decides. Rules in utils/stockTransfers.js.
const express = require("express");
const authMiddleware = require("../middleware/auth");
const { requireRole, validateObjectIdParam } = require("../middleware/security");
const StockTransfer = require("../models/StockTransfer");
const { requireAdmin, requirePageAccess } = require("../utils/accessPolicy");
const { paginationMetadata, parsePagination } = require("../utils/queryHelpers");
const { requestKeyOf } = require("../utils/requestKey");
const { StockChangeError } = require("../utils/stockLedger");
const service = require("../utils/stockTransfers");
const { isTransactionUnsupported } = require("../utils/transaction");

const router = express.Router();
const canAsk = requireRole("inventory_manager");
router.use(authMiddleware, requirePageAccess("/"), requireRole("admin", "inventory_manager"));
router.param("id", validateObjectIdParam("transfer ID"));

const handle = (work) => async (req, res) => {
  try {
    await work(req, res);
  } catch (error) {
    if (error instanceof service.TransferError) {
      return res.status(error.status).json({ code: error.code, error: error.message, ...error.extra });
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
  if (status && !StockTransfer.STATUSES.includes(status)) return res.status(400).json({ error: "Filtre de statut invalide" });
  const { page, limit, skip } = parsePagination(req.query, 20, 50);
  const { data, total, pendingCount } = await service.listTransfers(req.user, { status, skip, limit });
  res.json({ success: true, data, pendingCount, pagination: paginationMetadata(page, limit, total) });
}));

router.post("/", canAsk, handle(async (req, res) => {
  const { transfer, replayed } = await service.requestTransfer(req.user, req.body, requestKeyOf(req));
  journal(res, transfer, replayed ? { replayed: true } : {});
  res.status(replayed ? 200 : 201).json({ success: true, data: transfer });
}));

router.post("/:id/decision", requireAdmin, handle(async (req, res) => {
  const { decision, note } = req.body || {};
  if (!["approved", "rejected"].includes(decision)) return res.status(400).json({ error: "La décision doit être approved ou rejected" });
  const decide = decision === "approved" ? service.approveTransfer : service.rejectTransfer;
  const transfer = await decide(req.user, req.params.id, note);
  journal(res, transfer, { decision });
  res.json({ success: true, data: transfer });
}));

router.post("/:id/cancel", canAsk, handle(async (req, res) => {
  const transfer = await service.cancelTransfer(req.user, req.params.id);
  journal(res, transfer);
  res.json({ success: true, data: transfer });
}));

module.exports = router;
