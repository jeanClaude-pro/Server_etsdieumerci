// What each scanning screen shows beside the scanner: the receipts waiting for
// it, and those handled today. A payment confirmed at the cash desk appears at
// the exit at once; an exit controlled appears at the cash desk.
//
//   payment  waiting: sold today, not paid    done: paid today
//   exit     waiting: paid today, not out     done: out today
const Sale = require("../models/Sale");
const { RECEIPT_SCANNER_CUTOFF } = require("./scanStats");
const { businessDateStart, currentBusinessDate } = require("./queryHelpers");

const LIST_LIMIT = 15;
const FIELDS = "saleId saleNumber customer.name total items.quantity createdAt receiptVerification.paymentStatus " +
  "receiptVerification.approvedAt receiptVerification.exitVerification.verified receiptVerification.exitVerification.verifiedAt " +
  "+receiptVerification.approvedBy +receiptVerification.exitVerification.verifiedBy";

function boardFilters(stage, dayStart) {
  const valid = { type: "sale", status: { $in: ["completed", "pending"] }, "receiptVerification.invalidatedAt": null };
  const since = { $gte: dayStart };
  if (stage === "payment") {
    const from = new Date(Math.max(dayStart.getTime(), new Date(RECEIPT_SCANNER_CUTOFF).getTime()));
    return {
      waiting: { ...valid, createdAt: { $gte: from }, "receiptVerification.paymentStatus": "pending" },
      done: { ...valid, "receiptVerification.approvedAt": since, "receiptVerification.paymentStatus": "approved" },
    };
  }
  return {
    waiting: { ...valid, "receiptVerification.approvedAt": since, "receiptVerification.paymentStatus": "approved", "receiptVerification.exitVerification.verified": { $ne: true } },
    done: { ...valid, "receiptVerification.exitVerification.verifiedAt": since, "receiptVerification.exitVerification.verified": true },
  };
}

function boardRow(sale) {
  const receipt = sale.receiptVerification || {};
  const exit = receipt.exitVerification || {};
  return {
    id: String(sale._id),
    receiptNumber: sale.saleId || sale.saleNumber,
    customer: sale.customer?.name || "",
    amount: sale.total,
    pieces: (sale.items || []).reduce((sum, item) => sum + (Number(item.quantity) || 0), 0),
    soldAt: sale.createdAt,
    paid: receipt.paymentStatus === "approved",
    paidBy: receipt.approvedBy?.username || null,
    paidAt: receipt.approvedAt || null,
    out: Boolean(exit.verified),
    outBy: exit.verifiedBy?.username || null,
    outAt: exit.verifiedAt || null,
  };
}

async function scanBoard(stage) {
  const filters = boardFilters(stage, businessDateStart(currentBusinessDate()));
  const doneAt = stage === "payment" ? "receiptVerification.approvedAt" : "receiptVerification.exitVerification.verifiedAt";
  // Waiting: the oldest first, as the queue at the counter.
  const waitingAt = stage === "payment" ? "createdAt" : "receiptVerification.approvedAt";
  const list = (filter, sort) => Sale.find(filter).select(FIELDS).sort(sort).limit(LIST_LIMIT)
    .populate("receiptVerification.approvedBy", "username")
    .populate("receiptVerification.exitVerification.verifiedBy", "username").lean();
  const [waiting, waitingCount, done, doneCount] = await Promise.all([
    list(filters.waiting, { [waitingAt]: 1 }), Sale.countDocuments(filters.waiting),
    list(filters.done, { [doneAt]: -1 }), Sale.countDocuments(filters.done),
  ]);
  return { waitingCount, waiting: waiting.map(boardRow), doneCount, done: done.map(boardRow) };
}

module.exports = { boardFilters, boardRow, scanBoard };
