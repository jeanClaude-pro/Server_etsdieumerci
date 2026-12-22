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
const { requirePageAccess } = require("../utils/accessPolicy");
const { clearAttempts, consumeAttempt, refundAttempt } = require("../utils/securityThrottle");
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
    permissions: user.permissions || [],
    actionPermissions: user.actionPermissions || [],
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

router.post("/login", loginLimiter, async (req, res) => {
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

// Ends THIS session on the server: the token stops working immediately,
// even if someone copied it.
router.post("/logout", sessionLimiter, authMiddleware, async (req, res) => {
  try {
    const expiresAt = new Date((req.auth.exp || Math.floor(Date.now() / 1000) + 86400) * 1000);
    await RevokedToken.updateOne(
      { jti: req.auth.jti },
      { $setOnInsert: { jti: req.auth.jti, user: req.user._id, reason: "logout", expiresAt } },
      { upsert: true }
    );
    // This session's devices stop receiving notifications (shared devices).
    await revokeSessionDevices(req.user._id, req.auth.jti);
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
// document (reports, official PDF). Issues no token and changes nothing.
const verifyPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { message: "Too many attempts. Please try again later." },
});

router.post("/verify-password", authMiddleware, verifyPasswordLimiter, async (req, res) => {
  try {
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!password || password.length > 128) {
      return res.status(400).json({ verified: false, message: "Missing password" });
    }
    const user = await User.findById(req.user._id).select("+password");
    const verified = Boolean(user && user.isActive && await verifyPassword(password, user.password));
    if (!verified) {
      res.locals.audit = { summary: { reason: "wrong_password", purpose: String(req.body?.purpose || "").slice(0, 40) } };
      // 422, not 401: a mistyped confirmation must not end the session.
      return res.status(422).json({ verified: false, message: "Invalid password" });
    }
    res.locals.audit = { summary: { purpose: String(req.body?.purpose || "").slice(0, 40) } };
    return res.json({ verified: true });
  } catch (error) {
    console.error("Password verification error:", error?.name || "Error");
    return res.status(500).json({ verified: false, message: "Internal server error" });
  }
});

// ------------------------------------------------- own account & password
//
// Opened by the Administration page permission ("/admin"), which gives a
// non-administrator access to their OWN account only. Every other account
// route stays reserved to administrators (routes/users.js).
const PASSWORD_WINDOW_MS = 15 * 60 * 1000;
const PASSWORD_FAILURES_PER_ACCOUNT = 5;
// Several people may share the shop's internet address.
const PASSWORD_FAILURES_PER_IP = 20;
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

    const accountKey = `password:account:${req.user._id}`;
    const ipKey = `password:ip:${ipKeyGenerator(req.ip)}`;
    const [byAccount, byIp] = await Promise.all([
      consumeAttempt(accountKey, { limit: PASSWORD_FAILURES_PER_ACCOUNT, windowMs: PASSWORD_WINDOW_MS }),
      consumeAttempt(ipKey, { limit: PASSWORD_FAILURES_PER_IP, windowMs: PASSWORD_WINDOW_MS }),
    ]);
    if (!byAccount.allowed || !byIp.allowed) {
      const retryAfterSeconds = Math.max(byAccount.allowed ? 0 : byAccount.retryAfterSeconds, byIp.allowed ? 0 : byIp.retryAfterSeconds);
      res.set("Retry-After", String(retryAfterSeconds));
      return refuse(429, "TOO_MANY_ATTEMPTS", "Too many attempts. Please try again later.", { retryAfterSeconds });
    }

    const user = await User.findOne({ _id: req.user._id, isActive: true }).select("+password");
    if (!user || !(await verifyPassword(currentPassword, user.password))) {
      // 422, not 401: a mistyped password must not end the session.
      return refuse(422, "WRONG_CURRENT_PASSWORD", "Le mot de passe actuel est incorrect");
    }
    // Not a guess: only wrong passwords use up the allowance.
    await Promise.all([clearAttempts(accountKey), refundAttempt(ipKey)]);

    if (await verifyPassword(newPassword, user.password)) {
      return refuse(400, "PASSWORD_UNCHANGED", "Le nouveau mot de passe doit être différent de l'actuel");
    }

    // One atomic write, valid only while the verified hash is still in place:
    // of two simultaneous changes exactly one succeeds. Raising tokenVersion
    // in the same write ends every session, this one included.
    const changed = await User.findOneAndUpdate(
      { _id: user._id, isActive: true, password: user.password },
      { $set: { password: await hashPassword(newPassword), passwordChangedAt: new Date() }, $inc: { tokenVersion: 1 } },
      { new: true }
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
