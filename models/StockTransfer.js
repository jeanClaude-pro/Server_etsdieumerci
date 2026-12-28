const mongoose = require("mongoose");

// Stock asked for another shop by the stock manager. Nothing leaves the stock
// until an administrator approves; the approval and the stock movements are
// one transaction (utils/stockTransfers.js). The goods then leave with a
// printed slip whose code is scanned once in "Contrôle sortie".
const STATUSES = ["pending", "approved", "rejected", "cancelled"];

const EXIT_STATUSES = ["to_print", "printed", "out"];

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

const exitSchema = new mongoose.Schema(
  {
    status: { type: String, enum: EXIT_STATUSES, default: "to_print" },
    // The code itself only leaves the server on the printed slip.
    codeHash: { type: String, required: true, select: false },
    codeCiphertext: { type: String, required: true, select: false },
    prints: { type: Number, default: 0 },
    printedAt: { type: Date, default: null },
    printedByName: { type: String, default: "", maxlength: 120 },
    outAt: { type: Date, default: null },
    outBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    outByName: { type: String, default: "", maxlength: 120 },
    // The same scan sent again after a lost answer is not a second exit.
    scanKey: { type: String, default: undefined, select: false },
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
    // The requester, while nobody has decided: unique, so that a person never
    // has two requests waiting, even sent at the same instant.
    pendingOf: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined, select: false },
    // From the approval on. Absent on transfers approved before this control.
    exit: { type: exitSchema, default: undefined },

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

stockTransferSchema.index(
  { pendingOf: 1 },
  { unique: true, name: "one_pending_per_requester", partialFilterExpression: { pendingOf: { $type: "objectId" } } }
);
stockTransferSchema.index(
  { "exit.codeHash": 1 },
  { unique: true, name: "one_transfer_per_code", partialFilterExpression: { "exit.codeHash": { $type: "string" } } }
);

stockTransferSchema.statics.STATUSES = STATUSES;

module.exports = mongoose.models.StockTransfer || mongoose.model("StockTransfer", stockTransferSchema);
