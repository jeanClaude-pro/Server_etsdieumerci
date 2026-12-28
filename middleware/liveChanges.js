// Tells the open pages that sales, entries, expenses, cash closings or stock transfers changed —
// a receipt scanned, an expense paid, the cash counted. Counts after the response: it
// never delays or fails the request it follows.
const LiveCounter = require("../models/LiveCounter");

const AREAS = ["sales", "entries", "expenses", "closings", "transfers"];
const PATHS = { "cash-closings": "closings", "stock-transfers": "transfers" };
// What an approved modification may change: never a transfer, which has its own decision.
const APPROVABLE = AREAS.filter((area) => area !== "transfers");

function areasOf(originalUrl) {
  const path = String(originalUrl).split("?")[0].split("/")[2];
  const area = PATHS[path] || path;
  // An approved request may change any of them.
  return area === "approvals" ? APPROVABLE : AREAS.includes(area) ? [area] : [];
}

function liveChanges(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const areas = areasOf(req.originalUrl);
  if (areas.length) {
    res.on("finish", () => {
      if (res.statusCode >= 400) return;
      const $inc = Object.fromEntries(areas.map((area) => [area, 1]));
      const count = () => LiveCounter.updateOne({ _id: "live" }, { $inc }, { upsert: true });
      // Two first changes at once: the second finds the document created.
      count().catch((error) => (error?.code === 11000 ? count() : Promise.reject(error)))
        .catch((error) => console.error("Live counter failed:", error?.name || "Error"));
    });
  }
  next();
}

module.exports = liveChanges;
module.exports.areasOf = areasOf;
