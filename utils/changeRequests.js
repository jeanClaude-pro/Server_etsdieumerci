// Administrator approval for every modification made by a non-administrator.
//
// A protected route is declared with requireAdminApproval(action, policy,
// handler). For an administrator the handler runs at once, as before. For
// anyone else nothing is changed: the request is checked (the same rights the
// handler enforces), stored as a ChangeRequest and answered with 202
// "en attente d'approbation". When an administrator approves it, the stored
// operation is replayed through the very same handler, with the identity of
// the person who asked, so every business rule, stock movement, notification
// and history entry is produced exactly as if it had been allowed directly.
//
// Sale edits keep their dedicated queue on the sale (saleEditApproval, with a
// before/after item comparison); everything else goes through this module.

const mongoose = require("mongoose");
const ChangeRequest = require("../models/ChangeRequest");
const User = require("../models/User");
const { canAccessPage } = require("./accessPolicy");
const { enqueueNotification } = require("./notifications/service");

const PENDING_MESSAGE = "Demande envoyée — en attente d'approbation administrateur";
const DUPLICATE_MESSAGE = "Une demande de modification est déjà en attente pour cet élément";
const MAX_PAYLOAD = 32 * 1024;
// An approval interrupted mid-way (server restart) may be retried after this.
const STALE_APPLYING_MS = 2 * 60 * 1000;

const ACTIONS = new Map();

const isAdmin = (user) => user?.role === "admin" && user.isActive !== false;
const clean = (value, max = 500) => String(value ?? "").trim().slice(0, max);

function serializePayload(body) {
  try {
    const text = JSON.stringify(body && typeof body === "object" ? body : {});
    return text.length <= MAX_PAYLOAD ? text : null;
  } catch {
    return null;
  }
}

function routeParams(params = {}) {
  return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, clean(value, 64)]));
}

/**
 * Declares a modification that only an administrator may apply directly.
 *
 * policy.resourceType  record family ("expense", "exchangeRate", "sale", "user")
 * policy.pages         optional: pages the requester must still be allowed on
 *                      when the request is approved
 * policy.applies(req)  optional: false lets the request through unchanged
 *                      (e.g. only some sale edits use this queue)
 * policy.prepare(req)  validates the request for a non-administrator and
 *                      describes it: { resourceId, reference, before, after,
 *                      reason } or { status, error } to refuse it now
 */
function requireAdminApproval(action, policy, handler) {
  if (ACTIONS.has(action)) throw new Error(`Approval action declared twice: ${action}`);
  ACTIONS.set(action, { action, policy, handler });

  const gate = async (req, res, next) => {
    try {
      if (isAdmin(req.user)) return next();
      if (policy.applies && !(await policy.applies(req))) return next();

      const prepared = (await policy.prepare(req)) || {};
      if (prepared.error) return res.status(prepared.status || 400).json({ error: prepared.error });

      const payload = serializePayload(req.body);
      if (payload === null) return res.status(413).json({ error: "Demande trop volumineuse" });

      const resourceId = prepared.resourceId ? String(prepared.resourceId) : null;
      const reference = clean(prepared.reference, 120);
      const request = await ChangeRequest.create({
        action,
        resourceType: policy.resourceType,
        resourceId,
        reference,
        openKey: `${policy.resourceType}:${resourceId || "new"}`,
        params: routeParams(req.params),
        payload,
        before: prepared.before ?? null,
        after: prepared.after ?? null,
        reason: clean(prepared.reason),
        status: "pending",
        requestedBy: req.user._id,
        requestedByName: clean(req.user.username, 120),
        requestedByRole: clean(req.user.role, 40),
        requestedAt: new Date(),
      });

      res.locals.audit = {
        ...(res.locals.audit || {}),
        pendingApproval: true,
        ...(resourceId ? { resourceId } : {}),
        summary: { ...(res.locals.audit?.summary || {}), pendingApproval: true, requestId: String(request._id) },
      };
      void enqueueNotification("approval.requested", {
        resourceId: request._id,
        occurrence: String(request._id),
        params: { action, requestedBy: req.user.username, reference },
        actor: req.user._id,
      });
      return res.status(202).json({
        success: true,
        pendingApproval: true,
        requestId: String(request._id),
        message: PENDING_MESSAGE,
      });
    } catch (error) {
      if (error?.code === 11000) return res.status(409).json({ error: DUPLICATE_MESSAGE });
      if (error?.name === "CastError") return res.status(400).json({ error: "Identifiant invalide" });
      console.error(`Approval request failed (${action}):`, error?.message || error);
      return res.status(500).json({ error: "Impossible d'enregistrer la demande" });
    }
  };

  return [gate, handler];
}

// Collects what a route handler answers, without any network response.
function captureResponse() {
  const res = {
    statusCode: 200,
    body: undefined,
    locals: {},
    headersSent: false,
    status(code) { res.statusCode = code; return res; },
    json(value) { res.body = value; res.headersSent = true; return res; },
    send(value) { res.body = value; res.headersSent = true; return res; },
    set() { return res; },
    setHeader() { return res; },
    end() { res.headersSent = true; return res; },
  };
  return res;
}

function errorText(body) {
  if (!body) return "";
  if (typeof body === "string") return body.slice(0, 300);
  return clean(body.error || body.message || "", 300);
}

function requestId(value) {
  if (!mongoose.isObjectIdOrHexString(value)) throw new ApprovalError(400, "Identifiant de demande invalide");
  return new mongoose.Types.ObjectId(String(value));
}

class ApprovalError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

/** Rejects a pending request. Nothing in the business data changes. */
async function rejectChangeRequest(id, admin, note) {
  const reviewed = await ChangeRequest.findOneAndUpdate(
    { _id: requestId(id), status: "pending" },
    {
      $set: {
        status: "rejected",
        reviewedBy: admin._id,
        reviewedByName: clean(admin.username, 120),
        reviewedAt: new Date(),
        reviewNote: clean(note),
      },
      $unset: { openKey: "" },
    },
    { returnDocument: "after" }
  ).lean();
  if (!reviewed) throw new ApprovalError(409, "Cette demande n'est plus en attente");
  return reviewed;
}

/**
 * Approves a pending request: replays the stored operation through the
 * original handler as the requester. When the operation is refused (the record
 * changed meanwhile, not enough stock…) nothing is applied and the request
 * stays pending with the reason, so the administrator can reject it.
 */
async function approveChangeRequest(id, admin, note, { ip } = {}) {
  const now = new Date();
  const claimed = await ChangeRequest.findOneAndUpdate(
    {
      _id: requestId(id),
      $or: [
        { status: "pending" },
        { status: "applying", applyingAt: { $lt: new Date(now.getTime() - STALE_APPLYING_MS) } },
      ],
    },
    { $set: { status: "applying", applyingAt: now } },
    { returnDocument: "after" }
  ).lean();
  if (!claimed) throw new ApprovalError(409, "Cette demande n'est plus en attente");

  const backToPending = async (message) => {
    await ChangeRequest.updateOne(
      { _id: claimed._id, status: "applying" },
      { $set: { status: "pending", applyingAt: null, applyError: clean(message, 300) } }
    );
  };

  const entry = ACTIONS.get(claimed.action);
  if (!entry) {
    await backToPending("Type de demande inconnu");
    throw new ApprovalError(409, "Type de demande inconnu; rejetez cette demande");
  }

  const requesterDoc = await User.findById(claimed.requestedBy).lean();
  if (!requesterDoc || requesterDoc.isActive === false) {
    const message = "Le compte du demandeur n'existe plus ou est désactivé; rejetez cette demande";
    await backToPending(message);
    throw new ApprovalError(409, message);
  }
  const requester = {
    ...requesterDoc,
    id: String(requesterDoc._id),
    userId: String(requesterDoc._id),
    // Managers can no longer ask for a validation; a request already waiting
    // can still be decided, by the administrator who is deciding it now.
    canValidate: requesterDoc.role === "admin" || requesterDoc.role === "manager",
    isAdmin: requesterDoc.role === "admin",
  };
  const pages = entry.policy.pages || [];
  if (pages.length && !pages.some((page) => canAccessPage(requester, page))) {
    const message = "Le demandeur n'a plus accès à cette opération; rejetez cette demande";
    await backToPending(message);
    throw new ApprovalError(409, message);
  }

  let body;
  try {
    body = JSON.parse(claimed.payload || "{}");
  } catch {
    await backToPending("Demande illisible");
    throw new ApprovalError(409, "Demande illisible; rejetez cette demande");
  }

  const replayReq = {
    method: "REPLAY",
    params: { ...(claimed.params || {}) },
    query: {},
    body,
    headers: {},
    ip,
    user: requester,
    approval: { requestId: String(claimed._id), approvedBy: admin.username },
    get: () => undefined,
    header: () => undefined,
  };
  const replayRes = captureResponse();
  try {
    await entry.handler(replayReq, replayRes);
  } catch (error) {
    await backToPending(error?.message || "Erreur");
    throw new ApprovalError(500, "Échec de l'application de la modification");
  }

  if (replayRes.statusCode >= 400) {
    const detail = errorText(replayRes.body) || `Erreur ${replayRes.statusCode}`;
    await backToPending(detail);
    throw new ApprovalError(409, `La modification n'a pas pu être appliquée : ${detail}`, { detail });
  }

  const approved = await ChangeRequest.findOneAndUpdate(
    { _id: claimed._id, status: "applying" },
    {
      $set: {
        status: "approved",
        reviewedBy: admin._id,
        reviewedByName: clean(admin.username, 120),
        reviewedAt: new Date(),
        reviewNote: clean(note),
        applyError: "",
        applyingAt: null,
      },
      $unset: { openKey: "" },
    },
    { returnDocument: "after" }
  ).lean();
  return { request: approved || { ...claimed, status: "approved" }, result: replayRes.body, entry };
}

function isApprovalAction(action) {
  return ACTIONS.has(action);
}

module.exports = {
  ApprovalError,
  DUPLICATE_MESSAGE,
  PENDING_MESSAGE,
  approveChangeRequest,
  isApprovalAction,
  rejectChangeRequest,
  requireAdminApproval,
  // exported for tests
  _actions: ACTIONS,
};
