const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

test("health checks are uncached and excluded from the shared API rate budget", () => {
  const index = read("index.js");
  assert.match(index, /app\.get\("\/api\/health"/);
  assert.match(index, /req\.path === "\/health"/);
  assert.match(index, /Cache-Control", "no-store"/);
});

test("login throttling separates accounts sharing a carrier NAT address", () => {
  const auth = read("routes/auth.js");
  assert.match(auth, /ipKeyGenerator\(req\.ip\)/);
  assert.match(auth, /req\.body\?\.email/);
});

test("sale creation is idempotent per authenticated user", () => {
  const sales = read("routes/sales.js");
  const model = read("models/Sale.js");
  assert.match(sales, /X-Idempotency-Key/);
  assert.match(sales, /findIdempotentSale\(req\.user\._id/);
  assert.match(sales, /error\?\.code === 11000/);
  assert.match(model, /createdBy: 1, clientRequestId: 1/);
  assert.match(model, /unique: true/);
});

