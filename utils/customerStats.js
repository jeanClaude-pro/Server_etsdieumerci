// What a customer bought, computed by MongoDB from the valid sales only:
// a sale cancelled, corrected or refunded is no purchase.
const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const Sale = require("../models/Sale");
const { VALID_SALE_MATCH, round2 } = require("./profitPipeline");

const purchasesPipeline = (match) => [
  { $match: { ...VALID_SALE_MATCH, ...match } },
  {
    $group: {
      _id: "$customerId",
      totalPurchases: { $sum: 1 },
      totalSpent: { $sum: "$total" },
      firstPurchaseDate: { $min: "$createdAt" },
      lastPurchaseDate: { $max: "$createdAt" },
    },
  },
];

const NONE = { totalPurchases: 0, totalSpent: 0, firstPurchaseDate: null, lastPurchaseDate: null };

/** Rewrites the totals kept on the customer. Returns the customer, or null. */
async function recalculateCustomerStats(customerId, session = null) {
  const pipeline = Sale.aggregate(purchasesPipeline({ customerId: new mongoose.Types.ObjectId(String(customerId)) }));
  const [row] = await (session ? pipeline.session(session) : pipeline);
  const stats = row ? { ...row, totalSpent: round2(row.totalSpent) } : { ...NONE };
  delete stats._id;
  return Customer.findByIdAndUpdate(customerId, { $set: stats }, { returnDocument: "after", session });
}

module.exports = { purchasesPipeline, recalculateCustomerStats };
