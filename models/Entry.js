const mongoose = require("mongoose");
const { CARRY_FORWARD, EXTERNAL } = require("../utils/entryClassification");

const entrySchema = new mongoose.Schema({
  entryId: {
    type: String,
    required: true,
    unique: true
  },
  // Core entry data
  amount: {
    type: Number,
    required: true,
    min: 0
  },
  enteredAmount: { type: Number, min: 0 },
  enteredCurrency: { type: String, enum: ["USD", "FC"], default: "USD" },
  amountUSD: { type: Number, min: 0 },
  amountFC: { type: Number, min: 0 },
  exchangeRate: { type: Number, min: 0 },
  // New money from outside (default) or yesterday's cash opening the day.
  // Set by the server only; never read from a request.
  classification: { type: String, enum: [EXTERNAL, CARRY_FORWARD], default: EXTERNAL },
  // Opening cash only. createdAt is then the start of the destination day (the
  // date every history and report uses); postedAt is when it was recorded.
  carryForward: {
    type: new mongoose.Schema({
      closing: { type: mongoose.Schema.Types.ObjectId, ref: "CashClosing", required: true },
      sourceBusinessDate: { type: String, required: true },
      destinationBusinessDate: { type: String, required: true },
      // 1 = original posting, 2+ = after an audited adjustment.
      sequence: { type: Number, required: true, min: 1 },
      postedAt: { type: Date, required: true },
      // Whole declaration, repeated on each currency's entry.
      physicalCashUSD: { type: Number, required: true, min: 0 },
      physicalCashFC: { type: Number, required: true, min: 0 },
      reversedAt: { type: Date, default: null },
      reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      reversalReason: { type: String, default: "", maxlength: 500 },
    }, { _id: false }),
    default: undefined,
  },
  source: {
    type: String,
    required: true,
    trim: true
  },
  paymentMethod: {
    type: String,
    enum: ["cash", "card", "transfer", "other"],
    default: "cash"
  },
  category: {
    type: String,
    required: true,
    trim: true
  },
  description: {
    type: String,
    required: false,
    trim: true,
    default: ""
  },
  // Who the money was received from (like your customer object)
  receivedFrom: {
    name: {
      type: String,
      required: false,
      trim: true
    },
    phone: {
      type: String,
      required: false,
      trim: true
    },
    email: {
      type: String,
      trim: true,
      default: ""
    }
  },
  // Status and audit (following your Sale pattern)
  status: {
    type: String,
    // "reversed": opening cash replaced by an audited adjustment.
    enum: ["active", "deleted", "reversed"],
    default: "active"
  },
  // The two papers of this entry and the scan that says its money is in the
  // caisse (utils/entryReceipts.js). Absent on entries recorded before it, and on
  // the starting cash. Set by the server only.
  reception: {
    type: new mongoose.Schema({
      status: { type: String, enum: ["pending", "received"], required: true },
      codeHash: { type: String, required: true, select: false },
      codeCiphertext: { type: String, required: true, select: false },
      formerHashes: { type: [String], default: undefined, select: false },
      receivedAt: { type: Date, default: null },
      receivedByName: { type: String, default: "" },
      receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, select: false },
      scanKey: { type: String, default: undefined, select: false },
    }, { _id: false }),
    default: undefined,
  },
  // Creator info
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true
  },
  // Key of the request that recorded it: sent twice, recorded once.
  requestKey: { type: String, default: undefined, select: false },
  // Editor info
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null
  },
  // Delete info (admin only)
  deletedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null
  },
  deletedAt: {
    type: Date,
    default: null
  },
  // Version history (exactly like your Sale model)
  editHistory: [{
    editedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User"
    },
    editedAt: {
      type: Date,
      default: Date.now
    },
    changes: {
      type: Map,
      of: mongoose.Schema.Types.Mixed
    },
    reason: String
  }],
}, {
  timestamps: true
});

// Indexes for performance (like your Sale model)
// NOTE: Removed duplicate index for entryId (already created by unique: true)
entrySchema.index({ createdAt: -1 });
entrySchema.index({ "receivedFrom.phone": 1 });
entrySchema.index({ source: 1 });
entrySchema.index({ status: 1, createdAt: -1 });
entrySchema.index({ paymentMethod: 1, createdAt: -1 });
entrySchema.index({ category: 1, createdAt: -1 });
entrySchema.index({ createdBy: 1, requestKey: 1 }, { unique: true, name: "one_entry_per_request", partialFilterExpression: { requestKey: { $type: "string" } } });
entrySchema.index({ "reception.codeHash": 1 }, { unique: true, name: "one_entry_per_code", partialFilterExpression: { "reception.codeHash": { $type: "string" } } });
// A closing is posted once per currency (and once more per adjustment)…
entrySchema.index(
  { "carryForward.closing": 1, enteredCurrency: 1, "carryForward.sequence": 1 },
  { unique: true, name: "carry_forward_once", partialFilterExpression: { classification: CARRY_FORWARD } }
);
// …and a day's opening balance is found directly. Several closings may open
// the same day (cash of Saturday and Sunday both put back on Monday).
entrySchema.index(
  { "carryForward.destinationBusinessDate": 1 },
  { name: "opening_by_day", partialFilterExpression: { classification: CARRY_FORWARD } }
);

// A new record still holds what the queries never select: its code stays here.
const hideSecrets = (_document, record) => {
  if (record.reception) for (const key of ["codeHash", "codeCiphertext", "formerHashes", "receivedBy", "scanKey"]) delete record.reception[key];
  return record;
};
entrySchema.set("toJSON", { transform: hideSecrets });
entrySchema.set("toObject", { transform: hideSecrets });

module.exports = mongoose.model("Entry", entrySchema);
