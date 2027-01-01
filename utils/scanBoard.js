// What the exit scanner shows beside it: the receipts paid today that have not
// gone out yet, and those that went out today. A payment confirmed at the cash
// desk appears at once.
const Sale = require("../models/Sale");
const { VALID_SALE_MATCH } = require("./profitPipeline");
const { businessDateStart, currentBusinessDate } = require("./queryHelpers");

const LIST_LIMIT = 15;
const FIELDS = "saleId saleNumber customer.name total items.quantity createdAt receiptVerification.paymentStatus " +
  "receiptVerification.approvedAt receiptVerification.exitVerification.verified receiptVerification.exitVerification.verifiedAt " +
  "+receiptVerification.approvedBy +receiptVerification.exitVerification.verifiedBy";

function boardFilters(dayStart) {
  const valid = { ...VALID_SALE_MATCH, "receiptVerification.invalidatedAt": null };
  const since = { $gte: dayStart };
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
    paidBy: receipt.approvedBy?.username || null,
    paidAt: receipt.approvedAt || null,
    outBy: exit.verifiedBy?.username || null,
    outAt: exit.verifiedAt || null,
  };
}

async function scanBoard() {
  const filters = boardFilters(businessDateStart(currentBusinessDate()));
  const list = (filter, sort) => Sale.find(filter).select(FIELDS).sort(sort).limit(LIST_LIMIT)
    .populate("receiptVerification.approvedBy", "username")
    .populate("receiptVerification.exitVerification.verifiedBy", "username").lean();
  // Waiting: the oldest first, as the queue at the door.
  const [waiting, waitingCount, done, doneCount] = await Promise.all([
    list(filters.waiting, { "receiptVerification.approvedAt": 1 }), Sale.countDocuments(filters.waiting),
    list(filters.done, { "receiptVerification.exitVerification.verifiedAt": -1 }), Sale.countDocuments(filters.done),
  ]);
  return { waitingCount, waiting: waiting.map(boardRow), doneCount, done: done.map(boardRow) };
}

module.exports = { boardFilters, boardRow, scanBoard };
