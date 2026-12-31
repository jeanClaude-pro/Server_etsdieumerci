const express = require("express");
const router = express.Router();
const ShopSettings = require("../models/ShopSettings");
const authMiddleware = require("../middleware/auth");
const { enqueueNotification } = require("../utils/notifications/service");
const { requireAdmin } = require("../utils/accessPolicy");
const { businessDateStart } = require("../utils/queryHelpers");

const RECEIPT_FIELDS = ["shopName", "shopAddress", "shopNumber", "shopRegistration", "receiptFooter"];
const MAX_LENGTH = 300; // a line or two of an 80 mm receipt

const FESTIVE_TEXTS = { title: 40, subtitle: 40, wishes: 60, year: 10, message: 200 };

/** The festive message to save, or the reason why it is refused. */
function readFestive(value) {
  const refuse = (message) => ({ error: message });
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.enabled !== "boolean") return refuse("Message de fête invalide");
  const festive = { enabled: value.enabled };
  for (const [field, limit] of Object.entries(FESTIVE_TEXTS)) {
    if (typeof value[field] !== "string" || value[field].length > limit) return refuse("Un texte du message de fête est trop long");
    festive[field] = value[field].trim();
  }
  try {
    for (const field of ["start", "end"]) {
      businessDateStart(value[field]);
      festive[field] = value[field];
    }
  } catch {
    return refuse("Indiquez le premier et le dernier jour du message de fête");
  }
  if (festive.end < festive.start) return refuse("Le dernier jour du message de fête doit suivre le premier");
  if (festive.enabled && !Object.keys(FESTIVE_TEXTS).some((field) => festive[field])) return refuse("Écrivez le message de fête, ou désactivez-le");
  return { festive };
}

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

    const { festive, error } = body.festive === undefined ? {} : readFestive(body.festive);
    if (error) return res.status(400).json({ message: error });

    const settings = await getOrCreateSettings();
    if (festive) settings.festive = festive;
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
