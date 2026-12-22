const mongoose = require("mongoose");

// Append-only history of a cash closing: every step and every revision, with
// the values before and after. Written in the same transaction as the change
// it describes. Unlike the general audit journal it has no retention setting,
// and no part of the application updates or deletes it.
const TYPES = [
  "draft_created", "submitted", "resubmitted", "validated", "rejected", "corrected", "review_required",
  "review_cleared", "reconciled", "carried_forward", "withdrawn", "opening_adjusted",
];

const cashClosingEventSchema = new mongoose.Schema(
  {
    closing: { type: mongoose.Schema.Types.ObjectId, ref: "CashClosing", required: true },
    businessDate: { type: String, required: true },
    type: { type: String, enum: TYPES, required: true },
    revision: { type: Number, default: 1 },
    at: { type: Date, default: Date.now },
    // null: detected by the system.
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    actorName: { type: String, default: "", maxlength: 120 },
    actorRole: { type: String, default: "", maxlength: 40 },
    // Administrator who approved the request, when there was one.
    approvedByName: { type: String, default: "", maxlength: 120 },
    reason: { type: String, default: "", maxlength: 500 },
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },
    requestId: { type: String, default: null, maxlength: 64 },
  },
  { versionKey: false, collection: "cash_closing_events" }
);

cashClosingEventSchema.index({ closing: 1, at: -1, _id: -1 }, { name: "closing_history" });

module.exports = mongoose.models.CashClosingEvent || mongoose.model("CashClosingEvent", cashClosingEventSchema);
