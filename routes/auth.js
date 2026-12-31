// routes/auth.js
const express = require("express");
const router = express.Router();
const User = require("../models/User");
const RevokedToken = require("../models/RevokedToken");
const { revokeAllDevices, revokeSessionDevices } = require("../utils/notifications/service");
const bcrypt = require("bcryptjs");
const generateToken = require("../utils/generateToken");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const authMiddleware = require("../middleware/auth");
const { normalizePhone } = require("../utils/phone");
const { asList, canAccessPage, effectiveAccess, requirePageAccess } = require("../utils/accessPolicy");
const { issueReportsAccess } = require("../utils/reportsAccess");
const { IDLE_LIMIT_MS, recordUse } = require("../utils/sessionActivity");
const { consumePasswordAttempt } = require("../utils/securityThrottle");
const {
  BCRYPT_ROUNDS,
  MAX_LENGTH,
  MIN_LENGTH,
  hashPassword,
  hashRounds,
  passwordProblem,
  verifyPassword,
} = require("../utils/passwords");

// Compared against when the email is unknown, so a wrong email takes as long
// as a wrong password and the response time does not reveal which accounts exist.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("no-account-placeholder-password", BCRYPT_ROUNDS);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  // Mobile carriers may place many legitimate users behind one CGNAT address.
  // Isolate failed-login budgets per normalized IP and account identifier.
  keyGenerator: (req) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    // The normalized number: writing it differently gives no extra attempts.
    const identifier = email || normalizePhone(req.body?.phone) || "unknown";
    return `${ipKeyGenerator(req.ip)}:${identifier.slice(0, 254)}`;
  },
  message: { message: "Too many login attempts. Please try again later." },
});

// The same address trying many accounts, a few times each.
const loginAddressLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  message: { message: "Too many login attempts. Please try again later." },
});

const sessionLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please try again later." },
});

// Helper: basic field guard
function required(...fields) {
  return fields.every((f) => typeof f === "string" && f.trim().length > 0);
}

// The only user shape ever sent to the browser. The app renders menus and
// screens from THIS (fetched from the server), never from what it stored.
function safeUser(user) {
  return {
    id: user._id.toString(),
    username: user.username,
    email: user.email,
    phone: user.phone || null,
    role: user.role,
    isActive: user.isActive,
    // Modules and actions, already decided: the app has no rule of its own.
    access: asList(effectiveAccess(user)),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

// Public self-registration is disabled. User creation is admin-only via /api/users.
router.post("/register", (_req, res) => {
  res.status(403).json({
    message:
      "L'inscription publique est désactivée. Contactez un administrateur pour créer un compte.",
  });
});

router.post("/login", loginAddressLimiter, loginLimiter, async (req, res) => {
  try {
    let { email, password } = req.body || {};
    email = typeof email === "string" ? email.trim().toLowerCase() : "";
    password = typeof password === "string" ? password : "";
    // Either an e-mail or a phone number, never both.
    const phone = email ? null : normalizePhone(req.body?.phone);
    const wrongCredentials = phone ? "Numéro de téléphone ou mot de passe incorrect" : "Invalid email or password";

    if (!required(email || phone, password) || email.length > 254 || password.length > 128 ||
        (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      return res.status(400).json({ message: "Missing credentials" });
    }

    const user = await User.findOne(phone ? { phone } : { email }).select("+password");
    if (!user) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      res.locals.audit = { summary: { reason: phone ? "unknown_phone" : "unknown_email" } };
      return res.status(401).json({ message: wrongCredentials });
    }

    const ok = await verifyPassword(password, user.password);
    if (!ok) {
      res.locals.auditActor = user;
      res.locals.audit = { summary: { reason: "wrong_password" } };
      return res.status(401).json({ message: wrongCredentials });
    }

    if (!user.isActive) {
      res.locals.auditActor = user;
      return res.status(403).json({ message: "Votre compte a été désactivé. Contactez un administrateur." });
    }

    // Upgrade older, weaker password hashes transparently on a correct login.
    try {
      if (hashRounds(user.password) < BCRYPT_ROUNDS) {
        const upgraded = await hashPassword(password);
        // Only if the hash is still the one just verified: a password changed
        // meanwhile must never be put back.
        await User.updateOne({ _id: user._id, password: user.password }, { $set: { password: upgraded } });
      }
    } catch {
      // Never block a valid login on the upgrade.
    }

    res.locals.auditActor = user;
    const token = generateToken(user);
    return res.status(200).json({ user: safeUser(user), token });
  } catch (error) {
    console.error("Login error:", error?.name || "Error");
    return res.status(500).json({ message: "Internal server error" });
  }
});

// The app asks this on start, on focus and periodically. Only the server's
// answer decides whether the session is open and what the user may see.
router.get("/session", sessionLimiter, authMiddleware, (req, res) => {
  res.set("Cache-Control", "no-store");
  return res.json({ user: safeUser(req.user), expiresAt: req.auth.exp ? req.auth.exp * 1000 : null });
});

// Per person, not per address: a whole shop shares one connection.
const activityLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  message: { message: "Too many requests. Please try again later." },
});

// The app was really used, `idleMs` milliseconds ago. A session already ended
// is refused by authMiddleware: nothing sent here can revive it.
router.post("/activity", authMiddleware, activityLimiter, async (req, res) => {
  const idleMs = req.body?.idleMs;
  if (!Number.isFinite(idleMs) || idleMs < 0 || idleMs > IDLE_LIMIT_MS) return res.status(400).json({ message: "Invalid request" });
  try {
    await recordUse(req.auth, new Date(Date.now() - idleMs));
    return res.json({ success: true });
  } catch (error) {
    console.error("Session activity error:", error?.name || "Error");
    return res.status(503).json({ message: "Service temporarily unavailable" });
  }
});

// Ends THIS session on the server: the token stops working immediately,
// even if someone copied it.
router.post("/logout", sessionLimiter, authMiddleware.evenIdle, async (req, res) => {
  try {
    // Five minutes without use: the app logs out by itself.
    const inactive = req.body?.reason === "inactivity";
    const expiresAt = new Date((req.auth.exp || Math.floor(Date.now() / 1000) + 86400) * 1000);
    await RevokedToken.updateOne(
      { jti: req.auth.jti },
      { $setOnInsert: { jti: req.auth.jti, user: req.user._id, reason: inactive ? "inactivity" : "logout", expiresAt } },
      { upsert: true }
    );
    // This session's devices stop receiving notifications (shared devices).
    // After inactivity they stay: an administrator still learns that something
    // happened, without any name or amount, and signs in to see it.
    if (inactive) res.locals.audit = { summary: { reason: "inactivity" } };
    else await revokeSessionDevices(req.user._id, req.auth.jti);
    return res.json({ success: true });
  } catch (error) {
    console.error("Logout error:", error?.name || "Error");
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// Ends EVERY session of the signed-in user (all devices).
router.post("/logout-all", sessionLimiter, authMiddleware, async (req, res) => {
  try {
    await User.updateOne({ _id: req.user._id }, { $inc: { tokenVersion: 1 } });
    await revokeAllDevices(req.user._id, "logout_all");
    return res.json({ success: true });
  } catch (error) {
    console.error("Logout-all error:", error?.name || "Error");
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// Re-confirms the signed-in user's password before a sensitive screen or
// document (reports, official PDF). Opens no session; for the reports, the
// answer carries the proof their figures require (utils/reportsAccess.js).
router.post("/verify-password", sessionLimiter, authMiddleware, async (req, res) => {
  try {
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!password || password.length > 128) {
      return res.status(400).json({ verified: false, message: "Missing password" });
    }
    // Counted per account as well as per address, in the database: a stolen
    // session cannot be used to guess the password.
    const attempt = await consumePasswordAttempt(req.user._id, ipKeyGenerator(req.ip));
    if (!attempt.allowed) {
      const { retryAfterSeconds } = attempt;
      res.set("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({ verified: false, code: "TOO_MANY_ATTEMPTS", message: "Too many attempts. Please try again later.", retryAfterSeconds });
    }
    const user = await User.findById(req.user._id).select("+password");
    const verified = Boolean(user && user.isActive && await verifyPassword(password, user.password));
    if (!verified) {
      res.locals.audit = { summary: { reason: "wrong_password", purpose: String(req.body?.purpose || "").slice(0, 40) } };
      // 422, not 401: a mistyped confirmation must not end the session.
      return res.status(422).json({ verified: false, message: "Invalid password" });
    }
    res.locals.audit = { summary: { purpose: String(req.body?.purpose || "").slice(0, 40) } };
    await attempt.succeeded();
    const opensReports = req.body?.purpose === "reports" && canAccessPage(user, "/reports");
    return res.json({ verified: true, ...(opensReports ? { reportsAccess: issueReportsAccess(req.auth) } : {}) });
  } catch (error) {
    console.error("Password verification error:", error?.name || "Error");
    return res.status(500).json({ verified: false, message: "Internal server error" });
  }
});

// ------------------------------------------------- own account & password
//
// For administrators only. Everybody else's password is changed by an
// administrator (PUT /api/users/:id/password in routes/users.js).
const PASSWORD_FIELDS = ["currentPassword", "newPassword", "confirmPassword"];

router.get("/account", sessionLimiter, authMiddleware, requirePageAccess("/admin"), (req, res) => {
  res.set("Cache-Control", "no-store");
  return res.json({
    user: safeUser(req.user),
    security: {
      passwordChangedAt: req.user.passwordChangedAt || null,
      minLength: MIN_LENGTH,
      maxLength: MAX_LENGTH,
    },
  });
});

/**
 * Changes the signed-in user's own password. The account always comes from
 * the session: a request naming any other field (user id, role…) is refused.
 */
router.post("/change-password", sessionLimiter, authMiddleware, requirePageAccess("/admin"), async (req, res) => {
  const note = (reason, extra = {}) => { res.locals.audit = { resourceId: String(req.user._id), summary: { reason, ...extra } }; };
  const refuse = (status, code, message, extra = {}) => {
    note(code);
    return res.status(status).json({ code, message, ...extra });
  };
  try {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    if (Object.keys(body).some((key) => !PASSWORD_FIELDS.includes(key)) ||
        PASSWORD_FIELDS.some((key) => typeof body[key] !== "string" || !body[key] || body[key].length > 1024)) {
      return refuse(400, "INVALID_REQUEST", "Invalid request");
    }
    const { currentPassword, newPassword, confirmPassword } = body;
    if (newPassword !== confirmPassword) {
      return refuse(400, "PASSWORD_MISMATCH", "Les deux nouveaux mots de passe ne correspondent pas");
    }
    const problem = passwordProblem(newPassword, req.user);
    if (problem) return refuse(400, problem.code, problem.message);

    const attempt = await consumePasswordAttempt(req.user._id, ipKeyGenerator(req.ip));
    if (!attempt.allowed) {
      const { retryAfterSeconds } = attempt;
      res.set("Retry-After", String(retryAfterSeconds));
      return refuse(429, "TOO_MANY_ATTEMPTS", "Too many attempts. Please try again later.", { retryAfterSeconds });
    }

    const user = await User.findOne({ _id: req.user._id, isActive: true }).select("+password");
    if (!user || !(await verifyPassword(currentPassword, user.password))) {
      // 422, not 401: a mistyped password must not end the session.
      return refuse(422, "WRONG_CURRENT_PASSWORD", "Le mot de passe actuel est incorrect");
    }
    // Not a guess: only wrong passwords use up the allowance.
    await attempt.succeeded();

    if (await verifyPassword(newPassword, user.password)) {
      return refuse(400, "PASSWORD_UNCHANGED", "Le nouveau mot de passe doit être différent de l'actuel");
    }

    // One atomic write, valid only while the verified hash is still in place:
    // of two simultaneous changes exactly one succeeds. Raising tokenVersion
    // in the same write ends every session, this one included.
    const changed = await User.findOneAndUpdate(
      { _id: user._id, isActive: true, password: user.password },
      { $set: { password: await hashPassword(newPassword), passwordChangedAt: new Date() }, $inc: { tokenVersion: 1 } },
      { returnDocument: "after" }
    ).select("_id");
    if (!changed) {
      return refuse(409, "PASSWORD_CHANGED_ELSEWHERE", "Le mot de passe vient d'être modifié par une autre demande. Reconnectez-vous.");
    }
    await revokeAllDevices(user._id, "password_changed");
    note("password_changed", { sessionsInvalidated: true });
    return res.json({ success: true, message: "Votre mot de passe a été modifié avec succès. Veuillez vous reconnecter avec votre nouveau mot de passe." });
  } catch (error) {
    console.error("Password change error:", error?.name || "Error");
    return res.status(500).json({ message: "Internal server error" });
  }
});

module.exports = router;
module.exports.safeUser = safeUser;
module.exports.BCRYPT_ROUNDS = BCRYPT_ROUNDS;
