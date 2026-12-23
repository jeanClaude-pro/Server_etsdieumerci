const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const Entry = require("../models/Entry");
const User = require("../models/User");
const authMiddleware = require("../middleware/auth");
const { requirePageAccess } = require("../utils/accessPolicy");
const { enqueueNotification } = require("../utils/notifications/service");
const { limitHistoryToToday, limitRecordToToday } = require("../utils/historyScope");
const { requestKeyOf, withoutRequestKey } = require("../utils/requestKey");
const { normalizeAmountSnapshot } = require("../utils/salePricing");
const { CARRY_FORWARD, EXTERNAL_ENTRY_MATCH, isCarryForward } = require("../utils/entryClassification");
const {
  buildTimeframeFilter: buildBusinessTimeframeFilter,
  paginationMetadata,
  parsePagination,
} = require("../utils/queryHelpers");

// ==================== TIME FRAME HELPER FUNCTIONS ====================

/**
 * Parse date string and set appropriate time boundaries
 * @param {string} dateStr - Date in YYYY-MM-DD format
 * @param {boolean} isEndDate - If true, sets to end of day (23:59:59.999)
 * @returns {Date} Parsed date object
 */
function parseDate(dateStr, isEndDate = false) {
  if (!dateStr) return null;
  
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) {
    throw new Error(`Invalid date format: ${dateStr}. Use YYYY-MM-DD format.`);
  }
  
  if (isEndDate) {
    date.setHours(23, 59, 59, 999);
  } else {
    date.setHours(0, 0, 0, 0);
  }
  
  return date;
}

/**
 * Build date range filter based on timeframe parameters
 * Follows priority: custom range > specific day > month > year > today
 * @param {Object} query - Request query parameters
 * @returns {Object} MongoDB date filter { createdAt: { $gte, $lte } }
 */
function buildTimeframeFilter(query) {
  return buildBusinessTimeframeFilter(query);
  /* legacy implementation retained below for reference during rollout */
  const { from, to, date, year, month } = query;
  
  // Priority 1: Custom date range (from and to)
  if (from || to) {
    const startDate = from ? parseDate(from, false) : new Date(0); // Beginning of time
    const endDate = to ? parseDate(to, true) : new Date(); // Current date/time
    
    if (from && to && startDate > endDate) {
      throw new Error("Start date (from) must be before or equal to end date (to)");
    }
    
    return {
      createdAt: {
        $gte: startDate,
        $lte: endDate
      }
    };
  }
  
  // Priority 2: Specific day
  if (date) {
    const dayDate = parseDate(date, false);
    const startDate = new Date(dayDate);
    const endDate = new Date(dayDate);
    endDate.setHours(23, 59, 59, 999);
    
    return {
      createdAt: {
        $gte: startDate,
        $lte: endDate
      }
    };
  }
  
  // Priority 3: Specific month
  if (year && month) {
    const yearNum = parseInt(year, 10);
    const monthNum = parseInt(month, 10) - 1; // JS months are 0-indexed
    
    if (isNaN(yearNum) || yearNum < 2000 || yearNum > 2100) {
      throw new Error(`Invalid year: ${year}. Must be between 2000-2100.`);
    }
    
    if (isNaN(monthNum) || monthNum < 0 || monthNum > 11) {
      throw new Error(`Invalid month: ${month}. Must be between 01-12.`);
    }
    
    const startDate = new Date(yearNum, monthNum, 1);
    const endDate = new Date(yearNum, monthNum + 1, 0); // Last day of month
    endDate.setHours(23, 59, 59, 999);
    
    return {
      createdAt: {
        $gte: startDate,
        $lte: endDate
      }
    };
  }
  
  // Priority 4: Full year
  if (year) {
    const yearNum = parseInt(year, 10);
    
    if (isNaN(yearNum) || yearNum < 2000 || yearNum > 2100) {
      throw new Error(`Invalid year: ${year}. Must be between 2000-2100.`);
    }
    
    const startDate = new Date(yearNum, 0, 1); // Jan 1
    const endDate = new Date(yearNum, 11, 31); // Dec 31
    endDate.setHours(23, 59, 59, 999);
    
    return {
      createdAt: {
        $gte: startDate,
        $lte: endDate
      }
    };
  }
  
  // Priority 5: Default to today
  const today = new Date();
  const startDate = new Date(today);
  startDate.setHours(0, 0, 0, 0);
  const endDate = new Date(today);
  endDate.setHours(23, 59, 59, 999);
  
  return {
    createdAt: {
      $gte: startDate,
      $lte: endDate
    }
  };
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

// Normalize payment method (same as your sales route)
function normalizePaymentMethod(pm) {
  const v = String(pm || "cash").toLowerCase();
  if (v === "cash") return "cash";
  if (v === "card") return "card";
  if (
    ["mpesa", "m-pesa", "bank", "transfer", "wire", "bank transfer"].includes(v)
  ) {
    return "transfer";
  }
  return "other";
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
    
    // Build the main filter object
    const filter = {};
    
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
        {
          $facet: {
            // New money only. The opening cash has its own line.
            totals: [{ $match: EXTERNAL_ENTRY_MATCH }, {
              $group: {
                _id: null,
                totalAmount: { $sum: "$amount" },
                activeCount: { $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] } },
                activeAmount: { $sum: { $cond: [{ $eq: ["$status", "active"] }, "$amount", 0] } },
                deletedCount: { $sum: { $cond: [{ $eq: ["$status", "deleted"] }, 1, 0] } },
                deletedAmount: { $sum: { $cond: [{ $eq: ["$status", "deleted"] }, "$amount", 0] } },
              },
            }],
            categories: [{ $match: EXTERNAL_ENTRY_MATCH }, {
              $group: { _id: "$category", count: { $sum: 1 }, amount: { $sum: "$amount" } },
            }],
            sources: [{ $match: EXTERNAL_ENTRY_MATCH }, {
              $group: { _id: "$source", count: { $sum: 1 }, amount: { $sum: "$amount" } },
            }],
            paymentMethods: [{ $match: EXTERNAL_ENTRY_MATCH }, {
              $group: { _id: "$paymentMethod", count: { $sum: 1 }, amount: { $sum: "$amount" } },
            }],
            openingCash: [
              { $match: { classification: CARRY_FORWARD, status: "active" } },
              { $sort: { createdAt: 1 } },
              // Over several days only the first opening is a balance of the
              // period; the next ones are the same money again.
              { $group: { _id: "$createdAt", count: { $sum: 1 }, amount: { $sum: "$amount" } } },
              { $sort: { _id: 1 } },
              { $limit: 1 },
            ],
          },
        },
      ]),
    ]);

    // Generate timeframe metadata
    const timeframeDescription = getTimeframeDescription(req.query);
    const timeframeFilter = buildTimeframeFilter(req.query);

    const facet = summaryResult[0] || {};
    const totals = {
      ...(facet.totals?.[0] || {
      totalAmount: 0,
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
        totalAmount: totals.totalAmount,
        active: {
          count: totals.activeCount,
          amount: totals.activeAmount
        },
        deleted: {
          count: totals.deletedCount,
          amount: totals.deletedAmount
        },
        categories: totals.categories,
        sources: totals.sources,
        paymentMethods: totals.paymentMethods,
        openingCash: {
          count: facet.openingCash?.[0]?.count || 0,
          amount: facet.openingCash?.[0]?.amount || 0,
          since: facet.openingCash?.[0]?._id || null
        }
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

    const normalizedPM = normalizePaymentMethod(paymentMethod);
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

    const requestKey = requestKeyOf(req);
    // An answer lost on the way: the money received is recorded once.
    const recorded = () => Entry.findOne({ createdBy: entryData.createdBy, requestKey });
    const previous = requestKey ? await recorded() : null;
    if (previous) return res.status(200).json(previous);

    let savedEntry;
    try {
      savedEntry = await new Entry({ ...entryData, ...(requestKey ? { requestKey } : {}) }).save();
    } catch (saveError) {
      const winner = saveError?.code === 11000 && requestKey ? await recorded() : null;
      if (!winner) throw saveError;
      return res.status(200).json(winner);
    }

    return res.status(201).json(withoutRequestKey(savedEntry));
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

    const normalizedPM = normalizePaymentMethod(paymentMethod);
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

    const dailyEntries = await Entry.aggregate([
      {
        $match: {
          createdAt: { $gte: startOfDay, $lte: endOfDay },
          status: "active",
          ...EXTERNAL_ENTRY_MATCH
        },
      },
      {
        $group: {
          _id: null,
          totalEntries: { $sum: 1 },
          totalAmount: { $sum: "$amount" },
          // Group by category
          categories: {
            $push: {
              category: "$category",
              amount: "$amount"
            }
          }
        },
      },
    ]);

    const entries = await Entry.find({
      createdAt: { $gte: startOfDay, $lte: endOfDay },
      status: "active",
      ...EXTERNAL_ENTRY_MATCH
    })
    .populate("createdBy", "username email")
    .sort({ createdAt: -1 })
    .lean();

    // Calculate category breakdown
    const categoryBreakdown = {};
    if (dailyEntries[0]?.categories) {
      dailyEntries[0].categories.forEach(item => {
        categoryBreakdown[item.category] = (categoryBreakdown[item.category] || 0) + item.amount;
      });
    }

    // Calculate payment method breakdown
    const paymentMethodBreakdown = entries.reduce((acc, entry) => {
      acc[entry.paymentMethod] = (acc[entry.paymentMethod] || 0) + entry.amount;
      return acc;
    }, {});

    res.json({
      date: new Date(startOfDay.getTime() + 2 * 60 * 60 * 1000).toISOString().split("T")[0],
      totalEntries: dailyEntries[0]?.totalEntries || 0,
      totalAmount: dailyEntries[0]?.totalAmount || 0,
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

    // Get daily breakdown for the timeframe
    const dailyBreakdown = await Entry.aggregate([
      { $match: timeframeFilter },
      {
        $group: {
          _id: {
            year: { $year: "$createdAt" },
            month: { $month: "$createdAt" },
            day: { $dayOfMonth: "$createdAt" }
          },
          date: { $first: "$createdAt" },
          count: { $sum: 1 },
          totalAmount: { $sum: "$amount" }
        }
      },
      { $sort: { "_id.year": 1, "_id.month": 1, "_id.day": 1 } },
      { $limit: 30 } // Limit to last 30 days
    ]);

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

    // Format the daily breakdown
    const formattedDailyBreakdown = dailyBreakdown.map(day => ({
      date: day.date.toISOString().split('T')[0],
      count: day.count,
      totalAmount: day.totalAmount
    }));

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
      dailyBreakdown: formattedDailyBreakdown,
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

    const totalAmount = entries.reduce((sum, entry) => sum + entry.amount, 0);

    res.json({
      success: true,
      category: category,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        count: entries.length,
        totalAmount: totalAmount,
        averageAmount: entries.length > 0 ? totalAmount / entries.length : 0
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

    const totalAmount = entries.reduce((sum, entry) => sum + entry.amount, 0);

    res.json({
      success: true,
      source: source,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        count: entries.length,
        totalAmount: totalAmount,
        averageAmount: entries.length > 0 ? totalAmount / entries.length : 0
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

    const totalAmount = entries.reduce((sum, entry) => sum + entry.amount, 0);

    res.json({
      success: true,
      paymentMethod: method,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        count: entries.length,
        totalAmount: totalAmount,
        averageAmount: entries.length > 0 ? totalAmount / entries.length : 0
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
    timeframeFilter.createdBy = req.user.userId;
    Object.assign(timeframeFilter, { status: "active" }, EXTERNAL_ENTRY_MATCH);

    const entries = await Entry.find(timeframeFilter)
      .populate("createdBy", "username email")
      .sort({ createdAt: -1 })
      .lean();

    const totalAmount = entries.reduce((sum, entry) => sum + entry.amount, 0);

    res.json({
      success: true,
      userId: req.user.userId,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        count: entries.length,
        totalAmount: totalAmount,
        averageAmount: entries.length > 0 ? totalAmount / entries.length : 0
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
