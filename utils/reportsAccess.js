// The reports open after the password is typed again. POST /auth/verify-password
// answers with a proof; every request for the figures must carry it. The app
// keeps it in the memory of the open page only, so a stolen session token does
// not open the reports. It is worth nothing in another session.
const jwt = require("jsonwebtoken");

const HEADER = "X-Reports-Access";
const OPTIONS = { issuer: "ets-dieu-merci-api", audience: "ets-dieu-merci-reports" };

/** `session`: req.auth. The proof ends with it at the latest. */
function issueReportsAccess(session) {
  return jwt.sign({ sid: session.jti, exp: session.exp }, process.env.JWT_SECRET, { ...OPTIONS, algorithm: "HS256" });
}

function isProof(value, session) {
  if (!value || value.length > 2048 || !session?.jti) return false;
  try {
    return jwt.verify(value, process.env.JWT_SECRET, { ...OPTIONS, algorithms: ["HS256"] }).sid === session.jti;
  } catch {
    return false;
  }
}

/** Express middleware, after the authentication and the check of the module. */
function requireReportsAccess(req, res, next) {
  if (isProof(req.get(HEADER), req.auth)) return next();
  res.locals.accessDenied = { reason: "reports_password_required" };
  const message = "Confirmez votre mot de passe pour ouvrir les rapports.";
  return res.status(403).json({ code: "REPORTS_PASSWORD_REQUIRED", error: message, message });
}

module.exports = { HEADER, issueReportsAccess, requireReportsAccess };
