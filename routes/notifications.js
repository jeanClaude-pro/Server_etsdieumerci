// Administrator notification centre API.
//
// Every route requires a valid session AND the current, server-validated role
// "admin" (read from the database on each request by the auth middleware).
// No route accepts a recipient: the account is always the authenticated one,
// so an administrator can never read or change another administrator's
// notifications. There is deliberately no route that creates notifications —
// only trusted server code (utils/notifications/service.js) does.

const express = require("express");
const mongoose = require("mongoose");
const { rateLimit } = require("express-rate-limit");
const authMiddleware = require("../middleware/auth");
const RevokedToken = require("../models/RevokedToken");
const { isSessionIdle } = require("../utils/sessionActivity");
const User = require("../models/User");
const PushSubscription = require("../models/PushSubscription");
const Sale = require("../models/Sale");
const ChangeRequest = require("../models/ChangeRequest");
const Expense = require("../models/Expense");
const Entry = require("../models/Entry");
const CashClosing = require("../models/CashClosing");
const Product = require("../models/Product");
const StockTransfer = require("../models/StockTransfer");
const Creditor = require("../models/Creditor");
const { notificationConfig } = require("../utils/notifications/config");
const hub = require("../utils/notifications/hub");
const service = require("../utils/notifications/service");
const { hashEndpoint, validateSubscription } = require("../utils/notifications/webPush");
const { isSafeRoute } = require("../utils/notifications/registry");

const router = express.Router();

const MAX_DEVICES_PER_ADMIN = 10;
// Control characters (U+0000–U+001F, U+007F) become spaces in stored labels.
const withoutControlCharacters = (value) =>
  Array.from(String(value), (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 ? " " : char;
  }).join("");
const STREAM_REVALIDATE_MS = 60 * 1000;

function requireNotificationAdmin(req, res, next) {
  if (req.user?.role === "admin" && req.user.isActive !== false) return next();
  res.locals.accessDenied = { reason: "notifications_admin_only" };
  return res.status(403).json({ code: "ACCESS_DENIED", message: "Accès réservé aux administrateurs." });
}

function requireEnabled(_req, res, next) {
  if (notificationConfig().enabled) return next();
  return res.status(503).json({ code: "NOTIFICATIONS_DISABLED", message: "Notifications désactivées." });
}

const userKey = (req) => `notif:${req.user?.id || "anonymous"}`;

const readLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { code: "RATE_LIMITED", message: "Trop de requêtes. Réessayez dans un instant." },
});
const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { code: "RATE_LIMITED", message: "Trop de requêtes. Réessayez dans un instant." },
});
const deviceLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { code: "RATE_LIMITED", message: "Trop de requêtes. Réessayez plus tard." },
});
const streamLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { code: "RATE_LIMITED", message: "Trop de reconnexions." },
});

router.use(authMiddleware, requireNotificationAdmin, requireEnabled);

function notFound(res) {
  return res.status(404).json({ code: "NOT_FOUND", message: "Notification introuvable." });
}

function failure(res, error, label) {
  console.error(`Notification route error (${label}):`, error?.name || "Error");
  return res.status(500).json({ code: "ERROR", message: "Erreur du serveur." });
}

// ------------------------------------------------------------- static routes

router.get("/", readLimiter, async (req, res) => {
  try {
    const options = service.parseListQuery(req.query);
    if (options.errors.length) {
      return res.status(400).json({ code: "INVALID_QUERY", message: "Paramètres invalides.", fields: options.errors });
    }
    const [page, sync] = await Promise.all([
      service.listNotifications(req.user._id, options),
      service.syncState(req.user._id),
    ]);
    return res.json({ success: true, ...page, unread: sync.unread, rev: sync.rev });
  } catch (error) {
    return failure(res, error, "list");
  }
});

router.get("/unread-count", readLimiter, async (req, res) => {
  try {
    return res.json({ success: true, ...(await service.syncState(req.user._id)) });
  } catch (error) {
    return failure(res, error, "count");
  }
});

router.patch("/read-all", writeLimiter, async (req, res) => {
  try {
    return res.json({ success: true, ...(await service.markAllRead(req.user._id)) });
  } catch (error) {
    return failure(res, error, "read-all");
  }
});

router.delete("/read", writeLimiter, async (req, res) => {
  try {
    return res.json({ success: true, ...(await service.clearRead(req.user._id)) });
  } catch (error) {
    return failure(res, error, "clear-read");
  }
});

router.get("/preferences", readLimiter, async (req, res) => {
  try {
    return res.json({ success: true, preferences: await service.getPreferences(req.user._id) });
  } catch (error) {
    return failure(res, error, "preferences");
  }
});

router.patch("/preferences", writeLimiter, async (req, res) => {
  try {
    const update = service.parsePreferences(req.body);
    if (!update) return res.status(400).json({ code: "INVALID_PREFERENCES", message: "Préférences invalides." });
    return res.json({ success: true, preferences: await service.updatePreferences(req.user._id, update) });
  } catch (error) {
    return failure(res, error, "preferences-update");
  }
});

router.get("/push/public-key", readLimiter, (_req, res) => {
  const { push } = notificationConfig();
  return res.json({ success: true, enabled: push.enabled, publicKey: push.enabled ? push.publicKey : null });
});

router.post("/push/subscribe", deviceLimiter, async (req, res) => {
  try {
    const config = notificationConfig();
    if (!config.push.enabled) {
      return res.status(503).json({ code: "PUSH_DISABLED", message: "Notifications push non configurées." });
    }
    let subscription;
    try {
      subscription = validateSubscription(req.body?.subscription);
    } catch (error) {
      return res.status(400).json({ code: "INVALID_SUBSCRIPTION", message: "Abonnement invalide.", reason: error.message });
    }
    const lang = req.body?.lang === "en" ? "en" : "fr";
    const device = withoutControlCharacters(req.body?.device || "").trim().slice(0, 80);
    const endpointHash = hashEndpoint(subscription.endpoint);

    // Upsert by endpoint: re-subscribing refreshes keys; a device used by
    // another administrator before is moved to this account (shared device).
    await PushSubscription.updateOne(
      { endpointHash },
      {
        $set: {
          user: req.user._id,
          endpoint: subscription.endpoint,
          keys: subscription.keys,
          lang,
          device,
          sessionJti: req.auth?.jti || null,
          tokenVersion: Number(req.user.tokenVersion) || 0,
          active: true,
          failureCount: 0,
          inactiveAt: null,
          inactiveReason: null,
          expiresAt: null,
        },
      },
      { upsert: true }
    );

    // Bounded number of devices per administrator: the oldest stop first.
    const active = await PushSubscription.find({ user: req.user._id, active: true })
      .sort({ updatedAt: -1 })
      .select("_id")
      .lean();
    if (active.length > MAX_DEVICES_PER_ADMIN) {
      await service.deactivateSubscriptions(
        { _id: { $in: active.slice(MAX_DEVICES_PER_ADMIN).map((doc) => doc._id) } },
        "device_limit"
      );
    }
    res.locals.audit = { summary: { pushDevice: device || "unknown" } };
    return res.status(201).json({ success: true });
  } catch (error) {
    return failure(res, error, "subscribe");
  }
});

router.delete("/push/subscribe", deviceLimiter, async (req, res) => {
  try {
    const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint.trim() : "";
    if (!endpoint || endpoint.length > 1024) {
      return res.status(400).json({ code: "INVALID_SUBSCRIPTION", message: "Abonnement invalide." });
    }
    // Only this account's own device can be removed; unknown = already gone.
    await service.deactivateSubscriptions({ endpointHash: hashEndpoint(endpoint), user: req.user._id }, "unsubscribed");
    return res.json({ success: true });
  } catch (error) {
    return failure(res, error, "unsubscribe");
  }
});

// Live stream. The token travels in the Authorization header of a fetch()
// request — never in the URL — so it does not end up in logs or history.
router.get("/stream", streamLimiter, async (req, res) => {
  const config = notificationConfig();
  const userId = String(req.user._id);
  const stream = hub.openStream(userId, res, {
    maxPerUser: config.maxStreamsPerUser,
    maxTotal: config.maxStreams,
  });
  if (!stream) {
    return res.status(429).json({ code: "STREAMS_LIMIT", message: "Trop de connexions ouvertes." });
  }

  res.status(200);
  res.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  res.write("retry: 5000\n\n");

  const jti = req.auth?.jti;
  const expiresAtMs = req.auth?.exp ? req.auth.exp * 1000 : null;
  const session = req.auth;
  const tokenVersion = Number(req.user.tokenVersion) || 0;

  // The stream ends as soon as the session or the admin role ends.
  const revalidate = setInterval(async () => {
    try {
      if (expiresAtMs && Date.now() >= expiresAtMs) return hub.close(stream, "expired");
      const [user, revoked, idle] = await Promise.all([
        User.findById(userId).select("role isActive tokenVersion").lean(),
        jti ? RevokedToken.exists({ jti }) : null,
        jti ? isSessionIdle(session) : false,
      ]);
      if (!user || user.role !== "admin" || !user.isActive || revoked || idle ||
        (Number(user.tokenVersion) || 0) !== tokenVersion) {
        hub.close(stream, "revoked");
      }
    } catch {
      /* transient database error: keep the stream, try again later */
    }
  }, STREAM_REVALIDATE_MS);
  revalidate.unref?.();

  const cleanup = () => {
    clearInterval(revalidate);
    hub.close(stream, "client");
  };
  req.on("close", cleanup);
  res.on("close", cleanup);

  try {
    const sync = await service.syncState(req.user._id);
    hub.write(stream, "sync", sync);
  } catch {
    /* the client also asks for the count */
  }
});

// ------------------------------------------------------------ dynamic routes

router.param("id", (req, res, next, value) => {
  if (!mongoose.isObjectIdOrHexString(value)) return notFound(res);
  return next();
});

// Where a notification leads. Checks that the business record still exists
// and marks the notification read in the same step.
router.get("/:id/target", readLimiter, async (req, res) => {
  try {
    const doc = await service.findOwn(req.user._id, req.params.id);
    if (!doc) return notFound(res);
    const item = service.toClientItem(doc);
    const resourceId = doc.resourceId && mongoose.isObjectIdOrHexString(doc.resourceId) ? doc.resourceId : null;

    let exists = true;
    let route = item.route;
    switch (doc.resourceType) {
      case "saleEdit": {
        const sale = resourceId ? await Sale.findById(resourceId).select("saleEditApproval.status").lean() : null;
        exists = Boolean(sale);
        // Already decided: show the sale itself instead of an empty queue.
        if (sale && sale.saleEditApproval?.status !== "pending") route = `/sales?sale=${resourceId}`;
        break;
      }
      case "changeRequest": {
        const request = resourceId ? await ChangeRequest.findById(resourceId).select("status").lean() : null;
        exists = Boolean(request);
        // Already decided: open the queue instead of a request that is gone.
        if (request && !["pending", "applying"].includes(request.status)) route = "/admin/sale-edit-approvals";
        break;
      }
      case "sale":
        exists = Boolean(resourceId && await Sale.exists({ _id: resourceId }));
        break;
      case "expense":
        exists = Boolean(resourceId && await Expense.exists({ _id: resourceId }));
        break;
      case "entry":
        exists = Boolean(resourceId && await Entry.exists({ _id: resourceId }));
        break;
      case "cashClosing":
        exists = Boolean(resourceId && await CashClosing.exists({ _id: resourceId }));
        break;
      case "product":
        exists = Boolean(resourceId && await Product.exists({ _id: resourceId }));
        break;
      case "stockTransfer":
        exists = Boolean(resourceId && await StockTransfer.exists({ _id: resourceId }));
        break;
      case "creditor":
        exists = Boolean(resourceId && await Creditor.exists({ _id: resourceId }));
        break;
      case "user":
        exists = Boolean(resourceId && await User.exists({ _id: resourceId }));
        break;
      default:
        exists = true;
    }

    const sync = item.read ? await service.syncState(req.user._id) : await service.markRead(req.user._id, req.params.id);
    if (!exists) {
      return res.status(410).json({
        code: "RESOURCE_GONE",
        message: "L'élément concerné n'existe plus.",
        rev: sync?.rev,
        unread: sync?.unread,
      });
    }
    if (!isSafeRoute(route)) return notFound(res);
    return res.json({ success: true, route, rev: sync?.rev, unread: sync?.unread });
  } catch (error) {
    return failure(res, error, "target");
  }
});

router.patch("/:id/read", writeLimiter, async (req, res) => {
  try {
    const result = await service.markRead(req.user._id, req.params.id);
    if (!result) return notFound(res);
    return res.json({ success: true, item: result.item, rev: result.rev, unread: result.unread });
  } catch (error) {
    return failure(res, error, "read");
  }
});

router.patch("/:id/unread", writeLimiter, async (req, res) => {
  try {
    const result = await service.markUnread(req.user._id, req.params.id);
    if (!result) return notFound(res);
    return res.json({ success: true, item: result.item, rev: result.rev, unread: result.unread });
  } catch (error) {
    return failure(res, error, "unread");
  }
});

router.delete("/:id", writeLimiter, async (req, res) => {
  try {
    const result = await service.deleteNotification(req.user._id, req.params.id);
    if (!result) return notFound(res);
    return res.json({ success: true, rev: result.rev, unread: result.unread });
  } catch (error) {
    return failure(res, error, "delete");
  }
});

module.exports = router;
module.exports.requireNotificationAdmin = requireNotificationAdmin;
module.exports.MAX_DEVICES_PER_ADMIN = MAX_DEVICES_PER_ADMIN;
