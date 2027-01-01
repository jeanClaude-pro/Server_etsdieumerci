// Receipt of an ENTRY (cash in): two papers with the same single-use code, one
// for the person who gives the money, one for the cashier supervisor. She scans
// either when the money is in the caisse: pending → received, once.
//
// It only says who received the money, and when. An entry counts in the cash
// and in the reports from its recording, exactly as before. Entries recorded
// before this control have no `reception` and print without a code.
const Entry = require("../models/Entry");
const { createCode, hashCode } = require("./expenseReceipts");
const { EXTERNAL_ENTRY_MATCH } = require("./entryClassification");
const { decryptReceiptToken, encryptReceiptToken } = require("./receiptTokenCrypto");

const PREFIX = "ENT:";
const PATTERN = /^ENT:[0-9A-HJKMNP-TV-Z]{16}$/;

class EntryReceiptError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Canonical code, or null. A keyboard scanner may send lower case. */
function normalizeEntryCode(value) {
  if (typeof value !== "string" || value.length > 64) return null;
  const code = value.trim().toUpperCase();
  return PATTERN.test(code) ? code : null;
}

const secretsOf = (code) => ({ codeHash: hashCode(code), codeCiphertext: encryptReceiptToken(code) });

/** State of an entry that has just been recorded, with the code to print. */
function newReception() {
  const code = createCode(PREFIX);
  return { code, reception: { status: "pending", ...secretsOf(code) } };
}

/** The code of an entry already recorded: for its first print, or another copy. */
async function codeOf(id) {
  const entry = await Entry.findOne({ _id: id, ...EXTERNAL_ENTRY_MATCH }).select("+reception.codeCiphertext").lean();
  if (!entry) throw new EntryReceiptError(404, "NOT_FOUND", "Entry not found");
  if (entry.status !== "active") throw new EntryReceiptError(409, "ENTRY_GONE", "Cette entrée a été supprimée : son reçu ne peut plus être imprimé");
  return { entry, code: entry.reception?.codeCiphertext ? decryptReceiptToken(entry.reception.codeCiphertext) : null };
}

/** What the scanner shows: enough to check the person and the amount. */
const publicEntry = ({ _id, entryId, source, category, description, receivedFrom, amount, enteredAmount, enteredCurrency, amountUSD, paymentMethod }) => (
  { _id, entryId, source, category, description, receivedFrom: { name: receivedFrom?.name || "", phone: receivedFrom?.phone || "" }, amount, enteredAmount, enteredCurrency, amountUSD, paymentMethod });

/** Scan by the cashier supervisor: the money is in the caisse. */
async function confirmReception(user, value, scanKey = null) {
  const code = normalizeEntryCode(value);
  if (!code) throw new EntryReceiptError(400, "INVALID_CODE", "Ce code n'est pas un reçu d'entrée");
  const codeHash = hashCode(code);
  const received = await Entry.findOneAndUpdate(
    { "reception.codeHash": codeHash, status: "active", "reception.status": "pending" },
    { $set: { "reception.status": "received", "reception.receivedAt": new Date(), "reception.receivedBy": user._id, "reception.receivedByName": user.username, ...(scanKey ? { "reception.scanKey": scanKey } : {}) } },
    { returnDocument: "after", timestamps: false }
  ).lean();
  if (received) return received;
  const known = await Entry.findOne({ $or: [{ "reception.codeHash": codeHash }, { "reception.formerHashes": codeHash }] })
    .select("+reception.scanKey +reception.codeHash").lean();
  if (!known) throw new EntryReceiptError(404, "UNKNOWN_CODE", "Reçu d'entrée inconnu");
  const extra = { entry: publicEntry(known), resourceId: String(known._id), receivedAt: known.reception.receivedAt, receivedByName: known.reception.receivedByName };
  if (known.status !== "active") throw new EntryReceiptError(410, "ENTRY_GONE", "Cette entrée a été supprimée", extra);
  if (known.reception.codeHash !== codeHash) throw new EntryReceiptError(410, "REPLACED", "Cette entrée a été modifiée : utilisez le nouveau reçu", extra);
  // The very scan already recorded, whose answer was lost: confirmed again.
  if (scanKey && known.reception.scanKey === scanKey && String(known.reception.receivedBy) === String(user._id)) return known;
  throw new EntryReceiptError(409, "ALREADY_RECEIVED", "Reçu déjà utilisé : l'argent a déjà été reçu", extra);
}

const PRINTED_FIELDS = ["amount", "enteredAmount", "enteredCurrency", "source", "category", "paymentMethod", "receivedFrom"];

/** An edited entry no longer matches its papers: those not yet scanned are dead. */
async function replaceAfterEdit(id, changedFields) {
  if (!PRINTED_FIELDS.some((field) => changedFields.includes(field))) return;
  const current = await Entry.findOne({ _id: id, "reception.status": "pending" }).select("+reception.codeHash").lean();
  if (!current) return;
  const { reception } = newReception();
  await Entry.updateOne(
    { _id: id, "reception.status": "pending", "reception.codeHash": current.reception.codeHash },
    { $set: { "reception.codeHash": reception.codeHash, "reception.codeCiphertext": reception.codeCiphertext }, $push: { "reception.formerHashes": current.reception.codeHash } },
    { timestamps: false }
  );
}

module.exports = { EntryReceiptError, codeOf, confirmReception, newReception, normalizeEntryCode, publicEntry, replaceAfterEdit };
