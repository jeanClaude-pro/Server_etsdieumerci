const mongoose = require("mongoose");

// Failed-attempt counters kept in the database, so the limit holds across
// several server instances and restarts. Temporary by nature: MongoDB drops
// each counter by itself once its window is over. Holds no secret.
const securityThrottleSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, maxlength: 200 },
    count: { type: Number, default: 0 },
    resetAt: { type: Date, required: true },
  },
  { versionKey: false, collection: "security_throttles" }
);

securityThrottleSchema.index({ resetAt: 1 }, { expireAfterSeconds: 0, name: "reset_ttl" });

module.exports = mongoose.models.SecurityThrottle || mongoose.model("SecurityThrottle", securityThrottleSchema);
