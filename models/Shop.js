const mongoose = require("mongoose");

// Another shop that can receive stock from this one. Administrators define
// the list. A shop is never deleted, only closed to new transfers, so that
// the transfers already made keep their destination.
const shopSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    // Name without case, accents or double spaces: "MITWABA" and "Mitwaba" are one shop.
    nameKey: { type: String, required: true, unique: true, maxlength: 80 },
    isActive: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true, versionKey: false, collection: "shops" }
);

module.exports = mongoose.models.Shop || mongoose.model("Shop", shopSchema);
