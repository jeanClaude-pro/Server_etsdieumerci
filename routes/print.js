/**
 * Retired server-side printing.
 *
 * The server never talks to a printer: every document is printed by the
 * browser, through the printer driver of the cashier's computer. The checks
 * these routes used to make before printing (session, reprint permission,
 * voided / corrected sale, pending edit, current token) are made by
 * GET /api/sales/:id/receipt-token, which is also written to the audit log.
 *
 * The two addresses still answer because an installed copy of the app that has
 * not been updated yet keeps calling them after a sale: `safeToFallback` makes
 * it print in the browser at once. Delete this file, its line in index.js and
 * its test once every till runs the updated app.
 */
const express = require("express");
const authMiddleware = require("../middleware/auth");
const { requirePageAccess } = require("../utils/accessPolicy");

const router = express.Router();

router.use(authMiddleware, requirePageAccess("/", "/sales"));

router.post(["/receipt", "/stub"], (_req, res) => {
  res.status(410).json({
    error: "L'impression se fait désormais dans le navigateur",
    code: "BROWSER_PRINTING_ONLY",
    safeToFallback: true,
  });
});

module.exports = router;
