// Real Express routes on a real single-node MongoDB replica set, with a
// business clock the test can move. Dates are in the future so that MongoDB's
// own TTL cleaner (which uses the real clock) never interferes.
const crypto = require("node:crypto");
const { once } = require("node:events");
const { mock } = require("node:test");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server-core");

async function startIntegrationApp(dbName) {
  process.env.JWT_SECRET = "integration-test-secret-0123456789abcdef";
  process.env.RECEIPT_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(replSet.getUri(), { dbName });

  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use("/api", require("../../middleware/auditTrail"));
  app.use(require("../../middleware/security").preventNoSqlInjection);
  app.use(["/api/sales", "/api/entries", "/api/expenses", "/api/approvals"], require("../../middleware/cashClosingWatch"));
  for (const [path, file] of Object.entries({
    auth: "auth", users: "users", products: "products", sales: "sales", entries: "entries", expenses: "expenses",
    "exchange-rates": "exchangeRates", analytics: "analytics", approvals: "approvals", "cash-closings": "cashClosings",
    notifications: "notifications", settings: "settings", audit: "audit",
  })) app.use(`/api/${path}`, require(`../../routes/${file}`));
  await Promise.all(Object.values(mongoose.models).map((Model) => Model.init()));

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const generateToken = require("../../utils/generateToken");
  const User = require("../../models/User");

  let address = "10.1.0.1";
  const from = (ip) => { address = ip; };

  /** `who`: a user id (fresh valid token) or { token }. */
  async function api(method, path, body, who, headers = {}) {
    const token = who?.token ?? (who ? generateToken(await User.findById(who)) : null);
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Forwarded-For": address, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, body: await response.json().catch(() => ({})) };
  }

  let clock = false;
  /** Lubumbashi local time, e.g. at("2027-03-01", "18:30"). */
  function at(date, time = "12:00") {
    const now = new Date(`${date}T${time}:00+02:00`).getTime();
    if (clock) mock.timers.reset();
    mock.timers.enable({ apis: ["Date"], now });
    clock = true;
  }

  async function stop() {
    if (clock) mock.timers.reset();
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await mongoose.disconnect();
    await replSet.stop();
  }

  const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
  return { api, at, from, stop, settle };
}

module.exports = { startIntegrationApp };
