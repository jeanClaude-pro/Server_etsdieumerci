// Payment methods: what a request may say, and what is stored.
//
// The names differ by record for historical reasons, and stored records are
// never rewritten: mobile money (M-Pesa, Airtel Money) and bank payments are
// "transfer" on a sale or an entry, and "bank" on an expense.
//
// Only "cash" is money in the drawer. An unknown method is therefore refused
// rather than guessed: guessing would move the cash expected at closing.
const SALE_PAYMENT_METHODS = Object.freeze(["cash", "card", "transfer", "other"]);
const EXPENSE_PAYMENT_METHODS = Object.freeze(["cash", "card", "bank", "other"]);

const TRANSFER_NAMES = new Set(["mpesa", "m-pesa", "bank", "transfer", "wire", "bank transfer"]);
const UNSUPPORTED_PAYMENT_METHOD = Object.freeze({
  code: "UNSUPPORTED_PAYMENT_METHOD",
  error: "Mode de paiement non pris en charge",
});

function parse(value, transferName, fallback) {
  if (value === undefined || value === null || value === "") return fallback || "cash";
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  if (["cash", "card", "other"].includes(name)) return name;
  return TRANSFER_NAMES.has(name) ? transferName : null;
}

/**
 * The stored name of a requested method, or null when it is not supported.
 * `current`: the method of the record being edited, kept when the request
 * does not mention any. A new record without a method is paid in cash.
 */
const salePaymentMethod = (value, current) => parse(value, "transfer", current);
const expensePaymentMethod = (value, current) => parse(value, "bank", current);

/** Expenses recorded as "mpesa" before the names were unified stay findable. */
function expensePaymentFilter(value) {
  if (value === "mpesa") return "mpesa";
  const name = value ? expensePaymentMethod(value) : null;
  if (!name) return undefined;
  return value === "transfer" ? { $in: ["bank", "mpesa"] } : name;
}

module.exports = {
  EXPENSE_PAYMENT_METHODS, SALE_PAYMENT_METHODS, UNSUPPORTED_PAYMENT_METHOD,
  expensePaymentFilter, expensePaymentMethod, salePaymentMethod,
};
