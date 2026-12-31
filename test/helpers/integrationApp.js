// Real Express routes on a real single-node MongoDB replica set, with a
// business clock the test can move. Dates are in the future so that MongoDB's
// own TTL cleaner (which uses the real clock) never interferes.
const crypto = require("node:crypto");
const { once } = require("node:events");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server-core");
const { replicaSetOptions } = require("./mongodbTestConfig");

// Every router of index.js, at the same address. endpointAccess.integration
// checks that none is missing.
const ROUTERS = {
  live: "live", auth: "auth", users: "users", products: "products", sales: "sales", customers: "customers", categories: "categories",
  print: "print", entries: "entries", expenses: "expenses", "exchange-rates": "exchangeRates", analytics: "analytics",
  approvals: "approvals", "cash-closings": "cashClosings", creditors: "creditors", dashboard: "dashboard",
  notifications: "notifications", receipts: "receipts", settings: "settings", audit: "audit", "stock-transfers": "stockTransfers",
};

async function startIntegrationApp(dbName) {
  process.env.JWT_SECRET = "integration-test-secret-0123456789abcdef";
  process.env.RECEIPT_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  const replSet = await MongoMemoryReplSet.create(replicaSetOptions());
  await mongoose.connect(replSet.getUri(), { dbName });

  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use("/api", require("../../middleware/auditTrail"));
  app.use(require("../../middleware/security").preventNoSqlInjection);
  app.use(["/api/sales", "/api/entries", "/api/expenses", "/api/approvals"], require("../../middleware/cashClosingWatch"));
  app.use(["/api/sales", "/api/entries", "/api/expenses", "/api/cash-closings", "/api/approvals", "/api/stock-transfers"], require("../../middleware/liveChanges"));
  for (const [path, file] of Object.entries(ROUTERS)) app.use(`/api/${path}`, require(`../../routes/${file}`));
  await Promise.all(Object.values(mongoose.models).map((Model) => Model.init()));

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const generateToken = require("../../utils/generateToken");
  const { issueReportsAccess } = require("../../utils/reportsAccess");
  const User = require("../../models/User");
  // Their figures also require the password typed again (reportsAccess.integration.test.js).
  const REPORTS = /^\/(analytics\/|cash-closings\/counted)/;

  let address = "10.1.0.1";
  const from = (ip) => { address = ip; };

  /** `who`: a user id (fresh valid token) or { token }. */
  async function api(method, path, body, who, headers = {}) {
    const token = who?.token ?? (who ? generateToken(await User.findById(who)) : null);
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Forwarded-For": address, ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(token && REPORTS.test(path) ? { "X-Reports-Access": issueReportsAccess(generateToken.verifyToken(token)) } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, body: await response.json().catch(() => ({})) };
  }

  const RealDate = global.Date;
  let clock = null;
  /** Lubumbashi local time, e.g. at("2027-03-01", "18:30"). */
  function at(date, time = "12:00") {
    clock = new RealDate(`${date}T${time}:00+02:00`).getTime();
    global.Date = class TestDate extends RealDate {
      constructor(...args) { super(...(args.length ? args : [clock])); }
      static now() { return clock; }
    };
  }

  async function stop() {
    global.Date = RealDate;
    clock = null;
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await require("../../middleware/auditTrail").flushAuditWrites();
    await mongoose.disconnect();
    await replSet.stop();
  }

  const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
  return { api, at, base, from, stop, settle };
}

module.exports = { ROUTERS, startIntegrationApp };
