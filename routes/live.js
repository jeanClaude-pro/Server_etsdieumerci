// What changed since the last look? Five numbers, read by every open page a
// few times per minute: cheap for the database, and valid with several server
// processes.
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const authMiddleware = require("../middleware/auth");
const LiveCounter = require("../models/LiveCounter");

const router = express.Router();

const liveLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 240, // several tabs and devices of one person
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  message: { message: "Too many requests. Please try again later." },
});

router.get("/", authMiddleware, liveLimiter, async (_req, res) => {
  try {
    const counter = await LiveCounter.findById("live").lean();
    res.set("Cache-Control", "no-store");
    return res.json({ sales: counter?.sales || 0, entries: counter?.entries || 0, expenses: counter?.expenses || 0, closings: counter?.closings || 0, transfers: counter?.transfers || 0 });
  } catch (error) {
    console.error("Live counter read failed:", error?.name || "Error");
    return res.status(503).json({ message: "Service temporarily unavailable" });
  }
});

module.exports = router;
