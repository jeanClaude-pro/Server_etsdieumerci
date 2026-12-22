const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const { DIGEST_PREFIX, hashPassword, hashRounds, passwordProblem, verifyPassword } = require("../utils/passwords");
const { canAccessPage } = require("../utils/accessPolicy");
const { describeRequest } = require("../utils/auditActions");
const { evaluateAuditFlags } = require("../utils/auditRules");

const user = { username: "Jean Kabila-Test", email: "jk.caisse@shop.test" };
const code = (password) => passwordProblem(password, user)?.code ?? null;

test("a new password needs 8 characters and may be a long passphrase or a generated one", () => {
  assert.equal(code("Kx9-zq!"), "PASSWORD_TOO_SHORT");
  assert.equal(code("Kx9-zq!4"), null);
  assert.equal(code("girafe violette sous la pluie"), null);
  assert.equal(code("xK9$mQ2!vL7@pR4#"), null);
  assert.equal(code("é".repeat(5) + "forêt-tropicale-Ünïcode"), null);
  assert.equal(code("aB3$".repeat(33)), "PASSWORD_TOO_LONG");
  assert.equal(code({ $ne: null }), "PASSWORD_REQUIRED");
});

test("common, repeated and sequential passwords are refused, even decorated", () => {
  for (const guess of ["12345678", "motdepasse", "password", "azerty123", "aaaaaaaa", "Lushi2026", "motdepasse2026", "MotDePasse!!2026", "P@ssw0rd12345", "azertyuiop123", "123456789012", "aaaaaaaaaaaa",
    "abcabcabcabc", "Lubumbashi2026!", "DieuMerci2026", "abcdefghijkl", "Bienvenue1234"]) {
    assert.equal(code(guess), "PASSWORD_TOO_COMMON", guess);
  }
});

test("a password containing the account's name or e-mail is refused", () => {
  assert.equal(code("girafe-kabila-violette"), "PASSWORD_CONTAINS_IDENTIFIER");
  assert.equal(code("girafe-Caisse-violette"), "PASSWORD_CONTAINS_IDENTIFIER");
  assert.equal(passwordProblem("0812345678", { phone: "+243812345678" })?.code, "PASSWORD_CONTAINS_IDENTIFIER");
});

test("nothing is truncated: passwords differing only after 72 bytes are different", async () => {
  const base = "x".repeat(80);
  const hash = await hashPassword(`${base}A`, 4);
  assert.ok(hash.startsWith(DIGEST_PREFIX));
  assert.equal(await verifyPassword(`${base}A`, hash), true);
  assert.equal(await verifyPassword(`${base}B`, hash), false);
  assert.equal(hashRounds(hash), 4);
});

test("hashes written before the change keep working, and Unicode forms are equivalent", async () => {
  const legacy = await bcrypt.hash("ancien-mot-de-passe", 4);
  assert.equal(await verifyPassword("ancien-mot-de-passe", legacy), true);
  assert.equal(await verifyPassword("autre", legacy), false);
  const accented = await hashPassword("forêt équatoriale", 4);
  assert.equal(await verifyPassword("forêt équatoriale".normalize("NFD"), accented), true);
  assert.equal(await verifyPassword({ $gt: "" }, accented), false);
});

test("the Administration page belongs to administrators; an old grant opens nothing and hides nothing", () => {
  const manager = { role: "manager", permissions: [] };
  assert.equal(canAccessPage(manager, "/admin"), false);
  const granted = { role: "manager", permissions: ["/admin"] };
  assert.equal(canAccessPage(granted, "/admin"), false);
  assert.equal(canAccessPage(granted, "/sales"), true, "default pages are kept");
  assert.equal(canAccessPage(granted, "/admin/sale-edit-approvals"), false);
  assert.equal(canAccessPage(granted, "/audit"), false);
  assert.equal(canAccessPage({ role: "staff", permissions: ["/entry", "/admin"] }, "/sales"), false, "custom pages still apply");
  assert.equal(canAccessPage({ role: "admin", permissions: ["/sales"] }, "/admin"), true);
});

test("cash closing is open to the cashier supervisor without opening the reports", () => {
  const cashier = { role: "cashier_supervisor", permissions: [] };
  assert.equal(canAccessPage(cashier, "/reports/cash-closing"), true);
  assert.equal(canAccessPage(cashier, "/reports"), false);
  assert.equal(canAccessPage({ role: "manager", permissions: ["/reports/cash-closing"] }, "/reports/cash-closing"), false);
  assert.equal(canAccessPage({ role: "cashier_supervisor", permissions: ["/sales"] }, "/reports/cash-closing"), true);
});

test("the journal names and flags password changes", () => {
  assert.equal(describeRequest("POST", "/api/auth/change-password").action, "auth.change_password");
  const entry = (statusCode) => ({ at: new Date("2026-10-05T10:00:00Z"), method: "POST", action: "auth.change_password", outcome: "failed", statusCode, user: "U1" });
  assert.deepEqual(evaluateAuditFlags(entry(422), {}).flags, ["PASSWORD_CHANGE_FAILED"]);
  assert.ok(evaluateAuditFlags(entry(422), { recentPasswordFailures: 2 }).flags.includes("BRUTE_FORCE"));
  assert.equal(evaluateAuditFlags(entry(429), {}).severity, "critical");
});
