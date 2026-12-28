const mongoose = require("mongoose");

// Stock asked for another shop by the stock manager. Nothing leaves the stock
// until an administrator approves; the approval and the stock movements are
// one transaction (utils/stockTransfers.js).
const STATUSES = ["pending", "approved", "rejected", "cancelled"];

const itemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
    // Snapshots: the transfer stays readable after a rename or a deletion.
    name: { type: String, default: "" },
    category: { type: String, default: "" },
    unit: { type: String, default: "" },
    quantity: { type: Number, required: true, min: 0.001 },
    // Stock around the approval; null until then.
    stockBefore: { type: Number, default: null },
    stockAfter: { type: Number, default: null },
  },
  { _id: false }
);

const stockTransferSchema = new mongoose.Schema(
  {
    number: { type: String, required: true, unique: true, maxlength: 40 },
    shop: { type: mongoose.Schema.Types.ObjectId, ref: "Shop", required: true },
    shopName: { type: String, required: true, maxlength: 80 },
    items: { type: [itemSchema], validate: (items) => items.length > 0 },
    note: { type: String, default: "", maxlength: 300 },
    status: { type: String, enum: STATUSES, default: "pending" },

    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    requestedByName: { type: String, default: "", maxlength: 120 },
    requestedAt: { type: Date, default: Date.now },
    // Sent again after a lost answer: recorded once (utils/requestKey.js).
    requestKey: { type: String, default: undefined, select: false },

    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedByName: { type: String, default: "", maxlength: 120 },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, default: "", maxlength: 300 },
  },
  { timestamps: true, versionKey: false, collection: "stock_transfers" }
);

stockTransferSchema.index({ status: 1, requestedAt: -1 }, { name: "status_requested" });
stockTransferSchema.index({ requestedBy: 1, requestedAt: -1 }, { name: "requester_recent" });
stockTransferSchema.index(
  { requestedBy: 1, requestKey: 1 },
  { unique: true, name: "one_transfer_per_request", partialFilterExpression: { requestKey: { $type: "string" } } }
);

stockTransferSchema.statics.STATUSES = STATUSES;

module.exports = mongoose.models.StockTransfer || mongoose.model("StockTransfer", stockTransferSchema);
