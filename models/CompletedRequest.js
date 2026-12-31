const mongoose = require("mongoose");

// Operations already received, by the key the app sent with them
// (middleware/once.js). Dropped by MongoDB after a day.
const completedRequestSchema = new mongoose.Schema({
  _id: { type: String }, // user, operation and key
  fingerprint: { type: String, required: true },
  // Absent while the operation is running, or if the server stopped meanwhile.
  status: { type: Number, default: null },
  body: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
}, { versionKey: false });

completedRequestSchema.index({ createdAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

module.exports = mongoose.model("CompletedRequest", completedRequestSchema);
