const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const Entry = require("../models/Entry");
const User = require("../models/User");
const authMiddleware = require("../middleware/auth");
const { rateLimit } = require("express-rate-limit");
const { requireAction, requireCashDesk, requirePageAccess } = require("../utils/accessPolicy");
const receipts = require("../utils/entryReceipts");
const { ENTRY_SUMMARY, amountTotals, dailyTotals } = require("../utils/recordTotals");
const { round2 } = require("../utils/profitPipeline");
const { enqueueNotification } = require("../utils/notifications/service");
const { limitHistoryToToday, limitRecordToToday } = require("../utils/historyScope");
const { requestKeyOf, withoutRequestKey } = require("../utils/requestKey");
const { RATE_CHANGED, usesCurrentRate } = require("../utils/currentRate");
const { normalizeAmountSnapshot } = require("../utils/salePricing");
const { UNSUPPORTED_PAYMENT_METHOD, salePaymentMethod } = require("../utils/paymentMethods");
const { EXTERNAL_ENTRY_MATCH, isCarryForward } = require("../utils/entryClassification");
const {
  buildTimeframeFilter: buildBusinessTimeframeFilter,
  paginationMetadata,
  parsePagination,
} = require("../utils/queryHelpers");

// ==================== TIME FRAME HELPER FUNCTIONS ====================

/**
 * Build date range filter based on timeframe parameters
 * Follows priority: custom range > specific day > month > year > today
 * @param {Object} query - Request query parameters
 * @returns {Object} MongoDB date filter { createdAt: { $gte, $lte } }
 */
function buildTimeframeFilter(query) {
  return buildBusinessTimeframeFilter(query);
}

/**
 * Get human-readable timeframe description
 */
function getTimeframeDescription(query) {
  const { from, to, date, year, month } = query;
  
  if (from || to) {
    return `Custom range: ${from || 'Beginning'} to ${to || 'Now'}`;
  }
  if (date) {
    return `Day: ${date}`;
  }
  if (year && month) {
    return `Month: ${year}-${String(month).padStart(2, '0')}`;
  }
  if (year) {
    return `Year: ${year}`;
  }
  return 'Today (default)';
}

// Opening cash is posted by the cash closing and tied to it: it is corrected
// there, through an audited adjustment, never edited or deleted here.
function refuseSystemEntry(res) {
  res.locals.audit = { summary: { reason: "system_entry" } };
  return res.status(409).json({
    code: "SYSTEM_ENTRY",
    error: "Le report de caisse est généré par la clôture de caisse et ne peut pas être modifié ici.",
  });
}

// Keep only the known sender fields as trimmed strings
function normalizeReceivedFrom(receivedFrom) {
  const value = receivedFrom && typeof receivedFrom === "object" ? receivedFrom : {};
  const text = (field) => (typeof field === "string" ? field.trim() : "");
  return {
    name: text(value.name),
    phone: text(value.phone),
    email: text(value.email),
  };
}

// ==================== MAIN ENTRIES ENDPOINT (TIME FRAME PAGINATION) ====================

/** 
 * GET /api/entries
 * Timeframe-based pagination (no numeric pagination)
 * Priority: custom range > specific day > month > year > today (default)
 */
router.get("/", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitHistoryToToday, async (req, res) => {
  try {
    const { 
      category,
      source,
      status,
      search,
      createdBy
    } = req.query;
    
    // The starting cash of a day is no entry: this list never holds it.
    const filter = { ...EXTERNAL_ENTRY_MATCH };
    
    // 1. Apply timeframe filter (priority order handled in buildTimeframeFilter)
    try {
      const timeframeFilter = buildTimeframeFilter(req.query);
      Object.assign(filter, timeframeFilter);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD for dates, YYYY for year, MM for month (01-12)"
      });
    }
    
    // 2. Apply status filter if provided, otherwise use default
    if (status) {
      if (status === 'all') {
        // Include all statuses
        filter.status = { $in: ["active", "deleted", "reversed"] };
      } else if (["active", "deleted"].includes(status)) {
        filter.status = status;
      } else {
        return res.status(400).json({ error: "Invalid status. Use 'active', 'deleted', or 'all'" });
      }
    } else {
      // Default: include only active entries
      filter.status = "active";
    }
    
    // Those modified since their recording, on every page.
    if (req.query.edited === "1") filter["editHistory.0"] = { $exists: true };

    // 3. Apply category filter if provided
    if (category) {
      filter.category = category;
    }
    
    // 4. Apply source filter if provided
    if (source) {
      filter.source = source;
    }
    
    // 5. Apply createdBy filter if provided
    if (createdBy) {
      if (!mongoose.isValidObjectId(createdBy)) return res.status(400).json({ error: "Invalid creator ID" });
      filter.createdBy = new mongoose.Types.ObjectId(createdBy);
    }
    
    // 6. Apply search filter if provided
    if (search) {
      const searchText = String(search).trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const creators = await User.find({ username: { $regex: searchText, $options: "i" } }).select("_id").lean();
      filter.$or = [
        { entryId: { $regex: searchText, $options: "i" } },
        { source: { $regex: searchText, $options: "i" } },
        { category: { $regex: searchText, $options: "i" } },
        { description: { $regex: searchText, $options: "i" } },
        { "receivedFrom.name": { $regex: searchText, $options: "i" } },
        { "receivedFrom.phone": { $regex: searchText, $options: "i" } },
        { createdBy: { $in: creators.map(user => user._id) } },
      ];
    }

    const { page, limit, skip } = parsePagination(req.query);
    const [entries, total, summaryResult] = await Promise.all([
      Entry.find(filter)
        .populate("createdBy", "username email")
        .populate("updatedBy", "username")
        .select("-__v")
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Entry.countDocuments(filter),
      Entry.aggregate([
        { $match: filter },
        ENTRY_SUMMARY,
      ]),
    ]);

    // Generate timeframe metadata
    const timeframeDescription = getTimeframeDescription(req.query);
    const timeframeFilter = buildTimeframeFilter(req.query);

    const facet = summaryResult[0] || {};
    const totals = {
      ...(facet.totals?.[0] || {
      activeCount: 0,
      activeAmount: 0,
      deletedCount: 0,
      deletedAmount: 0,
      }),
      paymentMethods: Object.fromEntries((facet.paymentMethods || []).map((item) => [item._id, { count: item.count, amount: item.amount }])),
      categories: Object.fromEntries((facet.categories || []).map((item) => [item._id, { count: item.count, amount: item.amount }])),
      sources: Object.fromEntries((facet.sources || []).map((item) => [item._id, { count: item.count, amount: item.amount }])),
    };

    // Prepare response with timeframe metadata
    const response = {
      success: true,
      data: entries,
      pagination: paginationMetadata(page, limit, total),
      timeframe: {
        description: timeframeDescription,
        start: timeframeFilter.createdAt.$gte.toISOString(),
        end: timeframeFilter.createdAt.$lte.toISOString(),
        query: {
          from: req.query.from || null,
          to: req.query.to || null,
          date: req.query.date || null,
          year: req.query.year || null,
          month: req.query.month || null
        }
      },
      summary: {
        totalRecords: total,
        // Deleted and replaced entries are listed, never counted.
        totalAmount: round2(totals.activeAmount),
        active: {
          count: totals.activeCount,
          amount: round2(totals.activeAmount)
        },
        deleted: {
          count: totals.deletedCount,
          amount: round2(totals.deletedAmount)
        },
        categories: totals.categories,
        sources: totals.sources,
        paymentMethods: totals.paymentMethods
      },
      filtersApplied: {
        status: status || 'default (active only)',
        category: category || 'none',
        source: source || 'none',
        createdBy: createdBy || 'none',
        search: search || 'none'
      },
      // Performance warning for large datasets
      performanceNote: total > 1000 
        ? `Large dataset (${total} records). Consider using a more specific timeframe.`
        : null
    };

    res.json(response);
    
  } catch (error) {
    console.error("Error fetching entries with timeframe pagination:", error);
    
    // Handle specific error types
    if (error.message.includes("Invalid date format") || 
        error.message.includes("Invalid year") || 
        error.message.includes("Invalid month")) {
      return res.status(400).json({ 
        error: error.message,
        validFormats: {
          date: "YYYY-MM-DD (e.g., 2024-12-25)",
          month: "year=YYYY&month=MM (e.g., year=2024&month=12)",
          year: "year=YYYY (e.g., year=2024)",
          customRange: "from=YYYY-MM-DD&to=YYYY-MM-DD"
        }
      });
    }
    
    res.status(500).json({ 
      error: "Failed to fetch entries",
      suggestion: "Check your query parameters and try again"
    });
  }
});

// ==================== ALL OTHER ROUTES ====================

/** ---------- CREATE ENTRY (Everyone can create) ---------- */
router.post("/", authMiddleware, requirePageAccess("/entry"), async (req, res) => {
  try {
    const { 
      amount, 
      source, 
      paymentMethod, 
      category, 
      description,
      receivedFrom 
    } = req.body;

    // Validation (like your sale validation)
    if (!amount || amount <= 0) {
      return res.status(400).json({ 
        error: "Amount is required and must be positive" 
      });
    }
    if (typeof source !== "string" || !source.trim()) {
      return res.status(400).json({ 
        error: "Source is required" 
      });
    }
    if (typeof category !== "string" || !category.trim()) {
      return res.status(400).json({
        error: "Category is required"
      });
    }
    const sender = normalizeReceivedFrom(receivedFrom);
    if (!sender.name || !sender.phone) {
      return res.status(400).json({
        error: "Sender name and phone are required"
      });
    }

    const normalizedPM = salePaymentMethod(paymentMethod);
    if (!normalizedPM) return res.status(400).json(UNSUPPORTED_PAYMENT_METHOD);
    let amountSnapshot;
    try {
      amountSnapshot = normalizeAmountSnapshot(req.body);
    } catch (snapshotError) {
      return res.status(400).json({ error: snapshotError.message });
    }

    // Generate unique entry ID (like your saleId)
    const entryId = `ENTRY-${Date.now()}-${Math.random()
      .toString(36)
      .substr(2, 5)
      .toUpperCase()}`;

    const entryData = {
      entryId,
      ...amountSnapshot,
      source: source.trim(),
      paymentMethod: normalizedPM,
      category: category.trim(),
      description: typeof description === "string" ? description.trim() : "",
      receivedFrom: sender,
      createdBy: req.user.userId
    };
    // The answer carries the code of the two papers, printed at once.
    const answer = (entry, code) => ({ ...withoutRequestKey(entry), receiptToken: code });
    const again = async (entry) => answer(entry, (await receipts.codeOf(entry._id).catch(() => null))?.code ?? null);

    const requestKey = requestKeyOf(req);
    // An answer lost on the way: the money received is recorded once.
    const recorded = () => Entry.findOne({ createdBy: entryData.createdBy, requestKey });
    const previous = requestKey ? await recorded() : null;
    if (previous) return res.status(200).json(await again(previous));

    if (!(await usesCurrentRate(amountSnapshot.exchangeRate))) return res.status(409).json(RATE_CHANGED);

    const { code, reception } = receipts.newReception();
    let savedEntry;
    try {
      savedEntry = await new Entry({ ...entryData, reception, ...(requestKey ? { requestKey } : {}) }).save();
    } catch (saveError) {
      const winner = saveError?.code === 11000 && requestKey ? await recorded() : null;
      if (!winner) throw saveError;
      return res.status(200).json(await again(winner));
    }

    return res.status(201).json(answer(savedEntry, code));
  } catch (error) {
    if (error?.status === 400) return res.status(400).json({ error: error.message });
    console.error("Error creating entry:", error);
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map((e) => e.message);
      return res.status(400).json({ error: errors.join(", ") });
    }
    return res.status(500).json({ error: "Failed to create entry" });
  }
});

/** ---------- ENTRY RECEIPT: TWO PAPERS, ONE SCAN ---------- */
function receiptFailure(res, error) {
  if (error instanceof receipts.EntryReceiptError) {
    const { resourceId, ...extra } = error.extra;
    res.locals.audit = { ...(resourceId ? { resourceId } : {}), summary: { refused: error.code } };
    return res.status(error.status).json({ code: error.code, error: error.message, message: error.message, ...extra });
  }
  if (error?.name === "CastError") return res.status(400).json({ error: "Invalid entry ID" });
  if (error?.status === 400) return res.status(400).json({ code: "INVALID_KEY", error: error.message, message: error.message });
  console.error("Entry receipt error:", error?.name || "Error");
  return res.status(500).json({ error: "Échec de l'opération sur le reçu", message: "Échec de l'opération sur le reçu" });
}

const receptionScanLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  message: { code: "TOO_MANY_ATTEMPTS", message: "Too many requests. Please try again later." },
});

// The cashier supervisor scans one of the papers: the money is in the caisse.
router.post("/reception/scan", authMiddleware, requireAction("/payment-approval", "expenses"), requireCashDesk, receptionScanLimiter, async (req, res) => {
  try {
    const entry = await receipts.confirmReception(req.user, req.body?.token, requestKeyOf(req));
    res.locals.audit = { resourceId: String(entry._id), summary: { entryId: entry.entryId } };
    res.json({ success: true, entry: receipts.publicEntry(entry), receivedAt: entry.reception.receivedAt, receivedByName: entry.reception.receivedByName });
  } catch (error) {
    receiptFailure(res, error);
  }
});

// Another copy, from the history. The code stays the same: one scan, whatever the copies.
router.post("/:id/receipt", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitRecordToToday(Entry), async (req, res) => {
  try {
    const { entry, code } = await receipts.codeOf(req.params.id);
    res.locals.audit = { resourceId: String(entry._id), summary: { entryId: entry.entryId } };
    res.set("Cache-Control", "no-store");
    res.json({ success: true, receiptToken: code });
  } catch (error) {
    receiptFailure(res, error);
  }
});

/** ---------- GET ENTRY BY ID ---------- */
router.get("/:id", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitRecordToToday(Entry), async (req, res) => {
  try {
    const entryId = req.params.id;
    
    const entry = await Entry.findById(entryId)
      .populate("createdBy", "username email")
      .populate("updatedBy", "username")
      .populate("editHistory.editedBy", "username email");

    if (!entry) {
      return res.status(404).json({ error: "Entry not found" });
    }

    res.json(entry);
  } catch (error) {
    console.error("Error fetching entry:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid entry ID" });
    }
    res.status(500).json({ error: "Failed to fetch entry" });
  }
});

/** ---------- EDIT ENTRY (Admin only) ---------- */
router.put("/:id", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitRecordToToday(Entry), async (req, res) => {
  try {
    // Check if user is admin
    if (req.user.role !== "admin") {
      return res.status(403).json({ 
        error: "Access denied. Only administrators can edit entries." 
      });
    }

    const { id } = req.params;
    const { 
      amount, 
      source, 
      paymentMethod, 
      category, 
      description,
      receivedFrom,
      reason 
    } = req.body;

    // Validate required fields for edit
    if (!amount || amount <= 0) {
      return res.status(400).json({ 
        error: "Amount is required and must be positive" 
      });
    }
    if (typeof source !== "string" || !source.trim()) {
      return res.status(400).json({ 
        error: "Source is required" 
      });
    }
    if (typeof category !== "string" || !category.trim()) {
      return res.status(400).json({ 
        error: "Category is required" 
      });
    }
    if (typeof reason !== "string" || !reason.trim()) {
      return res.status(400).json({ 
        error: "Reason for editing is required" 
      });
    }

    // Find the original entry
    const originalEntry = await Entry.findById(id);
    if (!originalEntry) {
      return res.status(404).json({ error: "Entry not found" });
    }

    if (isCarryForward(originalEntry)) return refuseSystemEntry(res);

    // Prevent editing deleted entries
    if (originalEntry.status === "deleted") {
      return res.status(400).json({ 
        error: "Cannot edit a deleted entry" 
      });
    }

    const normalizedPM = salePaymentMethod(paymentMethod, originalEntry.paymentMethod);
    if (!normalizedPM) return res.status(400).json(UNSUPPORTED_PAYMENT_METHOD);
    const entryAmount = parseFloat(amount);
    let amountSnapshot;
    try {
      const hasExplicitSnapshot = Boolean(req.body.enteredCurrency);
      const amountChanged = Number(originalEntry.amount) !== entryAmount;
      amountSnapshot = hasExplicitSnapshot || amountChanged
        ? normalizeAmountSnapshot(req.body)
        : {
            amount: originalEntry.amount,
            enteredAmount: originalEntry.enteredAmount ?? originalEntry.amount,
            enteredCurrency: originalEntry.enteredCurrency ?? "USD",
            amountUSD: originalEntry.amountUSD ?? originalEntry.amount,
            amountFC: originalEntry.amountFC,
            exchangeRate: originalEntry.exchangeRate,
          };
    } catch (pricingError) {
      return res.status(400).json({ error: pricingError.message });
    }

    // Track changes for audit
    const changes = new Map();
    
    if (originalEntry.amount !== amountSnapshot.amount) {
      changes.set('amount', { 
        from: originalEntry.amount, 
        to: amountSnapshot.amount
      });
    }
    for (const field of ["enteredAmount", "enteredCurrency", "amountUSD", "amountFC", "exchangeRate"]) {
      if (originalEntry[field] !== amountSnapshot[field]) {
        changes.set(field, { from: originalEntry[field], to: amountSnapshot[field] });
      }
    }
    if (originalEntry.source !== source) {
      changes.set('source', { 
        from: originalEntry.source, 
        to: source 
      });
    }
    if (originalEntry.paymentMethod !== normalizedPM) {
      changes.set('paymentMethod', { 
        from: originalEntry.paymentMethod, 
        to: normalizedPM 
      });
    }
    if (originalEntry.category !== category) {
      changes.set('category', { 
        from: originalEntry.category, 
        to: category 
      });
    }
    if (originalEntry.description !== description) {
      changes.set('description', { 
        from: originalEntry.description, 
        to: description 
      });
    }
    if (JSON.stringify(originalEntry.receivedFrom) !== JSON.stringify(receivedFrom)) {
      changes.set('receivedFrom', { 
        from: originalEntry.receivedFrom, 
        to: receivedFrom 
      });
    }

    // Check if there are actual changes
    if (changes.size === 0) {
      return res.status(400).json({ 
        error: "No changes detected" 
      });
    }

    const updatedEntry = await Entry.findByIdAndUpdate(
      id,
      {
        ...amountSnapshot,
        source: source.trim(),
        paymentMethod: normalizedPM,
        category: category.trim(),
        description: description ? description.trim() : "",
        receivedFrom: receivedFrom || {},
        updatedBy: req.user.userId,
        $push: {
          editHistory: {
            editedBy: req.user.userId,
            editedAt: new Date(),
            changes: Object.fromEntries(changes),
            reason: reason.trim()
          }
        }
      },
      { returnDocument: "after", runValidators: true }
    ).populate("createdBy", "username")
     .populate("updatedBy", "username")
     .populate("editHistory.editedBy", "username");

    if (updatedEntry) {
      await receipts.replaceAfterEdit(id, [...changes.keys()]);
      void enqueueNotification("cash.entry_corrected", {
        resourceId: updatedEntry._id,
        occurrence: String(new Date(updatedEntry.updatedAt || Date.now()).getTime()),
        params: { entryId: updatedEntry.entryId, actor: req.user.username },
        actor: req.user._id,
      });
    }
    res.json({
      message: "Entry updated successfully",
      entry: updatedEntry
    });
  } catch (error) {
    console.error("Error editing entry:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid entry ID" });
    }
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map((e) => e.message);
      return res.status(400).json({ error: errors.join(", ") });
    }
    res.status(500).json({ error: "Failed to edit entry" });
  }
});

/** ---------- DELETE ENTRY (Admin only - soft delete) ---------- */
router.delete("/:id", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitRecordToToday(Entry), async (req, res) => {
  try {
    // Check if user is admin
    if (req.user.role !== "admin") {
      return res.status(403).json({ 
        error: "Access denied. Only administrators can delete entries." 
      });
    }

    const entry = await Entry.findById(req.params.id);
    
    if (!entry) {
      return res.status(404).json({ error: "Entry not found" });
    }

    if (isCarryForward(entry)) return refuseSystemEntry(res);

    if (entry.status === "deleted") {
      return res.status(400).json({ error: "Entry is already deleted" });
    }

    // Soft delete
    const deletedEntry = await Entry.findByIdAndUpdate(
      req.params.id,
      {
        status: "deleted",
        deletedBy: req.user.userId,
        deletedAt: new Date()
      },
      { returnDocument: "after" }
    );

    if (deletedEntry) {
      void enqueueNotification("cash.entry_deleted", {
        resourceId: deletedEntry._id,
        occurrence: String(new Date(deletedEntry.deletedAt || Date.now()).getTime()),
        params: { entryId: deletedEntry.entryId, actor: req.user.username },
        actor: req.user._id,
      });
    }
    res.json({ 
      message: "Entry deleted successfully", 
      entry: deletedEntry 
    });
  } catch (error) {
    console.error("Error deleting entry:", error);
    
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid entry ID" });
    }
    
    res.status(500).json({ error: "Failed to delete entry" });
  }
});

/** ---------- RESTORE ENTRY (Admin only) ---------- */
router.patch("/:id/restore", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitRecordToToday(Entry), async (req, res) => {
  try {
    // Check if user is admin
    if (req.user.role !== "admin") {
      return res.status(403).json({ 
        error: "Access denied. Only administrators can restore entries." 
      });
    }

    const entry = await Entry.findById(req.params.id);
    
    if (!entry) {
      return res.status(404).json({ error: "Entry not found" });
    }

    if (isCarryForward(entry)) return refuseSystemEntry(res);

    if (entry.status !== "deleted") {
      return res.status(400).json({ error: "Entry is not deleted" });
    }

    const restoredEntry = await Entry.findByIdAndUpdate(
      req.params.id,
      {
        status: "active",
        deletedBy: null,
        deletedAt: null,
        updatedBy: req.user.userId
      },
      { returnDocument: "after" }
    );

    if (restoredEntry) {
      void enqueueNotification("cash.entry_restored", {
        resourceId: restoredEntry._id,
        occurrence: String(Date.now()),
        params: { entryId: restoredEntry.entryId, actor: req.user.username },
        actor: req.user._id,
      });
    }
    res.json({ 
      message: "Entry restored successfully", 
      entry: restoredEntry 
    });
  } catch (error) {
    console.error("Error restoring entry:", error);
    
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid entry ID" });
    }
    
    res.status(500).json({ error: "Failed to restore entry" });
  }
});

/** ---------- DAILY ENTRY STATS (like your sales stats) ---------- */
router.get("/stats/daily", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitHistoryToToday, async (req, res) => {
  try {
    const { date } = req.query;
    const { createdAt } = buildTimeframeFilter({ date });
    const startOfDay = createdAt.$gte;
    const endOfDay = createdAt.$lte;

    const match = { createdAt: { $gte: startOfDay, $lte: endOfDay }, status: "active", ...EXTERNAL_ENTRY_MATCH };
    const [[facet = {}], entries] = await Promise.all([
      Entry.aggregate([{ $match: match }, ENTRY_SUMMARY]),
      Entry.find(match).populate("createdBy", "username email").sort({ createdAt: -1 }).lean(),
    ]);
    const amountsBy = (rows) => Object.fromEntries((rows || []).map((row) => [row._id, round2(row.amount)]));
    const categoryBreakdown = amountsBy(facet.categories);
    const paymentMethodBreakdown = amountsBy(facet.paymentMethods);

    res.json({
      date: new Date(startOfDay.getTime() + 2 * 60 * 60 * 1000).toISOString().split("T")[0],
      totalEntries: facet.totals?.[0]?.activeCount || 0,
      totalAmount: round2(facet.totals?.[0]?.activeAmount),
      categoryBreakdown,
      paymentMethodBreakdown,
      entries,
    });
  } catch (error) {
    console.error("Error fetching daily entry stats:", error);
    if (/Invalid date/.test(error.message)) return res.status(400).json({ error: error.message });
    res.status(500).json({ error: "Failed to fetch daily statistics" });
  }
});

/** ---------- GET ENTRY STATISTICS WITH TIMEFRAME FILTERING ---------- */
router.get("/stats/summary", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitHistoryToToday, async (req, res) => {
  try {
    // Build timeframe filter
    let timeframeFilter;
    try {
      timeframeFilter = buildTimeframeFilter(req.query);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD"
      });
    }

    // Add status filter (active only for stats)
    Object.assign(timeframeFilter, { status: "active" }, EXTERNAL_ENTRY_MATCH);

    const stats = await Entry.aggregate([
      { $match: timeframeFilter },
      {
        $group: {
          _id: null,
          totalEntries: { $sum: 1 },
          totalAmount: { $sum: "$amount" },
          avgAmount: { $avg: "$amount" },
          maxAmount: { $max: "$amount" },
          minAmount: { $min: "$amount" }
        }
      }
    ]);

    const categoryStats = await Entry.aggregate([
      { $match: timeframeFilter },
      {
        $group: {
          _id: "$category",
          count: { $sum: 1 },
          totalAmount: { $sum: "$amount" },
          avgAmount: { $avg: "$amount" }
        }
      },
      { $sort: { totalAmount: -1 } }
    ]);

    const sourceStats = await Entry.aggregate([
      { $match: timeframeFilter },
      {
        $group: {
          _id: "$source",
          count: { $sum: 1 },
          totalAmount: { $sum: "$amount" },
          avgAmount: { $avg: "$amount" }
        }
      },
      { $sort: { totalAmount: -1 } }
    ]);

    const paymentMethodStats = await Entry.aggregate([
      { $match: timeframeFilter },
      {
        $group: {
          _id: "$paymentMethod",
          count: { $sum: 1 },
          totalAmount: { $sum: "$amount" },
          avgAmount: { $avg: "$amount" }
        }
      },
      { $sort: { totalAmount: -1 } }
    ]);

    const dailyBreakdown = await Entry.aggregate(dailyTotals(timeframeFilter));

    // Get top entries
    const topEntries = await Entry.find(timeframeFilter)
      .populate("createdBy", "username email")
      .sort({ amount: -1 })
      .limit(10)
      .select('entryId source amount category paymentMethod createdAt')
      .lean();

    // Get most frequent sources
    const frequentSources = await Entry.aggregate([
      { $match: timeframeFilter },
      {
        $group: {
          _id: "$source",
          count: { $sum: 1 },
          totalAmount: { $sum: "$amount" },
          avgAmount: { $avg: "$amount" }
        }
      },
      { $sort: { count: -1 } },
      { $limit: 10 }
    ]);

    res.json({
      timeframe: {
        description: getTimeframeDescription(req.query),
        start: timeframeFilter.createdAt.$gte,
        end: timeframeFilter.createdAt.$lte
      },
      totals: stats[0] || { 
        totalEntries: 0, 
        totalAmount: 0, 
        avgAmount: 0,
        maxAmount: 0,
        minAmount: 0
      },
      categories: categoryStats,
      sources: sourceStats,
      paymentMethods: paymentMethodStats,
      dailyBreakdown,
      topEntries: topEntries,
      frequentSources: frequentSources
    });
  } catch (error) {
    console.error("Error fetching entry statistics:", error);
    res.status(500).json({ error: "Failed to fetch entry statistics" });
  }
});

/** ---------- GET ENTRIES BY CATEGORY WITH TIMEFRAME ---------- */
router.get("/category/:category", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitHistoryToToday, async (req, res) => {
  try {
    const { category } = req.params;
    
    // Build timeframe filter
    let timeframeFilter;
    try {
      timeframeFilter = buildTimeframeFilter(req.query);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD"
      });
    }

    // Add category filter
    timeframeFilter.category = category;
    Object.assign(timeframeFilter, { status: "active" }, EXTERNAL_ENTRY_MATCH);

    const entries = await Entry.find(timeframeFilter)
      .populate("createdBy", "username email")
      .sort({ createdAt: -1 })
      .lean();

    const totals = await amountTotals(Entry, timeframeFilter);

    res.json({
      success: true,
      category: category,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        count: entries.length,
        totalAmount: totals.totalAmount,
        averageAmount: totals.averageAmount
      },
      entries: entries
    });
  } catch (error) {
    console.error("Error fetching entries by category:", error);
    res.status(500).json({ error: "Failed to fetch entries by category" });
  }
});

/** ---------- GET ENTRIES BY SOURCE WITH TIMEFRAME ---------- */
router.get("/source/:source", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitHistoryToToday, async (req, res) => {
  try {
    const { source } = req.params;
    
    // Build timeframe filter
    let timeframeFilter;
    try {
      timeframeFilter = buildTimeframeFilter(req.query);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD"
      });
    }

    // Add source filter
    timeframeFilter.source = source;
    Object.assign(timeframeFilter, { status: "active" }, EXTERNAL_ENTRY_MATCH);

    const entries = await Entry.find(timeframeFilter)
      .populate("createdBy", "username email")
      .sort({ createdAt: -1 })
      .lean();

    const totals = await amountTotals(Entry, timeframeFilter);

    res.json({
      success: true,
      source: source,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        count: entries.length,
        totalAmount: totals.totalAmount,
        averageAmount: totals.averageAmount
      },
      entries: entries
    });
  } catch (error) {
    console.error("Error fetching entries by source:", error);
    res.status(500).json({ error: "Failed to fetch entries by source" });
  }
});

/** ---------- GET ENTRIES BY PAYMENT METHOD WITH TIMEFRAME ---------- */
router.get("/payment/:method", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitHistoryToToday, async (req, res) => {
  try {
    const { method } = req.params;
    
    // Build timeframe filter
    let timeframeFilter;
    try {
      timeframeFilter = buildTimeframeFilter(req.query);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD"
      });
    }

    // Add payment method filter
    timeframeFilter.paymentMethod = method;
    Object.assign(timeframeFilter, { status: "active" }, EXTERNAL_ENTRY_MATCH);

    const entries = await Entry.find(timeframeFilter)
      .populate("createdBy", "username email")
      .sort({ createdAt: -1 })
      .lean();

    const totals = await amountTotals(Entry, timeframeFilter);

    res.json({
      success: true,
      paymentMethod: method,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        count: entries.length,
        totalAmount: totals.totalAmount,
        averageAmount: totals.averageAmount
      },
      entries: entries
    });
  } catch (error) {
    console.error("Error fetching entries by payment method:", error);
    res.status(500).json({ error: "Failed to fetch entries by payment method" });
  }
});

/** ---------- GET USER'S ENTRIES WITH TIMEFRAME ---------- */
router.get("/user/me", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitHistoryToToday, async (req, res) => {
  try {
    // Build timeframe filter
    let timeframeFilter;
    try {
      timeframeFilter = buildTimeframeFilter(req.query);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD"
      });
    }

    // Add user filter
    timeframeFilter.createdBy = new mongoose.Types.ObjectId(String(req.user.userId));
    Object.assign(timeframeFilter, { status: "active" }, EXTERNAL_ENTRY_MATCH);

    const entries = await Entry.find(timeframeFilter)
      .populate("createdBy", "username email")
      .sort({ createdAt: -1 })
      .lean();

    const totals = await amountTotals(Entry, timeframeFilter);

    res.json({
      success: true,
      userId: req.user.userId,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        count: entries.length,
        totalAmount: totals.totalAmount,
        averageAmount: totals.averageAmount
      },
      entries: entries
    });
  } catch (error) {
    console.error("Error fetching user's entries:", error);
    res.status(500).json({ error: "Failed to fetch user's entries" });
  }
});

/** ---------- GET USER PERMISSIONS ---------- */
router.get("/permissions/me", authMiddleware, requirePageAccess("/entry", "/entryhistory"), async (req, res) => {
  try {
    const permissions = {
      canCreate: true, // Everyone can create entries
      canEdit: req.user.role === "admin",
      canDelete: req.user.role === "admin",
      canRestore: req.user.role === "admin",
      role: req.user.role,
      userId: req.user.userId,
      userName: req.user.username || req.user.email || "User"
    };

    res.json(permissions);
  } catch (error) {
    console.error("Error fetching user permissions:", error);
    res.status(500).json({ error: "Failed to fetch user permissions" });
  }
});

/** ---------- GET ENTRIES HISTORY/AUDIT LOG ---------- */
router.get("/:id/history", authMiddleware, requirePageAccess("/entry", "/entryhistory"), limitRecordToToday(Entry), async (req, res) => {
  try {
    const entry = await Entry.findById(req.params.id)
      .populate("editHistory.editedBy", "username email");

    if (!entry) {
      return res.status(404).json({ error: "Entry not found" });
    }

    res.json({
      entryId: entry.entryId,
      currentStatus: entry.status,
      history: entry.editHistory || []
    });
  } catch (error) {
    console.error("Error fetching entry history:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid entry ID" });
    }
    res.status(500).json({ error: "Failed to fetch entry history" });
  }
});

module.exports = router;
