const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const mongoose = require("mongoose");
const { once } = require("node:events");

process.env.JWT_SECRET = process.env.JWT_SECRET || "browser-printing-test-secret-0123456789abcdef";
process.env.RECEIPT_TOKEN_ENCRYPTION_KEY = process.env.RECEIPT_TOKEN_ENCRYPTION_KEY || Buffer.alloc(32, 5).toString("base64");

const Sale = require("../models/Sale");
const User = require("../models/User");
const { createReceiptToken, encryptReceiptToken } = require("../utils/receiptTokenCrypto");
const { describeRequest, SENSITIVE_READS } = require("../utils/auditActions");
const { tokenFor, mockSessionStore } = require("./helpers/auth");

const root = path.join(__dirname, "..");
const STAFF = "507f1f77bcf86cd799439021";
const OUTSIDER = "507f1f77bcf86cd799439022";
const SALE_ID = "507f1f77bcf86cd799439031";

async function startServer(t, sale) {
  mockSessionStore(t);
  const users = {
    [STAFF]: { _id: STAFF, username: "staff", email: "s@example.com", role: "staff", isActive: true, permissions: ["/sales"], actionPermissions: [] },
    [OUTSIDER]: { _id: OUTSIDER, username: "other", email: "o@example.com", role: "guest", isActive: true, permissions: [], actionPermissions: [] },
  };
  t.mock.method(User, "findById", (id) => {
    const user = users[String(id)] || null;
    const result = Promise.resolve(user);
    result.select = async () => user;
    return result;
  });
  t.mock.method(Sale, "findById", () => ({ select: () => ({ lean: async () => sale }) }));
  const app = express();
  app.use(express.json());
  app.use("/api/print", require("../routes/print"));
  app.use("/api/sales", require("../routes/sales"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return async (method, route, userId) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${route}`, {
      method,
      headers: { "Content-Type": "application/json", ...(userId ? { Authorization: `Bearer ${tokenFor(userId)}` } : {}) },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
}

const printableSale = (token, extra = {}) => ({
  _id: new mongoose.Types.ObjectId(SALE_ID),
  type: "sale",
  createdAt: new Date(),
  status: "completed",
  receiptVerification: { tokenCiphertext: encryptReceiptToken(token) },
  ...extra,
});

test("the server contains no printer access: no package, no USB, no ESC/POS", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  assert.deepEqual(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).filter((name) => /escpos|usb|printer|serialport/i.test(name)), []);
  assert.deepEqual(Object.keys(lock.packages).filter((name) => /escpos|node_modules\/usb$/i.test(name)), []);
  // Sub-folders (e.g. utils/notifications) are scanned too.
  const sourceFiles = (directory) => fs.readdirSync(path.join(root, directory), { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory()
      ? sourceFiles(path.join(directory, entry.name))
      : [path.join(directory, entry.name)]);
  for (const directory of ["routes", "utils", "middleware", "models"]) {
    for (const file of sourceFiles(directory)) {
      const source = fs.readFileSync(path.join(root, file), "utf8");
      assert.doesNotMatch(source, /escpos|libusb|require\(["']usb["']\)/i, file);
    }
  }
});

test("retired print addresses require a session and send old clients to browser printing", async (t) => {
  const call = await startServer(t, null);
  for (const route of ["/print/receipt", "/print/stub"]) {
    assert.equal((await call("POST", route)).status, 401);
    const answer = await call("POST", route, STAFF);
    assert.equal(answer.status, 410);
    assert.equal(answer.body.code, "BROWSER_PRINTING_ONLY");
    assert.equal(answer.body.safeToFallback, true);
  }
});

test("a reprint gets the sale's existing token, only with a session and an allowed role", async (t) => {
  const token = createReceiptToken();
  const call = await startServer(t, printableSale(token));
  const route = `/sales/${SALE_ID}/receipt-token`;
  assert.equal((await call("GET", route)).status, 401);
  assert.equal((await call("GET", route, OUTSIDER)).status, 403);
  const first = await call("GET", route, STAFF);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { receiptToken: token });
  assert.deepEqual((await call("GET", route, STAFF)).body, first.body, "asking again never changes the token");
});

for (const [name, extra, status] of [
  ["voided", { status: "voided" }, 410],
  ["corrected", { status: "corrected" }, 410],
  ["awaiting edit approval", { saleEditApproval: { status: "pending" } }, 409],
]) {
  test(`a sale that is ${name} cannot be reprinted`, async (t) => {
    const call = await startServer(t, printableSale(createReceiptToken(), extra));
    const answer = await call("GET", `/sales/${SALE_ID}/receipt-token`, STAFF);
    assert.equal(answer.status, status);
    assert.equal(answer.body.receiptToken, undefined);
  });
}

test("every reprint authorization is written to the audit log", () => {
  const { action } = describeRequest("GET", `/api/sales/${SALE_ID}/receipt-token`);
  assert.equal(action, "receipt.token_read");
  assert.ok(SENSITIVE_READS.has(action));
});
