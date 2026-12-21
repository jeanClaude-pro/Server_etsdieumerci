const mongoose = require("mongoose");

// A modification asked for by a non-administrator. Nothing changes in the
// business data until an administrator approves it; the approval then runs
// the original operation exactly as it was submitted (see
// utils/changeRequests.js). Sale edits keep their own richer queue on the sale
// itself (Sale.saleEditApproval); every other gated modification lives here.
const STATUSES = ["pending", "applying", "approved", "rejected"];

const changeRequestSchema = new mongoose.Schema(
  {
    action: { type: String, required: true, maxlength: 60 },
    resourceType: { type: String, required: true, maxlength: 30 },
    resourceId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // Short human reference shown in the queue (expense number, rate value…).
    reference: { type: String, default: "", maxlength: 120 },
    // Only one open request per record. Set while pending/applying and
    // removed when the request is decided, so the unique index below only
    // applies to open requests.
    openKey: { type: String, default: undefined, maxlength: 120 },
    // The submitted operation, replayed on approval.
    params: { type: mongoose.Schema.Types.Mixed, default: undefined },
    payload: { type: String, default: "{}", maxlength: 32 * 1024 },
    // Display only: the values before and the values asked for.
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },
    reason: { type: String, default: "", maxlength: 500 },

    status: { type: String, enum: STATUSES, default: "pending" },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    requestedByName: { type: String, default: "", maxlength: 120 },
    requestedByRole: { type: String, default: "", maxlength: 40 },
    requestedAt: { type: Date, default: Date.now },

    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedByName: { type: String, default: "", maxlength: 120 },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, default: "", maxlength: 500 },
    applyingAt: { type: Date, default: null },
    // Why the last approval attempt could not be applied (the request stays
    // pending so the administrator can retry or reject it).
    applyError: { type: String, default: "", maxlength: 300 },
  },
  { timestamps: true, versionKey: false, collection: "change_requests" }
);

changeRequestSchema.index(
  { openKey: 1 },
  { unique: true, name: "one_open_request_per_record", partialFilterExpression: { openKey: { $type: "string" } } }
);
changeRequestSchema.index({ status: 1, requestedAt: 1 }, { name: "status_requested" });
changeRequestSchema.index({ requestedBy: 1, requestedAt: -1 }, { name: "requester_recent" });

changeRequestSchema.statics.STATUSES = STATUSES;

module.exports = mongoose.models.ChangeRequest || mongoose.model("ChangeRequest", changeRequestSchema);
