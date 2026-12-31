const mongoose = require("mongoose");
const { CATEGORIES, PRIORITIES, RESOURCE_TYPES } = require("../utils/notifications/registry");

// One compact document per administrator and event. It stores a reference to
// the business record and a few short display values — never the record
// itself, never translated texts (the client translates the event type).
// Notifications are a convenience, not a financial or audit record: they are
// deleted at the end of their business day (service.startNewDay, and expiresAt
// TTL) and the business data is untouched.
const notificationSchema = new mongoose.Schema(
  {
    recipient: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    type: { type: String, required: true, maxlength: 60 },
    category: { type: String, enum: CATEGORIES, required: true },
    priority: { type: String, enum: PRIORITIES, required: true },
    resourceType: { type: String, enum: RESOURCE_TYPES, required: true },
    resourceId: { type: String, default: null, maxlength: 64 },
    // At most a handful of short primitive values (see registry.cleanParams).
    params: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // Same business event ⇒ same key ⇒ at most one notification per admin.
    dedupeKey: { type: String, required: true, maxlength: 200 },
    readAt: { type: Date, default: null },
    // Removed by MongoDB once passed (TTL). Reads also exclude it at once.
    expiresAt: { type: Date, required: true },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
    minimize: true,
    collection: "notifications",
  }
);

// Duplicate protection: retried requests and outbox retries hit this index.
notificationSchema.index({ recipient: 1, dedupeKey: 1 }, { unique: true, name: "recipient_dedupe_unique" });
// History, newest first, with a stable (createdAt, _id) cursor.
notificationSchema.index({ recipient: 1, createdAt: -1, _id: -1 }, { name: "recipient_created" });
// Unread list and unread count (readAt: null) — bounded by the per-admin cap.
notificationSchema.index({ recipient: 1, readAt: 1, createdAt: -1 }, { name: "recipient_read_created" });
// Physical clean-up.
notificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "expires_ttl" });

module.exports = mongoose.models.Notification || mongoose.model("Notification", notificationSchema);
