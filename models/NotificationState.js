const mongoose = require("mongoose");

// One tiny document per administrator:
//   rev   — raised on every change to the admin's notifications. Clients keep
//           the highest revision they have seen and ignore anything older, so
//           a late or duplicated message can never put an old unread count
//           back on the bell or the application icon.
//   prefs — device notification preferences (the in-app centre always shows
//           everything).
const notificationStateSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    rev: { type: Number, default: 0, min: 0 },
    // Instance that made the last change (multi-instance stream relay).
    origin: { type: String, default: null, maxlength: 64 },
    // Business day (YYYY-MM-DD) whose clean start was announced (startNewDay).
    day: { type: String, default: null, maxlength: 10 },
    prefs: {
      pushEnabled: { type: Boolean, default: true },
      // Categories whose events do not produce a device notification.
      mutedCategories: { type: [String], default: [] },
      // Only high-priority events reach the device.
      highPriorityOnly: { type: Boolean, default: false },
    },
  },
  { timestamps: true, versionKey: false, collection: "notification_states" }
);

module.exports = mongoose.models.NotificationState || mongoose.model("NotificationState", notificationStateSchema);
