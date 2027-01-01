const express = require("express");
const router = express.Router();
const Customer = require("../models/Customer");
const Sale = require("../models/Sale"); // Make sure to import Sale model
const authMiddleware = require("../middleware/auth");
const { validateObjectIdParam } = require("../middleware/security");

const { requireAdmin, requirePageAccess } = require("../utils/accessPolicy");
const { purchasesPipeline, recalculateCustomerStats } = require("../utils/customerStats");
const { round2 } = require("../utils/profitPipeline");
const { buildTimeframeFilter, paginationMetadata, parsePagination } = require("../utils/queryHelpers");

router.use(authMiddleware);
// The sale screen may look a customer up by phone; everything else is the
// Customers page. Correcting a record stays with administrators.
const salesLookup = requirePageAccess("/", "/sales", "/customers");
const customersPage = requirePageAccess("/customers");
router.use((req, res, next) => (req.method === "GET" && req.path.startsWith("/phone/") ? salesLookup : customersPage)(req, res, next));
router.param("id", validateObjectIdParam("customer ID"));

// GET /api/customers?search=&page=&limit= — every customer with the purchases of a
// lifetime; with a period (from/to, date, year, month), the customers who bought
// during it and what they bought then. Totals cover every page, computed by MongoDB.
const PERIOD_KEYS = ["from", "to", "date", "year", "month"];
const TOTALS = { $group: { _id: null, customers: { $sum: 1 }, active: { $sum: { $cond: [{ $gt: ["$totalPurchases", 0] }, 1, 0] } }, purchases: { $sum: "$totalPurchases" }, spent: { $sum: "$totalSpent" } } };
router.get("/", async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    let range = null;
    if (PERIOD_KEYS.some((key) => req.query[key])) {
      try {
        range = buildTimeframeFilter(req.query).createdAt;
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }

    const filter = {};
    if (search) {
      const text = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
      filter.$or = [{ name: text }, { phone: text }, { email: text }];
    }
    const found = [
      { $match: filter },
      { $facet: {
        rows: [{ $sort: { totalSpent: -1, lastPurchaseDate: -1, _id: 1 } }, { $skip: skip }, { $limit: limit }, { $project: { __v: 0 } }],
        totals: [TOTALS],
      } },
    ];
    const [facet = {}] = await (range
      ? Sale.aggregate([
        ...purchasesPipeline({ createdAt: range, customerId: { $ne: null } }),
        { $lookup: { from: Customer.collection.name, localField: "_id", foreignField: "_id", as: "customer" } },
        { $unwind: "$customer" },
        // The purchases of the period replace those of a lifetime.
        { $replaceRoot: { newRoot: { $mergeObjects: ["$customer", { totalPurchases: "$totalPurchases", totalSpent: "$totalSpent", firstPurchaseDate: "$firstPurchaseDate", lastPurchaseDate: "$lastPurchaseDate" }] } } },
        ...found,
      ]).allowDiskUse(true)
      : Customer.aggregate(found).allowDiskUse(true));
    const totals = facet.totals?.[0] || { customers: 0, active: 0, purchases: 0, spent: 0 };
    res.json({
      customers: facet.rows || [],
      totalPages: Math.ceil(totals.customers / limit),
      currentPage: page,
      total: totals.customers,
      pagination: paginationMetadata(page, limit, totals.customers),
      summary: { customers: totals.customers, active: totals.active, purchases: totals.purchases, spent: round2(totals.spent), averageTicket: totals.purchases ? round2(totals.spent / totals.purchases) : 0 },
    });
  } catch (error) {
    console.error("Error fetching customers:", error);
    res.status(500).json({ error: "Failed to fetch customers" });
  }
});

// GET /api/customers/:id - Get a single customer by ID
router.get("/:id", async (req, res) => {
  try {
    const customer = await Customer.findById(req.params.id);
    
    if (!customer) {
      return res.status(404).json({ error: "Customer not found" });
    }
    
    res.json(customer);
  } catch (error) {
    console.error("Error fetching customer:", error);
    
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid customer ID" });
    }
    
    res.status(500).json({ error: "Failed to fetch customer" });
  }
});

// GET /api/customers/phone/:phone - Get customer by phone number
router.get("/phone/:phone", async (req, res) => {
  try {
    const customer = await Customer.findOne({ phone: req.params.phone });
    
    if (!customer) {
      return res.status(404).json({ error: "Customer not found" });
    }
    
    res.json(customer);
  } catch (error) {
    console.error("Error fetching customer by phone:", error);
    res.status(500).json({ error: "Failed to fetch customer" });
  }
});

// POST /api/customers/:id/recalculate - Recalculate customer statistics
router.post("/:id/recalculate", async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Administrator access required" });
    const customer = await recalculateCustomerStats(req.params.id);
    if (!customer) return res.status(404).json({ error: "Customer not found" });
    res.json(customer);
  } catch (error) {
    console.error("Error recalculating customer stats:", error);
    res.status(500).json({ error: "Failed to recalculate customer statistics" });
  }
});

// PUT /api/customers/:id - Update a customer
router.put("/:id", requireAdmin, async (req, res) => {
  try {
    const { name, email } = req.body;
    
    const updateData = {};
    if (name !== undefined) {
      const cleanName = String(name).trim();
      if (!cleanName || cleanName.length > 120) return res.status(400).json({ error: "Invalid name" });
      updateData.name = cleanName;
    }
    if (email !== undefined) {
      const cleanEmail = String(email).trim().toLowerCase();
      if (cleanEmail.length > 254 || (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail))) return res.status(400).json({ error: "Invalid email" });
      updateData.email = cleanEmail;
    }
    
    const customer = await Customer.findByIdAndUpdate(
      req.params.id,
      updateData,
      { returnDocument: "after", runValidators: true }
    );
    
    if (!customer) {
      return res.status(404).json({ error: "Customer not found" });
    }
    
    res.json(customer);
  } catch (error) {
    console.error("Error updating customer:", error);
    
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid customer ID" });
    }
    
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map(e => e.message);
      return res.status(400).json({ error: errors.join(", ") });
    }
    
    res.status(500).json({ error: "Failed to update customer" });
  }
});

// GET /api/customers/stats/top - Get top customers by spending
router.get("/stats/top", async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
    
    const topCustomers = await Customer.find()
      .sort({ totalSpent: -1 })
      .limit(limit);
    
    res.json(topCustomers);
  } catch (error) {
    console.error("Error fetching top customers:", error);
    res.status(500).json({ error: "Failed to fetch top customers" });
  }
});

module.exports = router;
