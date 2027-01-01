const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth");
const Creditor = require("../models/Creditor");
const Loan = require("../models/Loan");
const Expense = require("../models/Expense");
const { normalizeAmountSnapshot } = require("../utils/salePricing");
const { enqueueNotification } = require("../utils/notifications/service");

const once = require("../middleware/once");
const { round2 } = require("../utils/profitPipeline");
const { buildTimeframeFilter } = require("../utils/queryHelpers");

const router = express.Router();
const clean = (value) => String(value || "").trim();

const { requireAction, requireAdmin, requirePageAccess } = require("../utils/accessPolicy");

router.get("/selector", auth, requirePageAccess("/sortie", "/sortiehistory", "/remboursements"), async (_req, res) => {
  const rows = await Creditor.find({ isActive: true }).select("name type phone").sort({ name: 1 }).lean();
  res.json(rows);
});

router.use(auth, requirePageAccess("/remboursements"));

router.get("/", async (_req, res) => {
  const creditors = await Creditor.find().sort({ isActive: -1, name: 1 }).lean();
  res.json(creditors);
});

// GET /api/creditors/overview?from=&to= — what was borrowed and repaid during a
// period, per creditor and line by line. A repayment counts once validated and
// applied; what is owed is the balance of today.
router.get("/overview", async (req, res) => {
  let range;
  try {
    range = buildTimeframeFilter(req.query).createdAt;
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const repaid = { expenseType: "repayment", status: "validated", repaymentAppliedAt: range };
  const perCreditor = (Model, match) => Model.aggregate([{ $match: match }, { $group: { _id: "$creditorId", amount: { $sum: "$amountUSD" }, count: { $sum: 1 } } }]);
  const [creditors, [owed], borrowedRows, repaidRows, loans, repayments] = await Promise.all([
    Creditor.find().sort({ isActive: -1, name: 1 }).lean(),
    Creditor.aggregate([{ $group: { _id: null, outstanding: { $sum: "$remainingBalance" } } }]),
    perCreditor(Loan, { borrowedAt: range }),
    perCreditor(Expense, repaid),
    Loan.find({ borrowedAt: range }).select("creditorId amountUSD enteredAmount enteredCurrency borrowedAt reference note").sort({ borrowedAt: -1, _id: -1 }).lean(),
    Expense.find(repaid).select("creditorId creditorSnapshot expenseId amountUSD enteredAmount enteredCurrency repaymentAppliedAt validatedBy").sort({ repaymentAppliedAt: -1, _id: -1 }).lean(),
  ]);
  const amounts = (rows) => new Map(rows.map((row) => [String(row._id), round2(row.amount)]));
  const borrowed = amounts(borrowedRows);
  const given = amounts(repaidRows);
  const names = new Map(creditors.map((creditor) => [String(creditor._id), creditor.name]));
  const movements = [
    ...loans.map((row) => ({ _id: row._id, kind: "loan", at: row.borrowedAt, creditor: names.get(String(row.creditorId)) || "", amountUSD: row.amountUSD, enteredAmount: row.enteredAmount, enteredCurrency: row.enteredCurrency, reference: row.reference || row.note || "" })),
    ...repayments.map((row) => ({ _id: row._id, kind: "repayment", at: row.repaymentAppliedAt, creditor: names.get(String(row.creditorId)) || row.creditorSnapshot?.name || "", amountUSD: row.amountUSD, enteredAmount: row.enteredAmount, enteredCurrency: row.enteredCurrency, reference: row.expenseId })),
  ].sort((a, b) => new Date(b.at) - new Date(a.at));
  const total = (rows) => round2(rows.reduce((sum, row) => sum + row.amount, 0));
  res.json({
    creditors: creditors.map((creditor) => ({ ...creditor, period: { borrowed: borrowed.get(String(creditor._id)) || 0, repaid: given.get(String(creditor._id)) || 0 } })),
    movements,
    summary: { borrowed: total(borrowedRows), repaid: total(repaidRows), outstanding: round2(owed?.outstanding) },
  });
});

router.post("/", requireAction("/remboursements", "create"), once("creditor.create"), async (req, res) => {
  const name = clean(req.body.name);
  if (!name || !["person", "bank", "company"].includes(req.body.type)) return res.status(400).json({ error: "Valid name and type are required" });
  const creditor = await Creditor.create({ name, type: req.body.type, phone: clean(req.body.phone), address: clean(req.body.address), createdBy: req.user._id || req.user.id });
  void enqueueNotification("debt.creditor_created", {
    resourceId: creditor._id,
    params: { creditorName: creditor.name, actor: req.user.username },
    actor: req.user._id,
  });
  res.status(201).json(creditor);
});

router.put("/:id", requireAdmin, async (req, res) => {
  const name = clean(req.body.name);
  if (!name || !["person", "bank", "company"].includes(req.body.type)) return res.status(400).json({ error: "Valid name and type are required" });
  const creditor = await Creditor.findByIdAndUpdate(req.params.id, { name, type: req.body.type, phone: clean(req.body.phone), address: clean(req.body.address), updatedBy: req.user._id || req.user.id }, { returnDocument: "after", runValidators: true });
  if (!creditor) return res.status(404).json({ error: "Creditor not found" });
  res.json(creditor);
});

router.patch("/:id/archive", requireAdmin, async (req, res) => {
  const creditor = await Creditor.findByIdAndUpdate(req.params.id, { isActive: false, updatedBy: req.user._id || req.user.id }, { returnDocument: "after" });
  if (!creditor) return res.status(404).json({ error: "Creditor not found" });
  void enqueueNotification("debt.creditor_archived", {
    resourceId: creditor._id,
    params: { creditorName: creditor.name, actor: req.user.username },
    actor: req.user._id,
  });
  res.json(creditor);
});

router.post("/:id/loans", requireAction("/remboursements", "loan"), once("loan.create"), async (req, res) => {
  let snapshot;
  try { snapshot = normalizeAmountSnapshot(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
  const borrowedAt = req.body.borrowedAt ? new Date(req.body.borrowedAt) : new Date();
  if (Number.isNaN(borrowedAt.getTime())) return res.status(400).json({ error: "Invalid borrowedAt date" });
  const session = await mongoose.startSession();
  try {
    let loan;
    await session.withTransaction(async () => {
      const creditor = await Creditor.findOneAndUpdate({ _id: req.params.id, isActive: true }, { $inc: { totalBorrowed: snapshot.amountUSD, remainingBalance: snapshot.amountUSD }, $set: { updatedBy: req.user._id || req.user.id } }, { returnDocument: "after", session });
      if (!creditor) throw Object.assign(new Error("Active creditor not found"), { status: 404 });
      [loan] = await Loan.create([{ creditorId: creditor._id, ...snapshot, borrowedAt, reference: clean(req.body.reference), note: clean(req.body.note), createdBy: req.user._id || req.user.id }], { session });
      await enqueueNotification("debt.recorded", {
        resourceId: creditor._id,
        occurrence: String(loan._id),
        params: { creditorName: creditor.name, actor: req.user.username },
        actor: req.user._id,
      }, { session });
    });
    res.status(201).json(loan);
  } catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : "Failed to record loan" }); }
  finally { await session.endSession(); }
});

router.get("/:id/history", async (req, res) => {
  const creditor = await Creditor.findById(req.params.id).lean();
  if (!creditor) return res.status(404).json({ error: "Creditor not found" });
  const [loans, repayments] = await Promise.all([
    Loan.find({ creditorId: creditor._id }).populate("createdBy", "username role").sort({ borrowedAt: -1 }).lean(),
    Expense.find({ creditorId: creditor._id, expenseType: "repayment" }).select("expenseId amountUSD enteredAmount enteredCurrency exchangeRate status repaymentAppliedAt createdAt recordedBy notes").sort({ createdAt: -1 }).lean()
  ]);
  const sums = await Promise.all([
    Loan.aggregate([{ $match: { creditorId: creditor._id } }, { $group: { _id: null, total: { $sum: "$amountUSD" } } }]),
    Expense.aggregate([{ $match: { creditorId: creditor._id, expenseType: "repayment", status: "validated", repaymentAppliedAt: { $ne: null } } }, { $group: { _id: null, total: { $sum: "$amountUSD" } } }])
  ]);
  res.json({ creditor, loans, repayments, reconciliation: { borrowed: sums[0][0]?.total || 0, repaid: sums[1][0]?.total || 0, calculatedOutstanding: (sums[0][0]?.total || 0) - (sums[1][0]?.total || 0), storedOutstanding: creditor.remainingBalance } });
});

router.use((error, _req, res, _next) => {
  if (error instanceof mongoose.Error.CastError) return res.status(400).json({ error: "Invalid identifier" });
  console.error("Creditor route error:", error);
  res.status(500).json({ error: "Creditor operation failed" });
});

module.exports = router;
