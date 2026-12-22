const express = require("express");
const router = express.Router();
const User = require("../models/User");
const authMiddleware = require("../middleware/auth");
const { validateObjectIdParam } = require("../middleware/security");
const { PAGE_ROLES } = require("../utils/accessPolicy");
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
const { hashPassword, passwordProblem } = require("../utils/passwords");
const { normalizePhone } = require("../utils/phone");
const {
  enqueueNotification,
  revokeAllDevices,
  revokeNotificationAccess,
} = require("../utils/notifications/service");

const KNOWN_PAGES = new Set(Object.keys(PAGE_ROLES));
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

    let users = await User.find().select(
      "_id username email phone role isActive permissions actionPermissions createdAt"
    );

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

    const hashedPassword = await hashPassword(password);
    const newUser = new User({ username, email, ...(phone ? { phone } : {}), password: hashedPassword, role });
    await newUser.save();

    const userResponse = await User.findById(newUser._id).select(
      "_id username email phone role isActive permissions actionPermissions createdAt"
    );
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
      { new: true, runValidators: true }
    ).select("_id username email phone role isActive");
    res.locals.audit = { resourceId: String(target._id), summary: { target: target.username, before: target.phone || null, after: phone } };
    return res.json(updated);
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: "Ce numéro de téléphone est déjà utilisé" });
    console.error("Users route error:", error?.name || "Error");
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

    const { role } = req.body;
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
    // app is rebuilt from the new rights.
    const updated = await User.findByIdAndUpdate(
      req.params.userId,
      { $set: { role }, ...(role !== target.role ? { $inc: { tokenVersion: 1 } } : {}) },
      { new: true }
    ).select("_id username email role isActive");

    if (updated && role !== target.role) {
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

    const permissions = cleanPermissionList(req.body?.permissions, (path) => KNOWN_PAGES.has(path), 50);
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
      { new: true }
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
      { new: true }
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
      new: true,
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
