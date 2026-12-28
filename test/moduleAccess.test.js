// The administrator's screen must offer the modules and actions the server
// knows, and show for each role what the server really allows.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { MODULES, ROLE_ACCESS } = require("../utils/accessCatalogue");
const { canDo, requireAction } = require("../utils/accessPolicy");
const clientPath = require("./clientSourcePath");

const file = clientPath("src", "access", "catalogue.ts");
test("the client shows the same modules, actions and role defaults", { skip: !fs.existsSync(file) }, async () => {
  const client = await import(pathToFileURL(file).href);
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(client.MODULE_ACTIONS), plain(MODULES));
  assert.deepEqual(plain(client.ROLE_ACCESS), plain(ROLE_ACCESS));
});

test("a misspelt action is a programming error, never a silent refusal or grant", () => {
  assert.throws(() => canDo({ role: "admin" }, "/sales", "reprint"));
  assert.throws(() => requireAction("/sale", "edit"));
});

test("a disabled account, or none, may do nothing", () => {
  const access = [{ module: "/", actions: ["sell"] }];
  assert.equal(canDo({ role: "staff", access }, "/", "sell"), true);
  assert.equal(canDo({ role: "staff", access, isActive: false }, "/", "sell"), false);
  for (const nobody of [null, undefined, {}]) assert.equal(canDo(nobody, "/", "sell"), false);
});
