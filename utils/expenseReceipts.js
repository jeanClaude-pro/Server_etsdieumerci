// Receipt of a validated EXPENSE: printed once, scanned once by the cashier
// supervisor when the money is handed over. Entirely separate from the
// receipts of sales (utils/receiptTokenCrypto.js): other code, other
// collection, other routes.
//
//   to_print → printed → paid          an administrator can go back to
//        ↑________|_______|            to_print ("another chance")
//
// It only follows the money given. An expense still counts in the cash and in
// the reports from its validation, exactly as before. Expenses validated
// before this feature have no `payout` and keep their previous receipt.
const crypto = require("node:crypto");
const Expense = require("../models/Expense");
const ExpenseReceipt = require("../models/ExpenseReceipt");
const { decryptReceiptToken, encryptReceiptToken } = require("./receiptTokenCrypto");
const { runTransaction } = require("./transaction");

// "DEP:" + 16 characters (80 random bits): 20 characters of the QR
// alphanumeric set, which is exactly the smallest QR code (21 × 21).
const PREFIX = "DEP:";
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // no I, L, O, U
const PATTERN = /^DEP:[0-9A-HJKMNP-TV-Z]{16}$/;
// A print whose answer was lost can be finished by the same person only.
const RETRY_WINDOW_MS = 5 * 60 * 1000;

class ReceiptError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** 80 random bits after a prefix that tells what the paper is (DEP: here, TRF: for transfers). */
function createCode(prefix = PREFIX) {
  let bits = BigInt(`0x${crypto.randomBytes(10).toString("hex")}`);
  let code = "";
  for (let index = 0; index < 16; index += 1) {
    code = ALPHABET[Number(bits & 31n)] + code;
    bits >>= 5n;
  }
  return prefix + code;
}

/** Canonical code, or null. A keyboard scanner may send lower case. */
function normalizeCode(value) {
  if (typeof value !== "string" || value.length > 64) return null;
  const code = value.trim().toUpperCase();
  return PATTERN.test(code) ? code : null;
}

const hashCode = (code) => crypto.createHash("sha256").update(code, "utf8").digest("hex");

/** State of an expense that has just been validated. */
const newPayout = () => ({ status: "to_print", issue: 0 });

async function load(id, session) {
  const expense = await Expense.findById(id).session(session);
  if (!expense) throw new ReceiptError(404, "NOT_FOUND", "Expense not found");
  return expense;
}

const describe = (payout) => ({ printedAt: payout.printedAt, printedByName: payout.printedByName, paidAt: payout.paidAt, paidByName: payout.paidByName });

function refusePrint({ payout }) {
  return payout.status === "paid"
    ? new ReceiptError(409, "ALREADY_PAID", "L'argent de cette dépense a déjà été remis : le reçu ne peut plus être imprimé", describe(payout))
    : new ReceiptError(409, "ALREADY_PRINTED", "Ce reçu a déjà été imprimé. Demandez une autre chance à un administrateur.", describe(payout));
}

/** Gives the code of the only print allowed. The same `key` finishes a lost answer. */
async function printReceipt(ctx, id, key) {
  const code = createCode();
  const encrypted = encryptReceiptToken(code);
  return runTransaction(async (session) => {
    const expense = await load(id, session);
    if (expense.status !== "validated") throw new ReceiptError(409, "NOT_VALIDATED", "La dépense doit d'abord être validée");
    if (!expense.payout) throw new ReceiptError(409, "NO_CONTROL", "Cette dépense a été validée avant le contrôle par QR code");
    const now = new Date();
    if (expense.payout.status !== "to_print") {
      const current = await ExpenseReceipt.findOne({
        expense: expense._id, issue: expense.payout.issue, status: "active", printKey: key, printedBy: ctx.user._id,
        printedAt: { $gt: new Date(now.getTime() - RETRY_WINDOW_MS) },
      }).select("+tokenCiphertext").session(session);
      if (!current) throw refusePrint(expense);
      return { expense, code: decryptReceiptToken(current.tokenCiphertext), replayed: true };
    }
    const issue = expense.payout.issue + 1;
    // Two clicks or two tills at once: one of them no longer matches.
    const updated = await Expense.findOneAndUpdate(
      { _id: expense._id, status: "validated", "payout.status": "to_print", "payout.issue": expense.payout.issue },
      { $set: { "payout.status": "printed", "payout.issue": issue, "payout.printedAt": now, "payout.printedByName": ctx.user.username, "payout.paidAt": null, "payout.paidByName": "" } },
      { returnDocument: "after", session, timestamps: false }
    );
    if (!updated) throw refusePrint(await load(id, session));
    await ExpenseReceipt.create([{
      expense: expense._id, issue, tokenHash: hashCode(code), tokenCiphertext: encrypted, printKey: key,
      printedAt: now, printedBy: ctx.user._id, printedByName: ctx.user.username,
    }], { session });
    return { expense: updated, code, replayed: false };
  });
}

/** Scan by the cashier supervisor: the money has been given to its owner. */
async function confirmPayout(ctx, value, scanKey = null) {
  const code = normalizeCode(value);
  if (!code) {
    throw /^\s*EDM1:/i.test(String(value ?? ""))
      ? new ReceiptError(400, "SALE_RECEIPT", "Ceci est un reçu de vente, pas un reçu de dépense")
      : new ReceiptError(400, "INVALID_CODE", "Ce code n'est pas un reçu de dépense");
  }
  const tokenHash = hashCode(code);
  return runTransaction(async (session) => {
    const now = new Date();
    const paid = { status: "paid", paidAt: now, paidBy: ctx.user._id, paidByName: ctx.user.username, ...(scanKey ? { scanKey } : {}) };
    const receipt = await ExpenseReceipt.findOneAndUpdate({ tokenHash, status: "active" }, { $set: paid }, { returnDocument: "after", session });
    if (receipt) {
      const expense = await Expense.findOneAndUpdate(
        { _id: receipt.expense, status: "validated", "payout.status": "printed", "payout.issue": receipt.issue },
        { $set: { "payout.status": "paid", "payout.paidAt": now, "payout.paidByName": ctx.user.username } },
        { returnDocument: "after", session, timestamps: false }
      );
      if (expense) return expense;
      throw new ReceiptError(410, "EXPENSE_GONE", "Cette dépense a été supprimée ou n'est plus validée : ne remettez pas l'argent");
    }
    const known = await ExpenseReceipt.findOne({ tokenHash }).select("+scanKey").session(session).lean();
    if (!known) throw new ReceiptError(404, "UNKNOWN_CODE", "Reçu de dépense inconnu : ne remettez pas l'argent");
    const expense = await Expense.findById(known.expense).session(session).lean();
    // The very scan already recorded, whose answer was lost: confirmed again.
    if (expense?.payout?.status === "paid" && known.status === "paid" && scanKey && known.scanKey === scanKey && String(known.paidBy) === String(ctx.user._id)) return expense;
    const extra = { expense: expense ? publicExpense(expense) : null, paidAt: known.paidAt, paidByName: known.paidByName, resourceId: String(known.expense) };
    throw known.status === "paid"
      ? new ReceiptError(409, "ALREADY_PAID", "Reçu déjà utilisé : l'argent a déjà été remis", extra)
      : new ReceiptError(410, "REPLACED", "Ce reçu a été annulé par un administrateur : utilisez le nouveau reçu", extra);
  });
}

/** What the scanner shows: enough to check the person and the amount. */
function publicExpense(expense) {
  const { _id, expenseId, reason, recipientName, recipientPhone, amount, enteredAmount, enteredCurrency, amountUSD, paymentMethod } = expense;
  return { _id, expenseId, reason, recipientName, recipientPhone, amount, enteredAmount, enteredCurrency, amountUSD, paymentMethod };
}

function parseReason(value) {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason.length < 3 || reason.length > 500) throw new ReceiptError(400, "REASON_REQUIRED", "Indiquez le motif (3 caractères au moins)");
  return reason;
}

/** Another chance, by an administrator: the old paper is dead, one new print is allowed. */
async function reopenReceipt(ctx, id, value, { onlyPrinted = false } = {}) {
  const reason = parseReason(value);
  return runTransaction(async (session) => {
    const expense = await load(id, session);
    const allowed = onlyPrinted ? ["printed"] : ["printed", "paid"];
    if (!expense.payout || !allowed.includes(expense.payout.status)) {
      throw new ReceiptError(409, "NOTHING_TO_REOPEN", "Ce reçu peut déjà être imprimé");
    }
    const now = new Date();
    const updated = await Expense.findOneAndUpdate(
      { _id: expense._id, "payout.status": expense.payout.status, "payout.issue": expense.payout.issue },
      { $set: { "payout.status": "to_print", "payout.reopenedAt": now, "payout.reopenedByName": ctx.user.username, "payout.reopenReason": reason } },
      { returnDocument: "after", session, timestamps: false }
    );
    if (!updated) throw new ReceiptError(409, "CHANGED_ELSEWHERE", "Ce reçu vient d'être modifié; actualisez puis réessayez");
    await ExpenseReceipt.updateOne(
      { expense: expense._id, issue: expense.payout.issue },
      { $set: { status: "revoked", revokedAt: now, revokedBy: ctx.user._id, revokedByName: ctx.user.username, revokeReason: reason } },
      { session }
    );
    return { expense: updated, previous: expense.payout.status };
  });
}

const PRINTED_FIELDS = ["reason", "recipientName", "recipientPhone", "amount", "enteredAmount", "enteredCurrency", "paymentMethod"];

/** An edited expense no longer matches a paper not yet used: it must be printed again. */
async function revokeAfterEdit(ctx, expense, changes) {
  if (expense.payout?.status !== "printed") return;
  if (!PRINTED_FIELDS.some((key) => key in changes && String(changes[key] ?? "") !== String(expense[key] ?? ""))) return;
  try {
    await reopenReceipt(ctx, expense._id, "Dépense modifiée après l'impression", { onlyPrinted: true });
  } catch (error) {
    // Scanned at this very moment: the money is given, nothing to print again.
    if (!(error instanceof ReceiptError)) throw error;
  }
}

/** Events for the expense's history, oldest first. */
async function receiptHistory(expenseId) {
  const receipts = await ExpenseReceipt.find({ expense: expenseId }).sort({ issue: 1 }).lean();
  return receipts.flatMap((item) => [
    { type: "printed", timestamp: item.printedAt, by: item.printedByName },
    ...(item.paidAt ? [{ type: "paid", timestamp: item.paidAt, by: item.paidByName }] : []),
    ...(item.revokedAt ? [{ type: "reopened", timestamp: item.revokedAt, by: item.revokedByName, reason: item.revokeReason }] : []),
  ]);
}

module.exports = {
  ReceiptError,
  confirmPayout,
  createCode,
  hashCode,
  newPayout,
  normalizeCode,
  printReceipt,
  publicExpense,
  receiptHistory,
  reopenReceipt,
  revokeAfterEdit,
};
