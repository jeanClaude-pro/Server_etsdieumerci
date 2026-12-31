const mongoose = require("mongoose");

const shopSettingsSchema = new mongoose.Schema(
  {
    shopName: { type: String, default: "ETS. DIEU MERCI" },
    shopAddress: {
      type: String,
      default: "Av Manono Coin Munama N°39, C. Kenya, Lubumbashi",
    },
    shopNumber: {
      type: String,
      default: "+243 977 771 421 / +243 853 549 102",
    },
    shopRegistration: { type: String, default: "RCCM: 14-A-017885" },
    receiptFooter: {
      type: String,
      default: "Merci pour votre confiance ! À bientôt.",
    },
    // Message of a season, printed on the receipts from `start` to `end`
    // included (business days). After the last day it disappears by itself.
    festive: {
      enabled: { type: Boolean, default: true },
      start: { type: String, default: "2026-11-10" },
      end: { type: String, default: "2027-01-15" },
      title: { type: String, default: "★ JOYEUX NOËL ★" },
      subtitle: { type: String, default: "ET BONNE ANNÉE !" },
      wishes: { type: String, default: "Nos meilleurs vœux" },
      year: { type: String, default: "2027" },
      message: { type: String, default: "Que cette nouvelle année vous apporte joie, santé et prospérité !" },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("ShopSettings", shopSettingsSchema);
