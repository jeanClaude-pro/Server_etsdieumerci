const express = require("express");
const router = express.Router();
const User = require("../models/User");
const authMiddleware = require("../middleware/auth");
const { validateObjectIdParam } = require("../middleware/security");
const { ipKeyGenerator } = require("express-rate-limit");
const { ADMIN_PATH, PAGE_ROLES, requireAdmin } = require("../utils/accessPolicy");
const { requireAdminApproval } = require("../utils/changeRequests");

// ==================== ADMINISTRATOR APPROVAL ====================
// A non-administrator may only ask to change their own name or e-mail; the
// account changes once an administrator approves it.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function ownAccountForRequest(req) {
  if (req.params.userId !== req.user._id.toString()) return { problem: { status: 403, error: "Access denied" } };
  const account = await User.findById(req.params.userId).select("username email").lean();
  if (!account) return { problem: { status: 404, error: "User not found" } };
  return { account };
}

const accountApproval = {
  username: {
    resourceType: "user",
    async prepare(req) {
      const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
      if (!username || username.length > 80) return { status: 400, error: "Le nom d'utilisateur ne peut pas être vide" };
      const { account, problem } = await ownAccountForRequest(req);
      if (problem) return problem;
      return { resourceId: account._id, reference: account.username, before: { username: account.username }, after: { username } };
    },
  },
  profile: {
    resourceType: "user",
    async prepare(req) {
      const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
      const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
      if (username.length > 80) return { status: 400, error: "Invalid username" };
      if (email && (email.length > 254 || !EMAIL_PATTERN.test(email))) return { status: 400, error: "Invalid email" };
      if (!username && !email) return { status: 400, error: "Nothing to change" };
      const { account, problem } = await ownAccountForRequest(req);
      if (problem) return problem;
      return {
        resourceId: account._id,
        reference: account.username,
        before: { username: account.username, email: account.email },
        after: { username: username || account.username, email: email || account.email },
      };
    },
  },
};
const { hashPassword, passwordProblem, verifyPassword } = require("../utils/passwords");
const { normalizePhone } = require("../utils/phone");
const { changedDetails, parseUserDetails } = require("../utils/userDetails");
const { consumePasswordAttempt } = require("../utils/securityThrottle");
const {
  enqueueNotification,
  revokeAllDevices,
  revokeNotificationAccess,
} = require("../utils/notifications/service");

const KNOWN_PAGES = new Set(Object.keys(PAGE_ROLES));
// What the administrators' list receives; nobody else gets the details.
const ADMIN_FIELDS = "_id username email phone role isActive permissions actionPermissions createdAt details";
const ACTION_KEY = /^[a-z][a-z0-9_]{1,48}$/;

// Only known page paths / well-formed action keys are stored; anything else
// in the request is refused instead of being saved as-is.
function cleanPermissionList(value, isValid, max) {
  if (!Array.isArray(value) || value.length > max) return null;
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || !isValid(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

// This account is always hidden from other admins and cannot be modified/deleted by them.
const SUPER_ADMIN_EMAIL = String(process.env.SUPER_ADMIN_EMAIL || "").trim().toLowerCase();

router.use(authMiddleware);
router.param("userId", validateObjectIdParam("user ID"));

function isSuperAdmin(user) {
  return Boolean(SUPER_ADMIN_EMAIL && user && user.email === SUPER_ADMIN_EMAIL);
}

// Account events for the other administrators. The protected account is
// hidden from them, so changes to it are never announced.
function notifyAccountEvent(type, target, req, extra = {}) {
  if (!target || isSuperAdmin(target)) return;
  void enqueueNotification(type, {
    resourceId: target._id,
    occurrence: String(Date.now()),
    params: { username: target.username, actor: req.user.username, ...extra },
    actor: req.user._id,
  });
}

// Get current user profile
router.get("/me", async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select(
      "_id username email role isActive permissions actionPermissions"
    );
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json(user);
  } catch (error) {
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
});

// Get all users — admin only. Super-admin account is hidden from other admins.
router.get("/", async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    let users = await User.find().select(ADMIN_FIELDS);

    // Hide the super-admin account unless the requester IS the super-admin
    if (SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      users = users.filter((u) => u.email !== SUPER_ADMIN_EMAIL);
    }

    res.json(users);
  } catch (error) {
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
});

// Create new user — admin only
router.post("/", async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    const username = String(req.body?.username || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const role = req.body?.role;

    const validRoles = [
      "admin",
      "manager",
      "inventory_manager",
      "cashier_supervisor",
      "staff",
    ];
    if (!username || username.length > 80 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ message: "Invalid username or email" });
    }
    if (!validRoles.includes(role)) {
      return res.status(400).json({ message: "Invalid role" });
    }
    const phone = req.body?.phone ? normalizePhone(req.body.phone) : undefined;
    if (phone === null) return res.status(400).json({ message: "Numéro de téléphone invalide" });
    if (password.length < 8 || password.length > 128) {
      return res
        .status(400)
        .json({ message: "Le mot de passe doit comporter entre 8 et 128 caractères" });
    }
    const problem = passwordProblem(password, { username, email, phone });
    if (problem) return res.status(400).json({ code: problem.code, message: problem.message });

    const { details, error: detailsError } = req.body?.details === undefined ? { details: null } : parseUserDetails(req.body.details);
    if (detailsError) return res.status(400).json({ message: detailsError });

    const hashedPassword = await hashPassword(password);
    const newUser = new User({ username, email, ...(phone ? { phone } : {}), ...(details ? { details } : {}), password: hashedPassword, role });
    await newUser.save();

    const userResponse = await User.findById(newUser._id).select(ADMIN_FIELDS);
    notifyAccountEvent("user.created", newUser, req, { role });
    res.status(201).json(userResponse);
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({ message: error.keyPattern?.phone ? "Ce numéro de téléphone est déjà utilisé" : "Cet email est déjà utilisé" });
    }
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
});

// Update username — admin can update any user, regular users update themselves only
router.put("/:userId/username", ...requireAdminApproval("user.username", accountApproval.username, async (req, res) => {
  try {
    const username = typeof req.body?.username === "string" ? req.body.username : "";
    const targetId = req.params.userId;

    if (req.user.role !== "admin" && targetId !== req.user._id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }
    if (!username.trim() || username.trim().length > 80) {
      return res.status(400).json({ message: "Le nom d'utilisateur ne peut pas être vide" });
    }

    const target = await User.findById(targetId);
    if (!target) return res.status(404).json({ message: "User not found" });

    // Non-super-admins cannot rename the super-admin account
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }

    target.username = username.trim();
    await target.save();

    res.json({
      _id: target._id,
      username: target.username,
      email: target.email,
      role: target.role,
    });
  } catch (error) {
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
}));

// Phone number used to sign in — admin only. An empty value removes it.
router.put("/:userId/phone", async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }
    const value = req.body?.phone;
    const phone = value === "" || value === null ? null : normalizePhone(value);
    if (phone === null && value !== "" && value !== null) {
      return res.status(400).json({ message: "Numéro de téléphone invalide" });
    }
    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ message: "User not found" });
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }
    const updated = await User.findByIdAndUpdate(
      target._id,
      phone ? { $set: { phone } } : { $unset: { phone: "" } },
      { returnDocument: "after", runValidators: true }
    ).select("_id username email phone role isActive");
    res.locals.audit = { resourceId: String(target._id), summary: { target: target.username, before: target.phone || null, after: phone } };
    return res.json(updated);
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: "Ce numéro de téléphone est déjà utilisé" });
    console.error("Users route error:", error?.name || "Error");
    return res.status(500).json({ message: "Internal server error" });
  }
});

// Date of birth and other personal details, typed by an administrator. The
// request replaces them all; an empty field is removed.
router.put("/:userId/details", requireAdmin, async (req, res) => {
  try {
    const { details, error } = parseUserDetails(req.body);
    if (error) return res.status(400).json({ message: error });
    const target = await User.findById(req.params.userId).select("username email details");
    if (!target) return res.status(404).json({ message: "User not found" });
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }
    const updated = await User.findByIdAndUpdate(
      target._id,
      details ? { $set: { details } } : { $unset: { details: "" } },
      { returnDocument: "after", runValidators: true }
    ).select(ADMIN_FIELDS);
    if (!updated) return res.status(404).json({ message: "User not found" });
    res.locals.audit = { resourceId: String(target._id), summary: { target: target.username, changed: changedDetails(target.details, details) } };
    return res.json(updated);
  } catch (error) {
    console.error("Users route error:", error?.name || "Error");
    return res.status(500).json({ message: "Internal server error" });
  }
});

const RESET_FIELDS = ["adminPassword", "newPassword", "confirmPassword"];

/**
 * Gives a user a new password — administrators only, and the only way for
 * anyone else's password to change. The administrator confirms with their OWN
 * password, so a screen left open cannot be used to take over accounts. The
 * user is signed out everywhere; nothing in the answer or journal is secret.
 */
router.put("/:userId/password", requireAdmin, async (req, res) => {
  const summary = {};
  const refuse = (status, code, message, extra = {}) => {
    res.locals.audit = { resourceId: req.params.userId, summary: { ...summary, reason: code } };
    return res.status(status).json({ code, message, ...extra });
  };
  try {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    if (Object.keys(body).some((key) => !RESET_FIELDS.includes(key)) ||
        RESET_FIELDS.some((key) => typeof body[key] !== "string" || !body[key] || body[key].length > 1024)) {
      return refuse(400, "INVALID_REQUEST", "Invalid request");
    }
    const { adminPassword, newPassword, confirmPassword } = body;
    if (newPassword !== confirmPassword) {
      return refuse(400, "PASSWORD_MISMATCH", "Les deux nouveaux mots de passe ne correspondent pas");
    }
    if (req.params.userId === req.user._id.toString()) {
      return refuse(400, "OWN_ACCOUNT", "Pour votre propre mot de passe, utilisez l'onglet « Mon compte »");
    }
    const target = await User.findById(req.params.userId).select("+password");
    if (!target) return refuse(404, "USER_NOT_FOUND", "User not found");
    summary.target = target.username;
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return refuse(403, "PROTECTED_ACCOUNT", "Action non autorisée sur ce compte");
    }
    const problem = passwordProblem(newPassword, target);
    if (problem) return refuse(400, problem.code, problem.message);

    const attempt = await consumePasswordAttempt(req.user._id, ipKeyGenerator(req.ip));
    if (!attempt.allowed) {
      res.set("Retry-After", String(attempt.retryAfterSeconds));
      return refuse(429, "TOO_MANY_ATTEMPTS", "Too many attempts. Please try again later.", { retryAfterSeconds: attempt.retryAfterSeconds });
    }
    const admin = await User.findOne({ _id: req.user._id, role: "admin", isActive: true }).select("+password");
    if (!admin || !(await verifyPassword(adminPassword, admin.password))) {
      // 422, not 401: a mistyped password must not end the administrator's session.
      return refuse(422, "WRONG_ADMIN_PASSWORD", "Votre mot de passe administrateur est incorrect");
    }
    await attempt.succeeded();

    // One atomic write tied to the password just read: of two simultaneous
    // resets one succeeds and the other is told. Raising tokenVersion in the
    // same write ends every session of the user.
    const changed = await User.findOneAndUpdate(
      { _id: target._id, password: target.password },
      { $set: { password: await hashPassword(newPassword), passwordChangedAt: new Date() }, $inc: { tokenVersion: 1 } },
      { returnDocument: "after" }
    ).select("_id");
    if (!changed) {
      return refuse(409, "PASSWORD_CHANGED_ELSEWHERE", "Ce compte vient d'être modifié par une autre demande. Actualisez puis réessayez.");
    }
    await revokeAllDevices(target._id, "password_changed");
    notifyAccountEvent("user.password_reset", target, req);
    res.locals.audit = { resourceId: String(target._id), summary: { ...summary, sessionsInvalidated: true } };
    return res.json({ success: true });
  } catch (error) {
    console.error("Password reset error:", error?.name || "Error");
    return res.status(500).json({ message: "Internal server error" });
  }
});

// Update user role — admin only
router.put("/:userId/role", async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ message: "User not found" });
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }

    if (target._id.toString() === req.user._id.toString()) {
      return res.status(400).json({ message: "Vous ne pouvez pas modifier votre propre rôle" });
    }

    const role = req.body?.role;
    const validRoles = [
      "admin",
      "manager",
      "inventory_manager",
      "cashier_supervisor",
      "staff",
    ];
    if (!validRoles.includes(role)) {
      return res.status(400).json({ message: "Invalid role" });
    }

    // A new role ends the user's open sessions: they sign in again and the
    // app is rebuilt from the new rights. The pages and actions granted one by
    // one belonged to the former role and would replace those of the new one
    // (accessPolicy.canAccessPage), so the user starts with the new role's own.
    const updated = await User.findByIdAndUpdate(
      req.params.userId,
      role === target.role ? {} : { $set: { role, permissions: [], actionPermissions: [] }, $inc: { tokenVersion: 1 } },
      { returnDocument: "after" }
    ).select("_id username email role isActive permissions actionPermissions");
    if (!updated) return res.status(404).json({ message: "User not found" });
    res.locals.audit = {
      resourceId: String(target._id),
      summary: { target: target.username, before: target.role, after: role, customPermissionsRemoved: role !== target.role && Boolean(target.permissions?.length || target.actionPermissions?.length) },
    };

    if (role !== target.role) {
      // An administrator who loses the role loses notifications at once:
      // devices, live streams and notification history.
      if (target.role === "admin") await revokeNotificationAccess(target._id, "role_changed");
      notifyAccountEvent("user.role_changed", updated, req, { fromRole: target.role, toRole: role });
    }

    res.json(updated);
  } catch (error) {
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
});

// Toggle active status — admin only
router.put("/:userId/status", async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }

    if (user._id.toString() === req.user._id.toString()) {
      return res.status(400).json({ message: "Vous ne pouvez pas désactiver votre propre compte" });
    }

    user.isActive = !user.isActive;
    // Deactivation (and reactivation) ends every open session at once.
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
    await user.save();
    if (!user.isActive) await revokeNotificationAccess(user._id, "deactivated");
    notifyAccountEvent(user.isActive ? "user.reactivated" : "user.deactivated", user, req);

    res.json({
      message: `User ${user.isActive ? "activated" : "deactivated"} successfully`,
      user: {
        _id: user._id,
        username: user.username,
        email: user.email,
        role: user.role,
        isActive: user.isActive,
      },
    });
  } catch (error) {
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
});

// Delete user — admin only
router.delete("/:userId", async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }
    if (req.params.userId === req.user._id.toString()) {
      return res.status(400).json({ message: "Vous ne pouvez pas supprimer votre propre compte" });
    }

    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ message: "User not found" });
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }

    await User.findByIdAndDelete(req.params.userId);
    await revokeNotificationAccess(target._id, "deleted");
    notifyAccountEvent("user.deleted", target, req);
    res.json({ message: "User deleted successfully" });
  } catch (error) {
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
});

// Update page permissions — admin only
router.put("/:userId/permissions", async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    // "/admin" belongs to the administrator role: it is never stored for anyone.
    const permissions = cleanPermissionList(req.body?.permissions, (path) => KNOWN_PAGES.has(path), 50)?.filter((path) => path !== ADMIN_PATH);
    if (!permissions) {
      return res.status(400).json({ message: "Permissions must be an array" });
    }

    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ message: "User not found" });
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }

    const updated = await User.findByIdAndUpdate(
      req.params.userId,
      { permissions },
      { returnDocument: "after" }
    ).select("_id username email role isActive permissions actionPermissions");

    res.json(updated);
  } catch (error) {
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
});

// Update action permissions — admin only
router.put("/:userId/actions", async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    const actionPermissions = cleanPermissionList(req.body?.actionPermissions, (key) => ACTION_KEY.test(key), 50);
    if (!actionPermissions) {
      return res.status(400).json({ message: "actionPermissions must be an array" });
    }

    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ message: "User not found" });
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }

    const updated = await User.findByIdAndUpdate(
      req.params.userId,
      { actionPermissions },
      { returnDocument: "after" }
    ).select("_id username email role isActive permissions actionPermissions");

    res.json(updated);
  } catch (error) {
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
});

// Update profile (username/email) — own account or admin
router.put("/:userId/profile", ...requireAdminApproval("user.profile", accountApproval.profile, async (req, res) => {
  try {
    const username = typeof req.body?.username === "string" ? req.body.username : "";
    const email = typeof req.body?.email === "string" ? req.body.email : "";
    const targetId = req.params.userId;

    if (req.user.role !== "admin" && targetId !== req.user._id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }

    const target = await User.findById(targetId);
    if (!target) return res.status(404).json({ message: "User not found" });
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }

    const updateData = {};
    if (username.trim()) {
      if (username.trim().length > 80) return res.status(400).json({ message: "Invalid username" });
      updateData.username = username.trim();
    }
    if (email) {
      const cleanEmail = String(email).trim().toLowerCase();
      if (cleanEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ message: "Invalid email" });
      }
      updateData.email = cleanEmail;
    }

    const updated = await User.findByIdAndUpdate(targetId, updateData, {
      returnDocument: "after",
    }).select("_id username email role isActive");

    res.json(updated);
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({ message: "Email already exists" });
    }
    console.error("Users route error:", error?.name || "Error");
    res.status(500).json({ message: "Internal server error" });
  }
}));

// End every open session of a user (lost phone, shared computer, suspected
// misuse) — admin only. The user must sign in again on every device.
router.post("/:userId/revoke-sessions", async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }
    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ message: "User not found" });
    if (target.email === SUPER_ADMIN_EMAIL && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: "Action non autorisée sur ce compte" });
    }
    await User.updateOne({ _id: target._id }, { $inc: { tokenVersion: 1 } });
    await revokeAllDevices(target._id, "sessions_revoked");
    res.locals.audit = { resourceId: target._id.toString(), summary: { target: target.email } };
    return res.json({ success: true });
  } catch (error) {
    console.error("Revoke sessions error:", error?.name || "Error");
    return res.status(500).json({ message: "Internal server error" });
  }
});

module.exports = router;
