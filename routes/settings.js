const express = require("express");
const router = express.Router();
const ShopSettings = require("../models/ShopSettings");
const authMiddleware = require("../middleware/auth");
const { enqueueNotification } = require("../utils/notifications/service");
const { requireAdmin } = require("../utils/accessPolicy");

const RECEIPT_FIELDS = ["shopName", "shopAddress", "shopNumber", "shopRegistration", "receiptFooter"];
const MAX_LENGTH = 300; // a line or two of an 80 mm receipt

router.use(authMiddleware);

async function getOrCreateSettings() {
  let settings = await ShopSettings.findOne();
  if (!settings) {
    settings = await ShopSettings.create({});
  }
  return settings;
}

// GET receipt settings — all authenticated users (needed to populate receipts)
router.get("/receipt", async (req, res) => {
  try {
    const settings = await getOrCreateSettings();
    res.json(settings);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// PUT receipt settings — admin only
router.put("/receipt", requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const given = RECEIPT_FIELDS.filter((field) => body[field] !== undefined);
    if (given.some((field) => typeof body[field] !== "string" || body[field].length > MAX_LENGTH)) {
      return res.status(400).json({ message: `Chaque ligne du reçu est un texte de ${MAX_LENGTH} caractères au plus` });
    }

    const settings = await getOrCreateSettings();
    for (const field of given) settings[field] = body[field];

    await settings.save();
    void enqueueNotification("config.receipt_settings_changed", {
      resourceId: settings._id,
      occurrence: String(Date.now()),
      params: { actor: req.user.username },
      actor: req.user._id,
    });
    res.json(settings);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Internal server error" });
  }
});

module.exports = router;
