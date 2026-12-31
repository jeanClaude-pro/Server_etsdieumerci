const mongoose = require("mongoose");

// Last real use of each session, so that the server itself ends the ones left
// unused (utils/sessionActivity.js). One small document per session, dropped by
// MongoDB once its token would have expired anyway.
const sessionActivitySchema = new mongoose.Schema({
  jti: { type: String, required: true, unique: true },
  lastUseAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
});

sessionActivitySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("SessionActivity", sessionActivitySchema);
