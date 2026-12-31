// The real index.js in production mode, without a database: what is answered
// before any route.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");

const ORIGIN = "https://shop.test";
const settings = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || "", NODE_ENV: "production", PORT: "0", CLIENT_URL: ORIGIN, MONGO_URI: "mongodb://127.0.0.1:1/none",
  JWT_SECRET: "startup-test-secret-0123456789abcdefghij", RECEIPT_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  NOTIFICATIONS_ENABLED: "false", API_RATE_LIMIT_PER_MINUTE: "5",
};
const root = path.join(__dirname, "..");
// The connection to the database is the only thing replaced.
const boot = `
  const mongoose = require("mongoose");
  mongoose.set("bufferCommands", false);
  mongoose.connect = async () => mongoose;
  mongoose.connection.collection = () => ({ dropIndex: async () => {} });
  const express = require("express");
  const listen = express.application.listen;
  express.application.listen = function (...args) { const server = listen.apply(this, args); server.once("listening", () => process.stdout.write("PORT=" + server.address().port + "\\n")); return server; };
  require("./index.js");
`;

function start(t, env = {}) {
  const child = spawn(process.execPath, ["-e", boot], { cwd: root, env: { ...settings, DOTENV_CONFIG_PATH: path.join(__dirname, "no.env"), ...env }, windowsHide: true });
  t.after(() => { child.kill("SIGKILL"); });
  let output = "";
  return new Promise((resolve, reject) => {
    const read = (chunk) => {
      output += chunk;
      const port = /PORT=(\d+)/.exec(output);
      if (port) resolve({ base: `http://127.0.0.1:${port[1]}` });
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, output }));
  });
}

test("refusals can be read by the app, and only by the app", async (t) => {
  const { base, output } = await start(t);
  assert.ok(base, output);
  const call = (route, { origin = ORIGIN, headers = {}, ...options } = {}) => fetch(`${base}${route}`, { ...options, headers: { Origin: origin, "X-Forwarded-Proto": "https", ...headers } });
  const allowed = (response) => response.headers.get("access-control-allow-origin");

  assert.equal((await call("/api/health", { origin: "https://evil.test" })).status, 403);
  const plain = await call("/api/auth/login", { method: "POST", headers: { "X-Forwarded-Proto": "http" } });
  assert.equal(plain.status, 426);

  const invalid = await call("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
  assert.deepEqual([invalid.status, allowed(invalid)], [400, ORIGIN]);
  const large = await call("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ a: "x".repeat(300 * 1024) }) });
  assert.deepEqual([large.status, allowed(large)], [413, ORIGIN]);
  assert.equal((await call("/api/auth/login", { method: "POST" })).status, 400, "no body at all is an ordinary mistake");
  assert.equal((await call("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: { $ne: 1 } }) })).status, 400);
  assert.equal((await call("/api/sales")).status, 401);

  let limited;
  for (let i = 0; i < 6; i += 1) limited = await call("/api/sales");
  assert.deepEqual([limited.status, allowed(limited)], [429, ORIGIN]);
  assert.equal(limited.headers.get("x-powered-by"), null);
  assert.ok(limited.headers.get("strict-transport-security"));
  assert.equal((await call("/api/health")).status, 200, "the reachability check is never limited");
});

test("the server refuses to start with the public example secret", async (t) => {
  const { code, output } = await start(t, { JWT_SECRET: "change-me-to-a-long-random-string-of-32-chars-or-more" });
  assert.equal(code, 1);
  assert.match(output, /example value/);
});

test("the server refuses to start with an unreadable audit retention", async (t) => {
  const { code, output } = await start(t, { AUDIT_RETENTION_DAYS: "un jour" });
  assert.equal(code, 1);
  assert.match(output, /AUDIT_RETENTION_DAYS/);
});
