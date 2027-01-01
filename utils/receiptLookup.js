// What a receipt is, whatever its kind:
//   EDM1:…  sale            (utils/receiptTokenCrypto.js)
//   DEP:…   expense         (utils/expenseReceipts.js)
//   ENT:…   entry           (utils/entryReceipts.js)
//   TRF:…   transfer slip   (utils/stockTransfers.js)
//   REF:<number>, or the number alone: entries, PDF copies, and typing by hand.
// "REF:" gives no right to anything: the other scans refuse it.
const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const ExpenseReceipt = require("../models/ExpenseReceipt");
const Sale = require("../models/Sale");
const StockTransfer = require("../models/StockTransfer");
const { EXTERNAL_ENTRY_MATCH } = require("./entryClassification");
const { hashCode } = require("./expenseReceipts");
const { businessDateOf } = require("./queryHelpers");
const { hashReceiptToken, normalizeReceiptToken } = require("./receiptTokenCrypto");

const CODE = /^(DEP|ENT|TRF):[0-9A-HJKMNP-TV-Z]{16}$/;
const NUMBER = /^[A-Za-z0-9_-]{4,64}$/;

const money = ({ amount, enteredAmount, enteredCurrency, amountUSD }) => ({ amountUSD: amountUSD ?? amount, enteredAmount: enteredAmount ?? amount, enteredCurrency: enteredCurrency || "USD" });
const base = (kind, record, number, date) => ({ kind, id: record._id, number, date, businessDate: businessDateOf(new Date(date)), status: record.status });

const sale = (record, obsolete = false) => record && {
  ...base("sale", record, record.saleId, record.createdAt),
  ...money({ amount: record.total }),
  person: record.customer?.name || "",
  phone: record.customer?.phone || "",
  paymentMethod: record.paymentMethod,
  recordedBy: record.salesPerson || "",
  items: (record.items || []).map(({ name, quantity }) => ({ name, quantity })),
  paid: record.receiptVerification?.paymentStatus === "approved",
  out: Boolean(record.receiptVerification?.exitVerification?.verified),
  // An older print of a sale corrected since: the sale is right, the paper is not.
  obsolete,
};
const expense = (record, obsolete = false) => record && {
  ...base("expense", record, record.expenseId, record.createdAt),
  ...money(record),
  person: record.recipientName,
  phone: record.recipientPhone,
  paymentMethod: record.paymentMethod,
  recordedBy: record.validatedBy || "",
  description: record.reason,
  paid: record.payout?.status === "paid",
  obsolete,
};
const entry = (record, obsolete = false) => record && {
  ...base("entry", record, record.entryId, record.createdAt),
  ...money(record),
  person: record.receivedFrom?.name || "",
  phone: record.receivedFrom?.phone || "",
  paymentMethod: record.paymentMethod,
  recordedBy: record.createdBy?.username || "",
  description: record.description || "",
  source: record.source,
  category: record.category,
  // The money of a recent entry, scanned by the cashier supervisor.
  ...(record.reception ? { paid: record.reception.status === "received", obsolete } : {}),
};
const transfer = (record) => record && {
  ...base("transfer", record, record.number, record.reviewedAt || record.requestedAt),
  person: record.shopName,
  recordedBy: record.requestedByName,
  description: record.note || "",
  items: record.items.map(({ name, quantity, unit }) => ({ name, quantity, unit })),
  out: record.exit?.status === "out",
};

async function byNumber(number) {
  // Typed by hand, in any case.
  const value = { $in: [...new Set([number, number.toUpperCase()])] };
  const [foundSale, foundEntry, foundExpense, foundTransfer] = await Promise.all([
    Sale.findOne({ saleId: value }).lean(),
    Entry.findOne({ entryId: value, ...EXTERNAL_ENTRY_MATCH }).populate("createdBy", "username").lean(),
    Expense.findOne({ expenseId: value }).lean(),
    StockTransfer.findOne({ number: value }).lean(),
  ]);
  return sale(foundSale) || entry(foundEntry) || expense(foundExpense) || transfer(foundTransfer) || null;
}

/** The record behind a scanned code or a typed number; null when there is none. */
async function findReceipt(value) {
  if (typeof value !== "string" || value.length > 100) return null;
  const text = value.trim();
  const token = normalizeReceiptToken(text);
  if (token) {
    const tokenHash = hashReceiptToken(token);
    const current = await Sale.findOne({ "receiptVerification.tokenHash": tokenHash }).lean();
    if (current) return sale(current);
    return sale(await Sale.findOne({ "receiptVerification.invalidatedTokenHashes": tokenHash }).lean(), true) || null;
  }
  const code = text.toUpperCase();
  if (CODE.test(code)) {
    if (code.startsWith("TRF:")) return transfer(await StockTransfer.findOne({ "exit.codeHash": hashCode(code) }).lean()) || null;
    if (code.startsWith("ENT:")) {
      const codeHash = hashCode(code);
      const find = (filter) => Entry.findOne(filter).populate("createdBy", "username").lean();
      return entry(await find({ "reception.codeHash": codeHash })) || entry(await find({ "reception.formerHashes": codeHash }), true) || null;
    }
    const receipt = await ExpenseReceipt.findOne({ tokenHash: hashCode(code) }).lean();
    return receipt ? expense(await Expense.findById(receipt.expense).lean(), receipt.status === "revoked") || null : null;
  }
  const number = text.replace(/^REF:/i, "");
  return NUMBER.test(number) ? byNumber(number) : null;
}

module.exports = { findReceipt };
