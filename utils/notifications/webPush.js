// Web Push (VAPID) delivery and subscription validation.
//
// The server only ever contacts the push services of the major browsers. A
// subscription pointing anywhere else (an internal address, a lookalike
// domain, plain http) is refused at registration, so the push worker can never
// be turned into a tool that sends requests inside our network (SSRF).

const crypto = require("node:crypto");
const { notificationConfig } = require("./config");

const DEFAULT_PUSH_HOSTS = Object.freeze([
  "fcm.googleapis.com", // Chrome, Edge (Android), Samsung Internet, Opera
  "android.googleapis.com",
  "push.services.mozilla.com", // Firefox (updates.push.services.mozilla.com)
  "push.apple.com", // Safari / iOS / iPadOS (web.push.apple.com)
  "notify.windows.com", // Edge on Windows (wns2-*.notify.windows.com)
]);

function allowedHost(hostname, extraHosts = []) {
  const host = String(hostname || "").toLowerCase();
  if (!host || host.endsWith(".")) return false;
  return [...DEFAULT_PUSH_HOSTS, ...extraHosts].some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/**
 * Validates a PushSubscription JSON sent by a browser. Returns the clean
 * subscription or throws an Error with a short reason.
 */
function validateSubscription(input, extraHosts = notificationConfig().push.extraHosts) {
  if (!input || typeof input !== "object") throw new Error("subscription_required");
  const endpoint = typeof input.endpoint === "string" ? input.endpoint.trim() : "";
  if (!endpoint || endpoint.length > 1024) throw new Error("invalid_endpoint");
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("invalid_endpoint");
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("invalid_endpoint");
  }
  if (!allowedHost(url.hostname, extraHosts)) throw new Error("unsupported_push_service");

  const p256dh = typeof input.keys?.p256dh === "string" ? input.keys.p256dh.trim() : "";
  const auth = typeof input.keys?.auth === "string" ? input.keys.auth.trim() : "";
  if (!BASE64URL.test(p256dh) || p256dh.length < 80 || p256dh.length > 140) throw new Error("invalid_keys");
  if (!BASE64URL.test(auth) || auth.length < 16 || auth.length > 40) throw new Error("invalid_keys");
  const decodedKey = Buffer.from(p256dh.replace(/=+$/, ""), "base64url");
  if (decodedKey.length !== 65 || decodedKey[0] !== 0x04) throw new Error("invalid_keys");
  if (Buffer.from(auth.replace(/=+$/, ""), "base64url").length !== 16) throw new Error("invalid_keys");

  return { endpoint: url.toString(), keys: { p256dh, auth } };
}

function hashEndpoint(endpoint) {
  return crypto.createHash("sha256").update(String(endpoint)).digest("base64url");
}

/** Classifies a delivery failure: "gone" (forget the device) or "retry". */
function classifyPushError(error) {
  const status = Number(error?.statusCode) || 0;
  if (status === 404 || status === 410) return "gone";
  // Wrong/rotated VAPID keys or a malformed subscription: retrying never helps.
  if (status === 400 || status === 401 || status === 403 || status === 413) return "gone";
  return "retry";
}

let sender = null;

function defaultSender() {
  const webpush = require("web-push");
  return (subscription, payload, options) => webpush.sendNotification(subscription, payload, options);
}

/** Tests only: replace the network call. */
function setPushSenderForTests(fn) {
  sender = fn;
}

/**
 * Sends one encrypted push message. `topic` lets the push service replace an
 * undelivered message of the same group instead of queueing several.
 */
async function sendPush(subscription, payload, { ttlSeconds, urgency, topic } = {}) {
  const config = notificationConfig();
  if (!config.push.enabled) throw Object.assign(new Error("push_disabled"), { statusCode: 0 });
  const send = sender || (sender = defaultSender());
  return send(subscription, JSON.stringify(payload), {
    TTL: Math.max(0, Math.min(Number(ttlSeconds) || 0, 7 * 24 * 3600)),
    urgency: ["very-low", "low", "normal", "high"].includes(urgency) ? urgency : "normal",
    ...(topic ? { topic: String(topic).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) } : {}),
    timeout: 10_000,
    vapidDetails: {
      subject: config.push.subject,
      publicKey: config.push.publicKey,
      privateKey: config.push.privateKey,
    },
  });
}

module.exports = {
  DEFAULT_PUSH_HOSTS,
  allowedHost,
  classifyPushError,
  hashEndpoint,
  sendPush,
  setPushSenderForTests,
  validateSubscription,
};
