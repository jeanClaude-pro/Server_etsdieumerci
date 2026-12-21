const mongoose = require("mongoose");

// Transactional outbox: one job per business event, written in the same
// MongoDB transaction as the business change when there is one, so a rolled
// back operation never notifies anybody. A background worker claims jobs,
// creates the per-admin notifications and sends the device pushes, outside
// any transaction and after the business response was sent.
const notificationOutboxSchema = new mongoose.Schema(
  {
    eventKey: { type: String, required: true, unique: true, maxlength: 200 },
    type: { type: String, required: true, maxlength: 60 },
    resourceId: { type: String, default: null, maxlength: 64 },
    params: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // The user whose action caused the event is not notified of it.
    actor: { type: mongoose.Schema.Types.ObjectId, default: null },
    status: { type: String, enum: ["pending", "processing", "done", "failed"], default: "pending" },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    lockedUntil: { type: Date, default: null },
    lockedBy: { type: String, default: null, maxlength: 64 },
    // Phase 1 (notifications written) is idempotent through the unique
    // dedupe index; phase 2 records the devices already reached so a retry
    // never pushes twice to the same device.
    fannedOutAt: { type: Date, default: null },
    deliveredTo: { type: [String], default: undefined },
    lastError: { type: String, default: null, maxlength: 200 },
    // Set when the job finishes (24 h) or fails for good (7 days).
    expiresAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, collection: "notification_outbox" }
);

notificationOutboxSchema.index({ status: 1, nextAttemptAt: 1 }, { name: "status_next_attempt" });
notificationOutboxSchema.index({ status: 1, lockedUntil: 1 }, {
  name: "processing_lock",
  partialFilterExpression: { status: "processing" },
});
notificationOutboxSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "expires_ttl" });

module.exports = mongoose.models.NotificationOutbox || mongoose.model("NotificationOutbox", notificationOutboxSchema);
