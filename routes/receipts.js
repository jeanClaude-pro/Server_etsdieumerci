// Finds the record behind a receipt: its QR code scanned with an administrator's
// phone, or its number typed. Read-only: looking a receipt up never approves a
// payment, never lets goods out, and never uses up a single-use code.
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const authMiddleware = require("../middleware/auth");
const { requireAdmin } = require("../utils/accessPolicy");
const { findReceipt } = require("../utils/receiptLookup");

const router = express.Router();
router.use(authMiddleware, requireAdmin);

const lookupLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  message: { code: "TOO_MANY_ATTEMPTS", message: "Too many requests. Please try again later." },
});

// The field is named `token` so that the audit log masks it, as for every scan.
router.post("/lookup", lookupLimiter, async (req, res) => {
  try {
    const receipt = await findReceipt(req.body?.token);
    if (!receipt) return res.status(404).json({ code: "NOT_FOUND", message: "Aucun reçu ne correspond à ce code ou à ce numéro" });
    res.locals.audit = { resourceId: String(receipt.id), summary: { kind: receipt.kind, number: receipt.number } };
    return res.json({ success: true, receipt });
  } catch (error) {
    console.error("Receipt lookup failed:", error?.message || error);
    return res.status(500).json({ code: "ERROR", message: "La recherche du reçu a échoué" });
  }
});

module.exports = router;
