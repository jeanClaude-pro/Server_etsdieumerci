const mongoose = require("mongoose");

// A browser/device registered for Web Push by an administrator. One account
// may have several devices; one device endpoint belongs to one account at a
// time (re-subscribing from another account on a shared device moves it).
const pushSubscriptionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // SHA-256 of the endpoint: unique lookup key without indexing a long URL.
    endpointHash: { type: String, required: true, unique: true },
    endpoint: { type: String, required: true, maxlength: 1024, select: false },
    keys: {
      p256dh: { type: String, required: true, maxlength: 140 },
      auth: { type: String, required: true, maxlength: 40 },
    },
    lang: { type: String, enum: ["fr", "en"], default: "fr" },
    // Short device description shown in settings (never used for decisions).
    device: { type: String, default: "", maxlength: 80 },
    // Session that registered the device: logging out of that session (or
    // ending all sessions) stops deliveries to it.
    sessionJti: { type: String, default: null, maxlength: 64 },
    tokenVersion: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
    failureCount: { type: Number, default: 0 },
    lastSuccessAt: { type: Date, default: null },
    lastFailureAt: { type: Date, default: null },
    inactiveAt: { type: Date, default: null },
    inactiveReason: { type: String, default: null, maxlength: 40 },
    // Set only once inactive: MongoDB removes the record after the retention.
    expiresAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false, collection: "push_subscriptions" }
);

pushSubscriptionSchema.index({ user: 1, active: 1 }, { name: "user_active" });
pushSubscriptionSchema.index({ sessionJti: 1 }, { name: "session_jti", sparse: true });
pushSubscriptionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "expires_ttl" });

module.exports = mongoose.models.PushSubscription || mongoose.model("PushSubscription", pushSubscriptionSchema);
