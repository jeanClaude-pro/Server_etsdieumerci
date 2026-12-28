// The cash closing is counted in dollars only; francs received during the day
// are converted, and closings made before the rule keep their francs.
const test = require("node:test");
const assert = require("node:assert/strict");
const { compare, parseDeclaration } = require("../utils/cashClosing");
const { withClosingResult } = require("../utils/closingResult");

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

test("the closing is the counted cash minus the net cash, in dollars, at the closing's rate", () => {
  // 500 expected in the drawer changes nothing: only the net cash counts.
  const expected = { theoreticalNetCashUSD: 200, expectedNativeUSD: 500, expectedNativeFC: 0 };
  const result = (physicalCashUSD, physicalCashFC = 0) => {
    const { outcome, discrepancyUSD, nativeDiscrepancyUSD, nativeDiscrepancyFC, normalizedPhysicalCashUSD } = compare({ physicalCashUSD, physicalCashFC }, expected, 2800);
    return [outcome, discrepancyUSD, nativeDiscrepancyUSD, nativeDiscrepancyFC, normalizedPhysicalCashUSD];
  };
  assert.deepEqual(result(200), ["balanced", 0, 0, 0, 200]);
  assert.deepEqual(result(180), ["shortage", -20, -20, 0, 180]);
  assert.deepEqual(result(215.5), ["surplus", 15.5, 15.5, 0, 215.5]);
  assert.deepEqual(result(0), ["shortage", -200, -200, 0, 0]);
  assert.deepEqual(result(50, 280000), ["shortage", -50, -50, 0, 150], "francs of an earlier closing are converted");
  assert.deepEqual(compare({ physicalCashUSD: 50, physicalCashFC: 0 }, { theoreticalNetCashUSD: -80 }, 2800).discrepancyUSD, 130, "a negative net cash");
  assert.equal(compare({ physicalCashUSD: 0.3, physicalCashFC: 0 }, { theoreticalNetCashUSD: 0.1 }, 2800).discrepancyUSD, 0.2, "to the cent");
});

test("a closing recorded under the former rule is read with this one; a draft has no result", () => {
  const former = { normalizedPhysicalCashUSD: 600, theoreticalNetCashUSD: 500, expectedPhysicalCashUSD: 600, discrepancyUSD: 0, outcome: "balanced", exchangeRateSnapshot: { rate: 2800 } };
  const { discrepancyUSD, discrepancyFC, outcome } = withClosingResult(former);
  assert.deepEqual([discrepancyUSD, discrepancyFC, outcome], [100, 280000, "surplus"]);
  assert.equal(former.discrepancyUSD, 0, "the record itself is not touched");
  const draft = { status: "draft", normalizedPhysicalCashUSD: null, theoreticalNetCashUSD: null };
  assert.equal(withClosingResult(draft), draft);
});
