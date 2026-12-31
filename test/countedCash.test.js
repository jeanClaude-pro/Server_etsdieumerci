// Counted cash beside the net cash (reports page): the steps add up to the
// cent, and nobody but an administrator can read them.
process.env.JWT_SECRET = process.env.JWT_SECRET || "counted-cash-test-secret-0123456789abcdef";

const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const { reportsHeaders, mockSessionStore, tokenFor } = require("./helpers/auth");
const { preventNoSqlInjection } = require("../middleware/security");
const CashClosing = require("../models/CashClosing");
const User = require("../models/User");

const line = (usd = 0, count = usd ? 1 : 0) => ({ count, usd, nativeUSD: usd, nativeFC: 0 });
const closing = (businessDate, { net, opening = 0, sales = net, counted, other = 0, rate = 0, status = "submitted", ...extra }) => {
  const expected = Math.round((opening + sales + rate) * 100) / 100;
  const gap = Math.round((counted - expected) * 100) / 100;
  return {
    _id: businessDate.replaceAll("-", "").padEnd(24, "0"), businessDate, status, declaredByName: "Awa", submittedAt: new Date(`${businessDate}T16:00:00Z`),
    theoreticalNetCashUSD: net, expectedPhysicalCashUSD: expected, normalizedPhysicalCashUSD: counted, physicalCashUSD: counted, physicalCashFC: 0,
    discrepancyUSD: gap, discrepancyFC: gap * 2800, outcome: gap < 0 ? "shortage" : gap > 0 ? "surplus" : "balanced", rateValuationUSD: rate,
    breakdown: { opening: line(opening), openingKnown: true, nonCashSales: line(other), nonCashEntries: line(), nonCashExpenses: line() }, ...extra,
  };
};
// 500 net: 90 by mobile money, 30.10 not confirmed at the desk → 379.90 in cash; 100 in the drawer in the morning.
const rows = [
  closing("2026-12-24", { net: 500, opening: 100, sales: 379.9, other: 90, counted: 459.9 }),
  closing("2026-12-23", { net: 200, counted: 200, status: "validated" }),
  closing("2026-12-22", { net: 300, counted: 305.5, reviewRequired: true }),
  closing("2026-12-21", { net: 50, counted: 1, status: "rejected" }),
];

async function start(t, role) {
  mockSessionStore(t);
  const id = "a".repeat(24);
  t.mock.method(User, "findById", async () => ({ _id: { toString: () => id }, role, isActive: true, tokenVersion: 0, permissions: ["/reports", "/reports/cash-closing"], actionPermissions: [] }));
  const filters = [];
  t.mock.method(CashClosing, "find", (filter) => {
    filters.push(filter);
    const { $gte, $lte } = filter.closingKey;
    return { sort: () => ({ lean: async () => rows.filter((row) => row.businessDate >= $gte && row.businessDate <= $lte) }) };
  });
  // The live figures have their own tests (startingCash.test.js).
  t.mock.method(require("../utils/cashClosing"), "reportedNow", async (closing) => closing);
  const app = express();
  app.use(preventNoSqlInjection);
  app.use("/api/cash-closings", require("../routes/cashClosings"));
  const server = app.listen(0);
  await once(server, "listening");
  t.after(() => server.close());
  const get = async (query, headers = reportsHeaders(tokenFor(id))) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/cash-closings/counted?${query}`, { headers });
    return { status: response.status, body: await response.json() };
  };
  return { get, filters };
}

test("the closing is counted − net cash, and the steps say where it comes from", async (t) => {
  const { get } = await start(t, "admin");
  const { status, body } = await get("from=2026-12-24&to=2026-12-24");
  assert.equal(status, 200);
  const [day] = body.data.days;
  assert.deepEqual([day.netCashUSD, day.openingUSD, day.otherMethodsUSD, day.timingUSD, day.expectedUSD, day.countedUSD, day.gapUSD, day.unexplainedUSD], [500, 100, -90, -30.1, 479.9, 459.9, -40.1, -20]);
  assert.equal(day.outcome, "shortage");
  for (const item of rows.slice(0, 3)) {
    const { data } = (await get(`from=${item.businessDate}&to=${item.businessDate}`)).body;
    const steps = data.days[0];
    const total = steps.netCashUSD + steps.openingUSD + steps.otherMethodsUSD + steps.timingUSD + steps.rateUSD;
    assert.ok(Math.abs(total - steps.expectedUSD) < 0.005);
  }
});

test("cash above the net cash: always the closing itself; the opening explains it, or not", async (t) => {
  const cases = [
    [{ net: 500, opening: 100, counted: 600 }, 100, 0, "surplus"],
    [{ net: 500, counted: 540 }, 40, 40, "surplus"],
    [{ net: 500, opening: 100, counted: 640.55 }, 140.55, 40.55, "surplus"],
    [{ net: 500, opening: 100, counted: 520 }, 20, -80, "surplus"], // above the net cash, and yet 80 is unexplained
    [{ net: -80, opening: 200, counted: 125 }, 205, 5, "surplus"],
  ];
  const { get } = await start(t, "admin");
  for (const [input, gap, unexplained, outcome] of cases) {
    rows.push(closing("2026-11-02", input));
    const [day] = (await get("from=2026-11-02&to=2026-11-02")).body.data.days;
    rows.pop();
    assert.deepEqual([day.gapUSD, day.unexplainedUSD, day.outcome], [gap, unexplained, outcome]);
    assert.ok(Math.abs(day.gapUSD - day.unexplainedUSD - (day.openingUSD + day.otherMethodsUSD + day.timingUSD + day.rateUSD)) < 0.005);
  }
});

test("a period adds shortages and surpluses apart; a rejected count is shown and never added", async (t) => {
  const { get } = await start(t, "admin");
  const { totals, days } = (await get("from=2026-12-01&to=2026-12-31")).body.data;
  assert.deepEqual(totals, { days: 3, balancedDays: 1, rejectedDays: 1, reviewDays: 1, netCashUSD: 1000, shortageUSD: -40.1, surplusUSD: 5.5, gapUSD: -34.6, unexplainedUSD: -14.5 });
  assert.equal(days.length, 4);
});

for (const role of ["cashier_supervisor", "manager", "inventory_manager", "staff"]) {
  test(`${role} never reads the comparison, whatever the stored permissions`, async (t) => {
    const { get, filters } = await start(t, role);
    const { status, body } = await get("from=2026-12-24&to=2026-12-24");
    assert.equal(status, 403);
    assert.equal(body.data, undefined);
    assert.equal(filters.length, 0, "nothing is read from the database");
  });
}

test("without a session, or with a crafted period, nothing is read", async (t) => {
  const { get, filters } = await start(t, "admin");
  assert.equal((await get("from=2026-12-24&to=2026-12-24", {})).status, 401);
  for (const query of ["", "from=2026-12-24", "from=2026-12-24&to=2026-02-31", "from=2026-12-24&to=2026-12-01", "from=draft&to=z", "from[$gt]=&to=2026-12-24", "from=a&from=b&to=2026-12-24"]) {
    assert.equal((await get(query)).status, 400, query);
  }
  assert.equal(filters.length, 0);
});
