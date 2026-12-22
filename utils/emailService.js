const crypto = require("node:crypto");
const nodemailer = require("nodemailer");

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_DEDUPE_MS = 10 * 60 * 1000;
const MAX_RETRIES = 3;

function integer(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

function recipients(value) {
  const items = Array.isArray(value) ? value : String(value || "").split(",");
  return items.map((item) => String(item).trim().toLowerCase())
    .filter((item, index, values) => item && values.indexOf(item) === index);
}

function publicError(error) {
  return {
    name: String(error?.name || "Error").slice(0, 80),
    code: String(error?.code || "EMAIL_DELIVERY_FAILED").slice(0, 80),
    command: error?.command ? String(error.command).slice(0, 40) : undefined,
  };
}

function isTransient(error) {
  return ["ECONNECTION", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EDNS", "ESOCKET"].includes(error?.code) ||
    (Number(error?.responseCode) >= 400 && Number(error?.responseCode) < 500);
}

function defaultMode(env) {
  // Automated tests are never allowed to opt into a network transport.
  if (env.NODE_ENV === "test" || env.CI === "true") return "test";
  if (env.EMAIL_MODE) return String(env.EMAIL_MODE).toLowerCase();
  return env.EMAIL_HOST && env.EMAIL_USER && env.EMAIL_PASS ? "smtp" : "disabled";
}

function createEmailService({ env = process.env, transport, logger = console, now = () => Date.now() } = {}) {
  const mode = defaultMode(env);
  if (!["smtp", "test", "disabled"].includes(mode)) throw new Error("EMAIL_MODE must be smtp, test, or disabled");

  const timeout = integer(env.EMAIL_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 1_000, 60_000);
  const retries = integer(env.EMAIL_MAX_RETRIES, 1, 0, MAX_RETRIES);
  const dedupeWindow = integer(env.EMAIL_DEDUPE_WINDOW_MS, DEFAULT_DEDUPE_MS, 1_000, 86_400_000);
  const configuredRecipients = recipients(env.ADMIN_EMAILS || env.DEFAULT_ADMIN_EMAIL);
  const defaultRecipients = mode === "test" && configuredRecipients.length === 0
    ? ["integration-admin@example.invalid"]
    : configuredRecipients;
  const from = env.EMAIL_FROM || env.EMAIL_USER || (mode === "test" ? "test-sender@example.invalid" : "");

  let mailer = transport;
  if (!mailer && mode === "test") mailer = nodemailer.createTransport({ jsonTransport: true });
  if (!mailer && mode === "smtp" && env.EMAIL_HOST && env.EMAIL_USER && env.EMAIL_PASS && from) {
    mailer = nodemailer.createTransport({
      host: env.EMAIL_HOST,
      port: integer(env.EMAIL_PORT, 587, 1, 65_535),
      secure: env.EMAIL_SECURE === "true",
      auth: { user: env.EMAIL_USER, pass: env.EMAIL_PASS },
      connectionTimeout: timeout,
      greetingTimeout: timeout,
      socketTimeout: timeout,
      pool: true,
      maxConnections: 2,
      maxMessages: 100,
    });
  }

  const delivered = new Map();
  const fingerprint = (message) => String(message.dedupeKey || crypto.createHash("sha256")
    .update(JSON.stringify([message.to, message.subject, message.text, message.html]))
    .digest("base64url"));

  async function send(message = {}) {
    const requestedRecipients = recipients(message.to);
    const to = requestedRecipients.length ? requestedRecipients : defaultRecipients;
    if (mode === "disabled" || !mailer) return { status: "disabled", reason: "email_not_configured" };
    if (to.length === 0 || !from) return { status: "disabled", reason: "email_addresses_not_configured" };

    const key = fingerprint({ ...message, to });
    const previous = delivered.get(key);
    if (previous && now() - previous < dedupeWindow) return { status: "duplicate", dedupeKey: key };

    const options = {
      from: message.from || from,
      to,
      subject: String(message.subject || "").slice(0, 200),
      ...(message.text ? { text: String(message.text) } : {}),
      ...(message.html ? { html: String(message.html) } : {}),
      headers: { ...(message.headers || {}), "X-Application": "ets-dieu-merci" },
    };

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const result = await mailer.sendMail(options);
        delivered.set(key, now());
        return { status: "sent", dedupeKey: key, messageId: result?.messageId || null, recipients: to.length };
      } catch (error) {
        lastError = error;
        if (attempt >= retries || !isTransient(error)) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** attempt, 1_000)));
      }
    }

    logger.error("Email delivery failed", { ...publicError(lastError), attempts: retries + 1 });
    return { status: "failed", error: publicError(lastError) };
  }

  async function close() {
    if (typeof mailer?.close === "function") mailer.close();
  }

  return { mode, send, close };
}

let defaultService;
const emailService = () => (defaultService ||= createEmailService());
const sendEmail = (message) => emailService().send(message);
const resetEmailServiceForTests = () => { defaultService = undefined; };

module.exports = { createEmailService, emailService, publicError, resetEmailServiceForTests, sendEmail };
