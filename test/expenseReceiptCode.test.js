const test = require("node:test");
const assert = require("node:assert/strict");
const { createCode, normalizeCode } = require("../utils/expenseReceipts");
const { normalizeReceiptToken, createReceiptToken } = require("../utils/receiptTokenCrypto");

test("an expense code is short, unique and never looks like a sale's", () => {
  const codes = Array.from({ length: 2000 }, createCode);
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) {
    assert.equal(code.length, 20, "the smallest QR code holds exactly 20 characters");
    assert.equal(normalizeCode(code), code);
    assert.equal(normalizeReceiptToken(code), null, "refused by the sales scanners");
  }
  assert.equal(normalizeCode(createReceiptToken()), null, "a sale code is refused here");
});

test("a scanner's lower case and spaces are accepted, anything else is not", () => {
  const code = createCode();
  assert.equal(normalizeCode(` ${code.toLowerCase()}\r\n`), code);
  for (const wrong of ["", "DEP:", code.slice(0, -1), `${code}0`, code.replace("DEP", "EDM"), "DEP:IIIIIIIIIIIIIIII", null, { $ne: "" }, [code]]) assert.equal(normalizeCode(wrong), null);
});
