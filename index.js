require("dotenv").config();

// Production keeps errors and warnings in the server logs but drops debug
// chatter (console.log / console.debug), so no internal detail is printed by
// accident. Set DEBUG_LOGS=true temporarily to see it again.
if (process.env.NODE_ENV === "production" && process.env.DEBUG_LOGS !== "true") {
  console.log = () => {};
  console.debug = () => {};
}
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const morgan = require("morgan");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const { preventNoSqlInjection } = require("./middleware/security");
const auditTrail = require("./middleware/auditTrail");
const { validateReceiptTokenConfiguration } = require("./utils/receiptTokenCrypto");
const { notificationConfig } = require("./utils/notifications/config");
const { auditRetentionDays, startAuditCleanup } = require("./utils/auditRetention");

try {
  validateReceiptTokenConfiguration();
  auditRetentionDays();
  // Notification settings (retention, limits, VAPID keys) are checked now so
  // a bad value stops the start instead of failing later in the background.
  const notifications = notificationConfig();
  if (notifications.enabled && !notifications.push.enabled) {
    console.warn("Notifications: Web Push is not configured (VAPID keys missing); in-app notifications only.");
  }
} catch (error) {
  console.error(`Server configuration error: ${error.message}`);
  process.exit(1);
}

const app = express();
const printRoutes = require('./routes/print');

const isProduction = process.env.NODE_ENV === "production";
const requiredSecrets = ["MONGO_URI", "JWT_SECRET", "RECEIPT_TOKEN_ENCRYPTION_KEY"];
const missingSecrets = requiredSecrets.filter((name) => !process.env[name]);
if (missingSecrets.length) {
  console.error(`Server configuration error: missing ${missingSecrets.join(", ")}`);
  process.exit(1);
}
if (process.env.JWT_SECRET.length < 32) {
  console.error("Server configuration error: JWT_SECRET must be at least 32 characters");
  process.exit(1);
}
// The example of .env.example is public: anyone could sign a session with it.
if (isProduction && /change-me/i.test(process.env.JWT_SECRET)) {
  console.error("Server configuration error: JWT_SECRET is still the example value");
  process.exit(1);
}
// One forgotten background task must not stop the till for everybody.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason?.stack || reason);
});

// Middleware
app.disable("x-powered-by");
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 1);
if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 10) {
  console.error("Server configuration error: TRUST_PROXY_HOPS must be an integer from 0 to 10");
  process.exit(1);
}
app.set("trust proxy", trustProxyHops);
app.use(helmet({ crossOriginResourcePolicy: { policy: "same-site" } }));
// Before everything that may refuse a request, so that the app can read the
// refusal (429, 413…) instead of taking it for a lost connection.
const configuredOrigins = (process.env.CLIENT_URL || "").split(",").map((value) => value.trim().replace(/\/$/, "")).filter(Boolean);
const developmentOrigins = ["http://localhost:5173", "http://127.0.0.1:5173"];
const allowedOrigins = new Set(isProduction ? configuredOrigins : [...developmentOrigins, ...configuredOrigins]);
if (isProduction && allowedOrigins.size === 0) {
  console.error("Server configuration error: CLIENT_URL is required in production");
  process.exit(1);
}

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin.replace(/\/$/, ""))) return callback(null, true);
    return callback(new Error("Origin not allowed by CORS"));
  },
  methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
  allowedHeaders: ["Authorization", "Content-Type", "Accept", "X-Requested-With", "X-Idempotency-Key", "X-Reports-Access"],
  credentials: false,
  optionsSuccessStatus: 200,
}));

app.use((req, res, next) => {
  if (!isProduction || req.secure || req.get("x-forwarded-proto") === "https") return next();
  if (req.method === "GET" || req.method === "HEAD") {
    return res.redirect(308, `https://${req.get("host")}${req.originalUrl}`);
  }
  return res.status(426).json({ message: "HTTPS required" });
});

app.use(express.json({ limit: "256kb" }));
app.use((error, _req, res, next) => {
  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Invalid JSON request" });
  }
  if (error?.type === "entity.too.large") {
    return res.status(413).json({ message: "Request payload too large" });
  }
  next(error);
});
// A request without a body reads as an empty one, never as an error.
app.use((req, _res, next) => { req.body ??= {}; next(); });
// Production: one short line per request, without user agents or referrers.
app.use(morgan(isProduction ? ":remote-addr :method :url :status :response-time ms" : "dev"));

// Cap on API traffic per IP address so the server cannot be flooded or
// scraped. Generous enough for a whole shop behind one internet connection.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.API_RATE_LIMIT_PER_MINUTE) || 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please try again later." },
  // Health probes contain no business data and have their own tiny client-side
  // backoff. Keeping them outside the shared-IP budget avoids false outages
  // for shops behind carrier-grade NAT.
  // CORS preflights are answered by the browser's own checks: counting them
  // would halve the budget and turn a 429 into an apparent outage.
  // The live counter has its own limit, per person (routes/live.js).
  skip: (req) => req.path === "/health" || req.path === "/live" || req.method === "OPTIONS",
});
app.use("/api", apiLimiter);
// API answers carry live business data: never let a browser or proxy cache them.
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
// Security journal: observes every API request once its response is sent.
app.use("/api", auditTrail);
app.use(preventNoSqlInjection);

// Lightweight, uncached reachability check. A successful response proves that
// DNS, TLS, CORS, the reverse proxy and this Express process are all reachable.
app.get("/api/health", (_req, res) => {
  res.set("Cache-Control", "no-store");
  return res.status(200).json({ status: "ok" });
});

// Env variables
const PORT = process.env.PORT || 5000;

function getMongoUri() {
  const uri = process.env.MONGO_URI;
  const parsed = new URL(uri);

  // This network's DNS proxy returns EBADRESP for Atlas SRV queries. Use the
  // equivalent seed list for this cluster so Node does ordinary A/AAAA lookups.
  if (parsed.protocol !== "mongodb+srv:" || parsed.hostname !== "cluster0.dckjabm.mongodb.net") {
    return uri;
  }

  const hosts = [
    "ac-rchorki-shard-00-00.dckjabm.mongodb.net:27017",
    "ac-rchorki-shard-00-01.dckjabm.mongodb.net:27017",
    "ac-rchorki-shard-00-02.dckjabm.mongodb.net:27017",
  ].join(",");
  const params = new URLSearchParams(parsed.searchParams);
  params.set("tls", "true");
  params.set("authSource", "admin");
  params.set("replicaSet", "atlas-9ou3vz-shard-0");

  return `mongodb://${parsed.username}:${parsed.password}@${hosts}${parsed.pathname}?${params}`;
}

const MONGO_URI = getMongoUri();

// ====== Use Routes ======
app.use(["/api/sales", "/api/entries", "/api/expenses", "/api/approvals"], require("./middleware/cashClosingWatch"));
app.use(["/api/sales", "/api/entries", "/api/expenses", "/api/cash-closings", "/api/approvals", "/api/stock-transfers"], require("./middleware/liveChanges"));
app.use("/api/live", require("./routes/live"));
app.use("/api/products", require("./routes/products"));
app.use("/api/sales", require("./routes/sales"));
app.use("/api/customers", require("./routes/customers"));
app.use("/api/auth", require("./routes/auth"));
app.use("/api/users", require("./routes/users"));
app.use("/api/categories", require("./routes/categories"));
app.use('/api/print', printRoutes);
app.use("/api/expenses", require("./routes/expenses")); // ✅ Added expense routes
app.use("/api/exchange-rates", require("./routes/exchangeRates"));
app.use("/api/entries", require("./routes/entries"));
app.use("/api/cash-closings", require("./routes/cashClosings"));
app.use("/api/settings", require("./routes/settings"));
app.use("/api/analytics", require("./routes/analytics"));
app.use("/api/creditors", require("./routes/creditors"));
app.use("/api/dashboard", require("./routes/dashboard"));
app.use("/api/audit", require("./routes/audit"));
app.use("/api/notifications", require("./routes/notifications"));
app.use("/api/approvals", require("./routes/approvals"));
app.use("/api/receipts", require("./routes/receipts"));
app.use("/api/stock-transfers", require("./routes/stockTransfers"));
// Health check (says nothing about the software behind it).
app.get("/", (_req, res) => {
  res.type("text/plain").send("OK");
});

// Unknown API paths get a plain JSON 404 instead of Express's HTML page.
app.use("/api", (_req, res) => {
  res.status(404).json({ message: "Not found" });
});

app.use((error, _req, res, _next) => {
  if (error?.message === "Origin not allowed by CORS") return res.status(403).json({ message: "Origin not allowed" });
  console.error("Unhandled server error:", error?.name || "Error");
  return res.status(500).json({ message: "Internal server error" });
});

// ====== DB + Server Startup ======
mongoose
  .connect(MONGO_URI)
  .then(() => {
    console.info("Connected to MongoDB");
    const server = app.listen(PORT, () => {
      console.info(`Server listening on port ${PORT}`);
    });

    // Notification delivery runs in the background, after each business
    // response; it never blocks or fails a request.
    const { createWorker } = require("./utils/notifications/worker");
    const { startRelay } = require("./utils/notifications/relay");
    const notificationHub = require("./utils/notifications/hub");
    const notificationWorker = notificationConfig().enabled ? createWorker() : null;
    const notificationRelay = notificationConfig().enabled ? startRelay() : null;
    notificationWorker?.start();
    const auditCleanup = startAuditCleanup();

    let shuttingDown = false;
    const shutdown = async (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.info(`${signal} received: shutting down`);
      notificationHub.closeAll("shutdown");
      auditCleanup.stop();
      // Stop accepting work, then let in-flight responses finish so their
      // `finish` audit hooks are registered before the journal is drained.
      const serverClosed = new Promise((resolve) => server.close(resolve));
      await Promise.allSettled([notificationWorker?.stop(), notificationRelay?.stop()]);
      await serverClosed;
      const auditResult = await auditTrail.flushAuditWrites();
      if (auditResult.failed) console.error(`Audit journal: ${auditResult.failed} write(s) failed before shutdown`);
      await require("./utils/emailService").emailService().close();
      await mongoose.disconnect().catch(() => {});
      process.exit(0);
    };
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
    // An early version of the cash closing allowed one opening per day only.
    mongoose.connection.collection("entries").dropIndex("one_opening_per_day").catch(() => {});
    // Earlier versions let the database itself delete old audit entries; it would
    // go on with its old number of days. utils/auditRetention.js does it now.
    mongoose.connection.collection("auditlogs").dropIndex("audit_retention").catch(() => {});
    // Start the stock ledger for products it does not cover yet (first run
    // after deployment, or products inserted directly into the database).
    // Idempotent, never changes a stock value, and does not delay startup.
    const { ensureStockBaselines } = require("./utils/stockLedger");
    const { runTransaction } = require("./utils/transaction");
    ensureStockBaselines({ runTransaction })
      .then(({ created, failed }) => {
        if (created || failed) console.log(`📦 Stock ledger baselines: ${created} recorded, ${failed} failed`);
      })
      .catch((error) => console.error("Stock ledger baseline error:", error.message));
  })
  .catch((err) => {
    console.error("MongoDB connection error:", err.name || "Error");
    process.exit(1);
  });
