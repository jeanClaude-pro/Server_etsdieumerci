const mongoose = require("mongoose");

// Personal details given to an administrator (utils/userDetails.js). Days are
// kept as YYYY-MM-DD.
const detailsSchema = new mongoose.Schema({
  fullName: { type: String, trim: true, maxlength: 120 },
  birthDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
  address: { type: String, trim: true, maxlength: 200 },
  emergencyName: { type: String, trim: true, maxlength: 120 },
  emergencyPhone: { type: String, match: /^\+[1-9]\d{6,14}$/ },
  hiredOn: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
  notes: { type: String, trim: true, maxlength: 500 },
}, { _id: false });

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
    // Never loaded unless asked for by name: only the administrators' routes do.
    details: { type: detailsSchema, default: undefined, select: false },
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
    // Modules and actions an administrator chose for this user
    // (utils/accessCatalogue.js). Absent: the role decides. An empty list is a
    // choice too: no module at all.
    access: {
      type: [new mongoose.Schema({ module: { type: String, required: true }, actions: { type: [String], default: [] } }, { _id: false })],
      default: undefined,
    },
    // Page and action permissions of the earlier versions. Still read, with
    // the meaning they had, until `access` is saved for the user
    // (utils/accessPolicy.formerAccess). Nothing writes them any more.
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
