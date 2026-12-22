const test = require("node:test");
const assert = require("node:assert/strict");
const { createEmailService } = require("../utils/emailService");

const message = { to: "admin@example.test", subject: "Dépense EXP-1", text: "Montant validé" };

test("automated tests always use a non-network email transport", async () => {
  const service = createEmailService({ env: { NODE_ENV: "test", EMAIL_MODE: "smtp" } });
  assert.equal(service.mode, "test");
  assert.equal((await service.send(message)).status, "sent");
  await service.close();
});

test("SMTP is safely disabled when explicit credentials are incomplete", async () => {
  const service = createEmailService({ env: { NODE_ENV: "production", EMAIL_MODE: "smtp", EMAIL_HOST: "smtp.example.test" } });
  assert.deepEqual(await service.send(message), { status: "disabled", reason: "email_not_configured" });
});

test("delivery retries transient failures, deduplicates success and never logs credentials", async () => {
  const sent = [];
  let attempts = 0;
  const transport = { async sendMail(options) {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error("secret password should not be logged"), { code: "ETIMEDOUT" });
    sent.push(options);
    return { messageId: "m-1" };
  } };
  const errors = [];
  const service = createEmailService({
    env: { NODE_ENV: "development", EMAIL_MODE: "smtp", EMAIL_FROM: "system@example.test", EMAIL_MAX_RETRIES: "1" },
    transport,
    logger: { error: (...args) => errors.push(args) },
  });
  const first = await service.send({ ...message, dedupeKey: "expense:create:1" });
  const duplicate = await service.send({ ...message, dedupeKey: "expense:create:1" });
  assert.equal(first.status, "sent");
  assert.equal(duplicate.status, "duplicate");
  assert.equal(attempts, 2);
  assert.equal(sent[0].to[0], "admin@example.test");
  assert.deepEqual(errors, []);
});

test("permanent delivery errors are structured and redact the SMTP error message", async () => {
  const logs = [];
  const transport = { sendMail: async () => { throw Object.assign(new Error("password=hunter2"), { code: "EAUTH", command: "AUTH PLAIN" }); } };
  const service = createEmailService({
    env: { NODE_ENV: "development", EMAIL_MODE: "smtp", EMAIL_FROM: "system@example.test", EMAIL_MAX_RETRIES: "0" },
    transport,
    logger: { error: (...args) => logs.push(args) },
  });
  const result = await service.send(message);
  assert.deepEqual(result.error, { name: "Error", code: "EAUTH", command: "AUTH PLAIN" });
  assert.ok(!JSON.stringify(logs).includes("hunter2"));
});
