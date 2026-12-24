// The cash closing is counted in dollars only; francs received during the day
// are converted, and closings made before the rule keep their francs.
const test = require("node:test");
const assert = require("node:assert/strict");
const { compare, parseDeclaration } = require("../utils/cashClosing");

test("a declaration has one amount, in dollars; francs are refused, never ignored", () => {
  for (const body of [{ physicalCashUSD: "1250.50" }, { physicalCashUSD: 1250.5, physicalCashFC: 0 }, { physicalCashUSD: 1250.5, physicalCashFC: "0" }, { physicalCashUSD: 1250.5, physicalCashFC: null }]) {
    assert.deepEqual(parseDeclaration(body), { physicalCashUSD: 1250.5, physicalCashFC: 0, observations: "" });
  }
  for (const physicalCashFC of [1, 280000, "280000", -1, 0.5, "", "abc", [0], {}, true, NaN]) {
    assert.throws(() => parseDeclaration({ physicalCashUSD: 10, physicalCashFC }), { status: 400, code: "USD_ONLY" });
  }
  for (const physicalCashUSD of [undefined, null, "", -1, 1.234, "1e5", 5_000_001, [1]]) {
    assert.throws(() => parseDeclaration({ physicalCashUSD }), { status: 400 });
  }
});

test("a day with francs is compared in dollars at the closing's rate, with one gap", () => {
  const expected = { expectedNativeUSD: 100, expectedNativeFC: 280000 }; // $200 in all at 2800
  const result = (physicalCashUSD, physicalCashFC = 0) => {
    const { outcome, discrepancyUSD, nativeDiscrepancyUSD, nativeDiscrepancyFC, normalizedPhysicalCashUSD } = compare({ physicalCashUSD, physicalCashFC }, expected, 2800);
    return [outcome, discrepancyUSD, nativeDiscrepancyUSD, nativeDiscrepancyFC, normalizedPhysicalCashUSD];
  };
  assert.deepEqual(result(200), ["balanced", 0, 0, 0, 200]);
  assert.deepEqual(result(180), ["shortage", -20, -20, 0, 180]);
  assert.deepEqual(result(215.5), ["surplus", 15.5, 15.5, 0, 215.5]);
  assert.deepEqual(result(0), ["shortage", -200, -200, 0, 0]);
  assert.deepEqual(result(50, 280000), ["shortage", -50, -50, 0, 150], "an earlier closing keeps its two currencies");
});
