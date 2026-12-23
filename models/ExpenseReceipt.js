const mongoose = require("mongoose");

const person = { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null };

/**
 * One printed receipt of a validated expense. Its QR code works once. A new
 * print is a new document with a new code: the previous paper stays here, so
 * that scanning it says exactly why it is refused. Never deleted.
 */
const expenseReceiptSchema = new mongoose.Schema({
  expense: { type: mongoose.Schema.Types.ObjectId, ref: "Expense", required: true },
  issue: { type: Number, required: true, min: 1 },
  tokenHash: { type: String, required: true },
  // Encrypted; only read to finish a print whose answer was lost.
  tokenCiphertext: { type: String, required: true, select: false },
  printKey: { type: String, required: true, select: false },
  status: { type: String, enum: ["active", "paid", "revoked"], default: "active" },
  printedAt: { type: Date, required: true },
  printedBy: person,
  printedByName: { type: String, default: "" },
  paidAt: { type: Date, default: null },
  paidBy: person,
  paidByName: { type: String, default: "" },
  // Key of the scan: the same scan sent again after a lost answer.
  scanKey: { type: String, default: undefined, select: false },
  revokedAt: { type: Date, default: null },
  revokedBy: person,
  revokedByName: { type: String, default: "" },
  revokeReason: { type: String, default: "", maxlength: 500 },
}, { versionKey: false, collection: "expense_receipts" });

expenseReceiptSchema.index({ tokenHash: 1 }, { unique: true, name: "one_receipt_per_code" });
expenseReceiptSchema.index({ expense: 1, issue: 1 }, { unique: true, name: "one_receipt_per_print" });

module.exports = mongoose.model("ExpenseReceipt", expenseReceiptSchema);
