const mongoose = require("mongoose");

// Daily declaration of the cash physically counted in the shop, with the
// figures it was compared to, frozen when it was submitted. One official
// closing per business day (closingKey). What happened to it afterwards is
// kept, line by line, in CashClosingEvent.
const STATUSES = ["draft", "submitted", "validated", "rejected"];
const CARRY_FORWARD_STATUSES = ["none", "eligible", "carried_forward", "withdrawn"];
const OUTCOMES = ["balanced", "shortage", "surplus"];

const userRef = { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null };

const cashClosingSchema = new mongoose.Schema(
  {
    // Lubumbashi business day, YYYY-MM-DD: decided by the server.
    businessDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    // The business day itself for an official closing; "draft:<day>:<user>"
    // for a draft. Its unique index is what forbids two closings per day.
    closingKey: { type: String, required: true, unique: true, maxlength: 80 },
    submissionKey: { type: String, default: null, maxlength: 128, select: false },
    status: { type: String, enum: STATUSES, default: "draft" },
    declaredBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    declaredByName: { type: String, default: "", maxlength: 120 },
    observations: { type: String, default: "", maxlength: 1000 },

    // Counted cash: the original amounts, one per currency.
    physicalCashUSD: { type: Number, min: 0, default: 0 },
    physicalCashFC: { type: Number, min: 0, default: 0 },

    // Everything below is null in a draft.
    exchangeRateSnapshot: {
      rate: { type: Number, default: null },
      rateId: { type: mongoose.Schema.Types.ObjectId, ref: "ExchangeRate", default: null },
      effectiveFrom: { type: Date, default: null },
    },
    normalizedPhysicalCashUSD: { type: Number, default: null },
    normalizedPhysicalCashFC: { type: Number, default: null },
    theoreticalNetCashUSD: { type: Number, default: null },
    theoreticalNetCashFC: { type: Number, default: null },
    // Whole expected drawer valued at the closing rate…
    expectedPhysicalCashUSD: { type: Number, default: null },
    expectedPhysicalCashFC: { type: Number, default: null },
    // …and its content by currency.
    expectedNativeUSD: { type: Number, default: null },
    expectedNativeFC: { type: Number, default: null },
    // Counted cash − net cash. Read through utils/closingResult.js: the values
    // stored before calculationVersion 2 compared the count with the drawer.
    discrepancyUSD: { type: Number, default: null },
    discrepancyFC: { type: Number, default: null },
    nativeDiscrepancyUSD: { type: Number, default: null },
    nativeDiscrepancyFC: { type: Number, default: null },
    currencySplitReliable: { type: Boolean, default: null },
    // Effect of rate changes on the FC in the drawer: not a cash movement.
    rateValuationUSD: { type: Number, default: null },
    outcome: { type: String, enum: [...OUTCOMES, null], default: null },
    // Components of the calculation, for the detailed view.
    breakdown: { type: mongoose.Schema.Types.Mixed, default: null },
    calculatedAt: { type: Date, default: null },
    calculationVersion: { type: Number, default: null },

    submittedAt: { type: Date, default: null },
    validatedBy: userRef,
    validatedByName: { type: String, default: "" },
    validatedAt: { type: Date, default: null },
    rejectedBy: userRef,
    rejectedByName: { type: String, default: "" },
    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: "", maxlength: 500 },
    revision: { type: Number, default: 1 },

    // Sales, entries or expenses of the day changed after the submission.
    reviewRequired: { type: Boolean, default: false },
    reviewDetectedAt: { type: Date, default: null },

    carryForwardStatus: { type: String, enum: CARRY_FORWARD_STATUSES, default: "none" },
    carryForwardEntryIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: "Entry" }], default: [] },
    carryForwardBusinessDate: { type: String, default: null },
    carriedForwardUSD: { type: Number, default: null },
    carriedForwardFC: { type: Number, default: null },
    carriedForwardBy: userRef,
    carriedForwardByName: { type: String, default: "" },
    carriedForwardAt: { type: Date, default: null },
    // Cash taken out of the shop instead of opening another day.
    withdrawnBy: userRef,
    withdrawnByName: { type: String, default: "" },
    withdrawnAt: { type: Date, default: null },
    withdrawalNote: { type: String, default: "", maxlength: 500 },
  },
  { timestamps: true, versionKey: false, collection: "cash_closings" }
);

// Deliberately no TTL index: closings are financial records.
cashClosingSchema.index({ businessDate: -1, _id: -1 }, { name: "date_page" });
cashClosingSchema.index({ status: 1, businessDate: -1 }, { name: "status_date" });
cashClosingSchema.index({ declaredBy: 1, businessDate: -1 }, { name: "supervisor_date" });
cashClosingSchema.index({ carryForwardStatus: 1, businessDate: -1 }, { name: "carry_date" });

cashClosingSchema.index({ carryForwardBusinessDate: 1 }, { sparse: true, name: "carry_destination" });

cashClosingSchema.statics.STATUSES = STATUSES;
cashClosingSchema.statics.CARRY_FORWARD_STATUSES = CARRY_FORWARD_STATUSES;
cashClosingSchema.statics.OUTCOMES = OUTCOMES;

module.exports = mongoose.models.CashClosing || mongoose.model("CashClosing", cashClosingSchema);
