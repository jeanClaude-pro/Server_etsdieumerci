const mongoose = require("mongoose");

// Follows the receipt and the handing over of the money, once validated.
// Absent on expenses validated before this control existed: they keep their
// previous receipt. Rules in utils/expenseReceipts.js.
const payoutSchema = new mongoose.Schema({
  status: { type: String, enum: ["to_print", "printed", "paid"], required: true },
  issue: { type: Number, default: 0, min: 0 },
  printedAt: { type: Date, default: null },
  printedByName: { type: String, default: "" },
  paidAt: { type: Date, default: null },
  paidByName: { type: String, default: "" },
  reopenedAt: { type: Date, default: null },
  reopenedByName: { type: String, default: "" },
  reopenReason: { type: String, default: "", maxlength: 500 },
}, { _id: false });

const expenseSchema = new mongoose.Schema({
  expenseId: {
    type: String,
    required: true,
    unique: true
  },
  reason: {
    type: String,
    required: true,
    trim: true
  },
  recipientName: {
    type: String,
    required: true,
    trim: true
  },
  recipientPhone: {
    type: String,
    required: true,
    trim: true
  },
  amount: {
    type: Number,
    required: true,
    min: 0
  },
  enteredAmount: { type: Number, min: 0 },
  enteredCurrency: { type: String, enum: ["USD", "FC"], default: "USD" },
  amountUSD: { type: Number, min: 0 },
  amountFC: { type: Number, min: 0 },
  exchangeRate: { type: Number, min: 0 },
  paymentMethod: {
    type: String,
    enum: ["cash", "mpesa", "bank", "card", "other"],
    default: "cash"
  },
  status: {
    type: String,
    enum: ["pending", "validated", "rejected"],
    default: "pending"
  },
  recordedBy: {
    type: String,
    required: true,
    trim: true
  },
  validatedBy: {
    type: String,
    default: null
  },
  validatedAt: {
    type: Date,
    default: null
  },
  notes: {
    type: String,
    default: ""
  },
  expenseType: { type: String, enum: ["normal", "repayment"], default: "normal", index: true },
  creditorId: { type: mongoose.Schema.Types.ObjectId, ref: "Creditor", default: null },
  creditorSnapshot: {
    name: { type: String, trim: true },
    type: { type: String, enum: ["person", "bank", "company"] }
  },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  payout: { type: payoutSchema, default: undefined },
  // Key of the request that recorded it: sent twice, recorded once.
  requestKey: { type: String, default: undefined, select: false },
  repaymentAppliedAt: { type: Date, default: null },
  repaymentAppliedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }
}, {
  timestamps: true
});

// Create index for better query performance
// NOTE: Removed duplicate index for expenseId (already created by unique: true)
expenseSchema.index({ createdAt: -1 });
expenseSchema.index({ recordedBy: 1 });
expenseSchema.index({ status: 1, createdAt: -1 });
expenseSchema.index({ paymentMethod: 1, createdAt: -1 });
expenseSchema.index({ requestedBy: 1, requestKey: 1 }, { unique: true, name: "one_expense_per_request", partialFilterExpression: { requestKey: { $type: "string" } } });
// Receipts still to scan, and money handed over on a given day.
expenseSchema.index({ "payout.status": 1 }, { sparse: true, name: "payout_status" });
expenseSchema.index({ "payout.paidAt": 1 }, { sparse: true, name: "payout_paid_at" });
expenseSchema.index({ creditorId: 1, status: 1, repaymentAppliedAt: -1 });

module.exports = mongoose.model("Expense", expenseSchema);
