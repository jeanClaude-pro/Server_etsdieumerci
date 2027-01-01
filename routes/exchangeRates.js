const express = require("express");
const router = express.Router();
const { enqueueNotification } = require("../utils/notifications/service");
const ExchangeRate = require("../models/ExchangeRate");
const authMiddleware = require("../middleware/auth");
const once = require("../middleware/once");
const { requireAdminApproval } = require("../utils/changeRequests");
const { canAccessPage, canDo } = require("../utils/accessPolicy");
const { buildTimeframeFilter, paginationMetadata, parsePagination } = require("../utils/queryHelpers");

// ==================== ADMINISTRATOR APPROVAL ====================
// Whoever has the "propose" action may propose a new rate, a correction or a deactivation; the rate
// in force only changes once an administrator approves it.
const RATE_PAGES = ["/rate"];
const canProposeRate = (user) => canDo(user, "/rate", "propose");
const validRate = (value) => Number.isFinite(Number(value)) && Number(value) > 0;
const rateView = (rate) => (rate ? { rate: rate.rate, notes: rate.notes || "", isActive: rate.isActive !== false } : null);

const rateApproval = {
  create: {
    resourceType: "exchangeRate",
    pages: RATE_PAGES,
    async prepare(req) {
      if (!canProposeRate(req.user)) return { status: 403, error: "Only admins and managers can set exchange rates" };
      const { rate, notes } = req.body || {};
      if (!validRate(rate)) return { status: 400, error: "Valid exchange rate is required" };
      const current = await ExchangeRate.findOne({ isActive: true }).sort({ effectiveFrom: -1 }).lean();
      return {
        reference: String(Number(rate)),
        before: rateView(current),
        after: { rate: Number(rate), notes: String(notes || "").slice(0, 500), isActive: true },
        reason: notes,
      };
    },
  },
  update: {
    resourceType: "exchangeRate",
    pages: RATE_PAGES,
    async prepare(req) {
      if (!canProposeRate(req.user)) return { status: 403, error: "Only admins and managers can update exchange rates" };
      const { rate, notes } = req.body || {};
      if (rate !== undefined && rate !== null && rate !== "" && !validRate(rate)) {
        return { status: 400, error: "Valid exchange rate is required" };
      }
      const existing = await ExchangeRate.findById(req.params.id).lean();
      if (!existing) return { status: 404, error: "Exchange rate not found" };
      return {
        resourceId: existing._id,
        reference: String(existing.rate),
        before: rateView(existing),
        after: { rate: rate ? Number(rate) : existing.rate, notes: notes !== undefined ? String(notes).slice(0, 500) : existing.notes || "", isActive: existing.isActive !== false },
        reason: notes,
      };
    },
  },
  deactivate: {
    resourceType: "exchangeRate",
    pages: RATE_PAGES,
    async prepare(req) {
      if (!canProposeRate(req.user)) return { status: 403, error: "Only admins and managers can deactivate exchange rates" };
      const existing = await ExchangeRate.findById(req.params.id).lean();
      if (!existing) return { status: 404, error: "Exchange rate not found" };
      if (!existing.isActive) return { status: 400, error: "Exchange rate is already inactive" };
      return { resourceId: existing._id, reference: String(existing.rate), before: rateView(existing), after: { ...rateView(existing), isActive: false } };
    },
  },
};

// GET current active exchange rate
router.get("/current", authMiddleware, async (req, res) => {
  try {
    const currentRate = await ExchangeRate.getCurrentRate();
    
    if (!currentRate) {
      return res.status(404).json({ 
        error: "No active exchange rate found" 
      });
    }

    res.json({
      rate: currentRate.rate,
      effectiveFrom: currentRate.effectiveFrom,
      lastUpdated: currentRate.updatedAt,
      notes: currentRate.notes
    });
  } catch (error) {
    console.error("Error fetching current exchange rate:", error);
    res.status(500).json({ error: "Failed to fetch exchange rate" });
  }
});

// GET exchange rate history
router.get("/history", authMiddleware, async (req, res) => {
  try {
    if (!canAccessPage(req.user, "/rate")) {
      return res.status(403).json({ 
        error: "Only admins and managers can view rate history" 
      });
    }

    // The rates set during a period (from/to, date, year, month); all of them without one.
    let filter;
    try {
      filter = buildTimeframeFilter(req.query, "effectiveFrom", false);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    const { page, limit, skip } = parsePagination(req.query, 50, 200);
    const [history, total] = await Promise.all([
      ExchangeRate.find(filter).sort({ effectiveFrom: -1, _id: -1 }).skip(skip).limit(limit).populate("createdBy", "username email").lean(),
      ExchangeRate.countDocuments(filter),
    ]);

    res.json({ history, total, pagination: paginationMetadata(page, limit, total) });
  } catch (error) {
    console.error("Error fetching exchange rate history:", error);
    res.status(500).json({ error: "Failed to fetch rate history" });
  }
});

// CREATE new exchange rate (Admin only)
router.post("/", authMiddleware, once("rate.create"), ...requireAdminApproval("rate.create", rateApproval.create, async (req, res) => {
  try {
    if (!canProposeRate(req.user)) {
      return res.status(403).json({ 
        error: "Only admins and managers can set exchange rates" 
      });
    }

    const { rate, effectiveFrom, notes } = req.body;

    // Validate required fields
    if (!rate || rate <= 0) {
      return res.status(400).json({ 
        error: "Valid exchange rate is required" 
      });
    }

    const startsAt = effectiveFrom ? new Date(effectiveFrom) : new Date();
    if (!validRate(rate) || Number.isNaN(startsAt.getTime())) {
      return res.status(400).json({ error: "Valid exchange rate is required" });
    }

    const previous = await ExchangeRate.findOne({ isActive: true }).sort({ effectiveFrom: -1 }).lean();

    // Create new active rate
    const newRate = new ExchangeRate({
      rate: Number(rate),
      effectiveFrom: startsAt,
      createdBy: req.user.userId,
      notes: notes || ""
    });

    const savedRate = await newRate.save();
    // The former rates end only once the new one is saved: a refused or
    // interrupted change never leaves the shop without a rate.
    await ExchangeRate.updateMany(
      { isActive: true, _id: { $ne: savedRate._id } },
      { isActive: false }
    );
    res.locals.audit = {
      previousRate: previous?.rate || null,
      newRate: savedRate.rate,
      summary: { previousRate: previous?.rate || null, newRate: savedRate.rate },
    };

    void enqueueNotification("config.exchange_rate_changed", {
      resourceId: savedRate._id,
      occurrence: String(savedRate._id),
      params: { previousRate: previous?.rate ?? null, newRate: savedRate.rate, actor: req.user.username },
      actor: req.user._id,
    });

    res.status(201).json({
      message: "Exchange rate updated successfully",
      rate: savedRate
    });
  } catch (error) {
    console.error("Error creating exchange rate:", error);
    
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map(e => e.message);
      return res.status(400).json({ error: errors.join(", ") });
    }
    
    res.status(500).json({ error: "Failed to update exchange rate" });
  }
}));

// UPDATE exchange rate (Admin only)
router.put("/:id", authMiddleware, ...requireAdminApproval("rate.update", rateApproval.update, async (req, res) => {
  try {
    if (!canProposeRate(req.user)) {
      return res.status(403).json({ 
        error: "Only admins and managers can update exchange rates" 
      });
    }

    const { id } = req.params;
    const { rate, notes } = req.body;

    const existingRate = await ExchangeRate.findById(id);
    if (!existingRate) {
      return res.status(404).json({ error: "Exchange rate not found" });
    }

    // Validate rate if provided
    if (rate && rate <= 0) {
      return res.status(400).json({ 
        error: "Valid exchange rate is required" 
      });
    }

    const rateBefore = existingRate.rate;
    // Update rate
    if (rate) existingRate.rate = parseFloat(rate);
    res.locals.audit = { previousRate: rateBefore, newRate: existingRate.rate, summary: { previousRate: rateBefore, newRate: existingRate.rate } };
    if (notes !== undefined) existingRate.notes = notes;

    const rateChanged = Number(rateBefore) !== Number(existingRate.rate);
    const updatedRate = await existingRate.save();
    if (rateChanged) {
      void enqueueNotification("config.exchange_rate_changed", {
        resourceId: updatedRate._id,
        occurrence: String(new Date(updatedRate.updatedAt || Date.now()).getTime()),
        params: { previousRate: rateBefore, newRate: updatedRate.rate, actor: req.user.username },
        actor: req.user._id,
      });
    }

    res.json({
      message: "Exchange rate updated successfully",
      rate: updatedRate
    });
  } catch (error) {
    console.error("Error updating exchange rate:", error);
    
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map(e => e.message);
      return res.status(400).json({ error: errors.join(", ") });
    }
    
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid exchange rate ID" });
    }
    
    res.status(500).json({ error: "Failed to update exchange rate" });
  }
}));

// DEACTIVATE exchange rate (Admin only)
router.patch("/:id/deactivate", authMiddleware, ...requireAdminApproval("rate.deactivate", rateApproval.deactivate, async (req, res) => {
  try {
    if (!canProposeRate(req.user)) {
      return res.status(403).json({ 
        error: "Only admins and managers can deactivate exchange rates" 
      });
    }

    const { id } = req.params;

    const rate = await ExchangeRate.findById(id);
    if (!rate) {
      return res.status(404).json({ error: "Exchange rate not found" });
    }

    if (!rate.isActive) {
      return res.status(400).json({ error: "Exchange rate is already inactive" });
    }

    await rate.deactivate();

    res.json({
      message: "Exchange rate deactivated successfully",
      rate
    });
  } catch (error) {
    console.error("Error deactivating exchange rate:", error);
    
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid exchange rate ID" });
    }
    
    res.status(500).json({ error: "Failed to deactivate exchange rate" });
  }
}));

module.exports = router;
