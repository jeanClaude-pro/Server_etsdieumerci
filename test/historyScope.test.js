const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { once } = require("node:events");

process.env.JWT_SECRET = process.env.JWT_SECRET || "history-scope-test-secret-0123456789abcdef";

const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const Sale = require("../models/Sale");
const User = require("../models/User");
const { businessDateEnd, businessDateStart, currentBusinessDate } = require("../utils/queryHelpers");
const { limitHistoryToToday } = require("../utils/historyScope");
const { tokenFor, mockSessionStore } = require("./helpers/auth");

const ID = "507f1f77bcf86cd799439031";
const DAY = 24 * 60 * 60 * 1000;
const PERMISSIONS = ["/sales", "/entryhistory", "/sortiehistory"];
const USERS = Object.fromEntries(
  ["admin", "manager", "cashier_supervisor", "inventory_manager", "staff"].map((role, index) => {
    const _id = `507f1f77bcf86cd79943904${index}`;
    return [role, { _id, username: role, email: `${role}@example.com`, role, isActive: true, permissions: role === "admin" ? [] : PERMISSIONS, actionPermissions: [] }];
  })
);
const RESTRICTED = Object.keys(USERS).filter((role) => role !== "admin");

const today = currentBusinessDate();
const yesterday = new Date(businessDateStart(today).getTime() + 2 * 60 * 60 * 1000 - DAY).toISOString().slice(0, 10);

const LISTS = [
  "/sales", "/sales/scan-stats", "/sales/stats/daily", "/sales/expenses/all",
  "/entries", "/entries/stats/daily", "/entries/stats/summary", "/entries/category/x", "/entries/source/x", "/entries/payment/cash", "/entries/user/me",
  "/expenses", "/expenses/stats/summary", "/expenses/recipient/243", "/expenses/status/pending",
];
const RECORDS = [
  ["GET", `/sales/${ID}`], ["PUT", `/sales/${ID}`], ["GET", `/sales/${ID}/receipt-token`],
  ["GET", `/entries/${ID}`], ["GET", `/entries/${ID}/history`],
  ["GET", `/expenses/${ID}`], ["GET", `/expenses/${ID}/history`], ["PUT", `/expenses/${ID}`],
  ["PATCH", `/expenses/${ID}/validate`], ["PATCH", `/expenses/${ID}/reject`], ["DELETE", `/expenses/${ID}`],
];

/** Real routers; the database calls only record the period they were given. */
async function startServer(t, recordDate = new Date()) {
  mockSessionStore(t);
  t.mock.method(mongoose, "startSession", async () => ({
    withTransaction: async (work) => work(),
    endSession: async () => {},
  }));
  const periods = [];
  const seen = (filter) => { if (filter?.createdAt) periods.push([filter.createdAt.$gte.getTime(), filter.createdAt.$lte.getTime()]); else periods.push(null); };
  const query = (value) => {
    const chain = Promise.resolve(value);
    for (const name of ["select", "populate", "sort", "skip", "limit", "lean", "session"]) chain[name] = () => chain;
    return chain;
  };
  t.mock.method(User, "findById", (id) => query(Object.values(USERS).find((user) => user._id === String(id)) || null));
  for (const Model of [Sale, Entry, Expense]) {
    const record = () => ({
      _id: ID,
      createdAt: recordDate,
      status: "pending",
      expenseType: "normal",
      notes: "",
      save: async function save() { return this; },
    });
    t.mock.method(Model, "find", (filter) => { seen(filter); return query([]); });
    t.mock.method(Model, "countDocuments", async (filter) => { seen(filter); return 0; });
    t.mock.method(Model, "aggregate", async (pipeline) => { seen(pipeline[0].$match); return []; });
    t.mock.method(Model, "findById", () => query(record()));
    t.mock.method(Model, "findOne", () => query(record()));
    t.mock.method(Model, "findByIdAndDelete", async () => record());
    t.mock.method(Model, "findByIdAndUpdate", () => query(record()));
    t.mock.method(Model, "findOneAndUpdate", () => query(record()));
  }
  const app = express();
  app.use(express.json());
  let denied = null;
  app.use((_req, res, next) => { res.on("finish", () => { denied = res.locals.accessDenied || null; }); next(); });
  for (const name of ["sales", "entries", "expenses"]) app.use(`/api/${name}`, require(`../routes/${name}`));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = async (method, path, role) => {
    periods.length = 0;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(USERS[role]._id)}` },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    return { status: response.status, body: await response.json(), periods: [...periods], denied };
  };
  return call;
}

test("without a period, every list and total of a non-admin covers exactly today", async (t) => {
  const call = await startServer(t);
  const window = [businessDateStart(today).getTime(), businessDateEnd(today).getTime()];
  for (const path of LISTS) {
    const answer = await call("GET", path, "manager");
    assert.equal(answer.status, 200, `${path}: ${JSON.stringify(answer.body)}`);
    assert.ok(answer.periods.length > 0, path);
    for (const period of answer.periods) assert.deepEqual(period, window, path);
  }
});

test("every non-admin role is refused any other period, on every list", async (t) => {
  const call = await startServer(t);
  const year = today.slice(0, 4);
  const attempts = [
    `date=${yesterday}`, `from=${yesterday}&to=${today}`, `from=${yesterday}`, `to=${today}`, `year=${year}`,
    `year=${year}&month=${today.slice(5, 7)}`, "date=garbage", `date=${today}&from=${yesterday}`, `date=${today}&date=${yesterday}`,
  ];
  for (const path of LISTS) {
    for (const attempt of attempts) {
      const answer = await call("GET", `${path}?${attempt}`, "cashier_supervisor");
      assert.equal(answer.status, 403, `${path}?${attempt}`);
      assert.equal(answer.body.code, "TODAY_ONLY");
      assert.deepEqual(answer.periods, [], "refused before any query");
      assert.equal(answer.denied.reason, "history_period");
    }
  }
  for (const role of RESTRICTED) {
    for (const path of ["/sales", "/entries", "/expenses"]) {
      assert.equal((await call("GET", `${path}?date=${yesterday}`, role)).status, 403, `${role} ${path}`);
    }
  }
});

test("an unknown way of writing the period never widens it", async (t) => {
  const call = await startServer(t);
  const window = [businessDateStart(today).getTime(), businessDateEnd(today).getTime()];
  for (const attempt of ["from[]=2020-01-01", "from[$gte]=2020-01-01", "FROM=2020-01-01", "month=01"]) {
    const answer = await call("GET", `/sales?${attempt}`, "manager");
    for (const period of answer.periods) assert.deepEqual(period, window, attempt);
  }
});

test("asking explicitly for today is accepted (installed apps not updated yet)", async (t) => {
  const call = await startServer(t);
  for (const path of ["/sales", "/entries", "/expenses"]) {
    assert.equal((await call("GET", `${path}?from=${today}&to=${today}`, "manager")).status, 200);
    assert.equal((await call("GET", `${path}?date=${today}`, "manager")).status, 200);
  }
});

test("a record of another day cannot be opened, reprinted or changed by its id", async (t) => {
  const call = await startServer(t, new Date(businessDateStart(today).getTime() - 1));
  for (const [method, path] of RECORDS) {
    const answer = await call(method, path, "manager");
    assert.equal(answer.status, 403, `${method} ${path}`);
    assert.equal(answer.body.code, "TODAY_ONLY", `${method} ${path}`);
    assert.equal(answer.denied.reason, "history_record");
  }
});

test("a record of today passes the rule", async (t) => {
  const call = await startServer(t, businessDateStart(today));
  for (const [method, path] of RECORDS) {
    assert.notEqual((await call(method, path, "manager")).body.code, "TODAY_ONLY", `${method} ${path}`);
  }
});

test("the administrator keeps every period and every record", async (t) => {
  const call = await startServer(t, new Date("2026-01-05T10:00:00Z"));
  for (const path of LISTS) {
    const answer = await call("GET", `${path}?date=${yesterday}`, "admin");
    assert.equal(answer.status, 200, path);
    for (const period of answer.periods) assert.deepEqual(period, [businessDateStart(yesterday).getTime(), businessDateEnd(yesterday).getTime()], path);
  }
  for (const [method, path] of RECORDS) assert.notEqual((await call(method, path, "admin")).body.code, "TODAY_ONLY", path);
});

test("the day changes at midnight in Lubumbashi, not at midnight UTC", () => {
  const attempt = (date) => {
    let status = 200;
    const res = { locals: {}, status(code) { status = code; return this; }, json() { return this; } };
    limitHistoryToToday({ user: { role: "staff" }, query: { date } }, res, () => {});
    return status;
  };
  const RealDate = global.Date;
  let now = new RealDate("2026-12-19T21:59:59Z").getTime();
  global.Date = class TestDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  try {
    assert.equal(attempt("2026-12-19"), 200);
    now = new RealDate("2026-12-19T22:00:00Z").getTime();
    assert.equal(attempt("2026-12-19"), 403);
    assert.equal(attempt("2026-12-20"), 200);
  } finally {
    global.Date = RealDate;
  }
});

test("no history route is left without the rule", () => {
  for (const name of ["sales", "entries", "expenses"]) {
    const router = require(`../routes/${name}`);
    for (const { route } of router.stack.filter((layer) => layer.route)) {
      const reads = route.methods.get || /^\/:id/.test(route.path);
      // receipt/board accepts no period: it only ever reads the current day (scanBoard.test.js).
      const exempt = /permissions\/me|reservations|test\/email|edit-approvals\/pending|receipt\/board/.test(route.path);
      if (!reads || exempt) continue;
      const source = route.stack.map((layer) => layer.handle.toString()).join("\n");
      assert.match(source, /history_period|history_record/, `${name} ${route.path}`);
    }
  }
});
