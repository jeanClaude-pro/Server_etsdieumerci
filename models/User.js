const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    username: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
    },
    // Optional second way to sign in, set by an administrator (E.164 form).
    phone: {
      type: String,
      default: undefined,
      match: /^\+[1-9]\d{6,14}$/,
    },
    password: {
      type: String,
      required: true,
      select: false,
    },
    role: {
      type: String,
      enum: ["admin", "manager", "inventory_manager", "cashier_supervisor", "staff"],
      default: "staff",
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    permissions: {
      type: [String],
      default: [],
    },
    actionPermissions: {
      type: [String],
      default: [],
    },
    // When the password was last changed by its owner (null: never since
    // account creation). Shown to the owner only; never forces an expiry.
    passwordChangedAt: {
      type: Date,
      default: null,
    },
    // Raised to end every open session of this user at once (role change,
    // deactivation, "log out everywhere"). Tokens carry the value they were
    // issued with and are refused once it no longer matches.
    tokenVersion: {
      type: Number,
      default: 0,
    },
  },
  { timestamps: true }
);

// One account per number; accounts without a number are not concerned.
userSchema.index({ phone: 1 }, { unique: true, name: "one_account_per_phone", partialFilterExpression: { phone: { $gt: "" } } });

module.exports = mongoose.model("User", userSchema);
