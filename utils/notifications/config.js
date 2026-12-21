// Notification system settings, read once from the environment.
//
// Every value has a safe default so the in-app notification centre works with
// no configuration at all. Web Push additionally needs a VAPID key pair; when
// it is missing (or WEB_PUSH_ENABLED=false) the server simply does not send
// device notifications — nothing else is affected.

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function bool(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  return !/^(0|false|no|off)$/i.test(String(value).trim());
}

function int(value, fallback, { min, max }) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

const VAPID_SUBJECT = /^(mailto:[^\s@]+@[^\s@]+\.[^\s@]+|https:\/\/[^\s]+)$/i;
// Base64url, no padding. A P-256 public key is 65 bytes (87 chars), the
// private key 32 bytes (43 chars).
const VAPID_PUBLIC = /^[A-Za-z0-9_-]{86,88}$/;
const VAPID_PRIVATE = /^[A-Za-z0-9_-]{42,44}$/;

/**
 * Reads and validates the configuration. Throws an Error whose message names
 * the faulty variable, so index.js can refuse to start with a clear reason.
 */
function loadNotificationConfig(env = process.env) {
  const read = (name, fallback, range) => {
    try {
      return int(env[name], fallback, range);
    } catch (error) {
      throw new Error(`${name} ${error.message}`, { cause: error });
    }
  };

  const config = {
    enabled: bool(env.NOTIFICATIONS_ENABLED, true),
    readRetentionMs: read("NOTIFICATION_READ_RETENTION_DAYS", 30, { min: 1, max: 365 }) * DAY_MS,
    unreadRetentionMs: read("NOTIFICATION_UNREAD_RETENTION_DAYS", 90, { min: 1, max: 365 }) * DAY_MS,
    maxPerAdmin: read("NOTIFICATION_MAX_PER_ADMIN", 1000, { min: 50, max: 10000 }),
    pageSize: read("NOTIFICATION_PAGE_SIZE", 20, { min: 5, max: 50 }),
    maxPageSize: read("NOTIFICATION_MAX_PAGE_SIZE", 50, { min: 10, max: 100 }),
    maxRetries: read("NOTIFICATION_MAX_RETRIES", 5, { min: 1, max: 20 }),
    outboxSuccessRetentionMs: read("NOTIFICATION_OUTBOX_SUCCESS_RETENTION_HOURS", 24, { min: 1, max: 720 }) * HOUR_MS,
    outboxFailedRetentionMs: read("NOTIFICATION_OUTBOX_FAILED_RETENTION_DAYS", 7, { min: 1, max: 90 }) * DAY_MS,
    inactiveSubscriptionRetentionMs:
      read("PUSH_SUBSCRIPTION_INACTIVE_RETENTION_DAYS", 90, { min: 1, max: 365 }) * DAY_MS,
    workerConcurrency: read("NOTIFICATION_WORKER_CONCURRENCY", 4, { min: 1, max: 16 }),
    maxStreamsPerUser: read("NOTIFICATION_MAX_STREAMS_PER_USER", 4, { min: 1, max: 20 }),
    maxStreams: read("NOTIFICATION_MAX_STREAMS", 200, { min: 10, max: 5000 }),
    push: {
      enabled: false,
      publicKey: "",
      privateKey: "",
      subject: "",
      // Extra push-service host suffixes, comma separated (rarely needed).
      extraHosts: String(env.WEB_PUSH_ALLOWED_HOSTS || "")
        .split(",")
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean),
    },
  };

  if (config.pageSize > config.maxPageSize) {
    throw new Error("NOTIFICATION_PAGE_SIZE must not exceed NOTIFICATION_MAX_PAGE_SIZE");
  }

  const publicKey = String(env.VAPID_PUBLIC_KEY || "").trim();
  const privateKey = String(env.VAPID_PRIVATE_KEY || "").trim();
  const subject = String(env.VAPID_SUBJECT || "").trim();
  const pushWanted = bool(env.WEB_PUSH_ENABLED, true);

  if (pushWanted && (publicKey || privateKey)) {
    if (!publicKey || !privateKey) {
      throw new Error("VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together");
    }
    if (!VAPID_PUBLIC.test(publicKey)) throw new Error("VAPID_PUBLIC_KEY is not a base64url P-256 public key");
    if (!VAPID_PRIVATE.test(privateKey)) throw new Error("VAPID_PRIVATE_KEY is not a base64url P-256 private key");
    if (!VAPID_SUBJECT.test(subject)) {
      throw new Error("VAPID_SUBJECT must be a mailto: address or an https:// URL");
    }
    config.push = { ...config.push, enabled: config.enabled, publicKey, privateKey, subject };
  }

  for (const host of config.push.extraHosts) {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) {
      throw new Error("WEB_PUSH_ALLOWED_HOSTS must be a comma separated list of host names");
    }
  }

  return Object.freeze({ ...config, push: Object.freeze(config.push) });
}

let current = null;

/** The active configuration (loaded lazily, cached). */
function notificationConfig() {
  if (!current) current = loadNotificationConfig();
  return current;
}

/** Tests only: replace the cached configuration. */
function setNotificationConfigForTests(config) {
  current = config;
}

module.exports = {
  DAY_MS,
  HOUR_MS,
  loadNotificationConfig,
  notificationConfig,
  setNotificationConfigForTests,
};
