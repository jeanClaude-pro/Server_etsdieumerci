# ETS. DIEU MERCI — API server (`jean-server`)

Express 5 + MongoDB (Mongoose 8) API behind the ETS. DIEU MERCI point of sale and back office:
sales and receipts, stock ledger, cash in / cash out, debts, exchange rate, reports and an audit trail.

Every request is checked **on the server**. Hiding a button in the interface is never the protection:
each route verifies the token, the role, the module and action given to the user, and the data it receives.

---

## 1. Requirements

- Node.js 22 or newer
- MongoDB 6+ (replica set recommended: sales and stock use transactions)

## 2. Install and run

```bash
npm install
cp .env.example .env        # then fill in the values below
npm run dev                 # nodemon, restarts on change
npm start                   # production
```

The API listens on `PORT` (default `5000`) under `/api`.

## 3. Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `MONGO_URI` | yes | MongoDB connection string |
| `JWT_SECRET` | yes | Token signing secret, **at least 32 characters** |
| `RECEIPT_TOKEN_ENCRYPTION_KEY` | yes | Base64 32-byte key that encrypts the receipt QR codes (`openssl rand -base64 32`) |
| `CLIENT_URL` | yes in production | Allowed browser origins (CORS), comma separated |
| `NODE_ENV` | no | `production` enables the strict checks |
| `PORT` | no | HTTP port |
| `SUPER_ADMIN_EMAIL` | no | Protected admin account: hidden from and not editable by other admins |
| `ADMIN_EMAILS` / `DEFAULT_ADMIN_EMAIL` | no | Who receives expense notifications |
| `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_SECURE`, `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM` | no | SMTP for expense e-mails; delivery is disabled when credentials are incomplete |
| `EMAIL_MODE`, `EMAIL_TIMEOUT_MS`, `EMAIL_MAX_RETRIES`, `EMAIL_DEDUPE_WINDOW_MS` | no | Transport (`smtp`, `test`, `disabled`) and bounded delivery controls; automated tests always force the non-network transport |
| `APP_URL`, `POS_URL` | no | Links written in notification e-mails |
| `AUDIT_RETENTION_DAYS` | no | Business days kept in the audit journal, today included. Empty = `2`: today and yesterday (Lubumbashi). `0` = keep forever |
| `AUDIT_BUSINESS_HOURS` | no | Opening hours used to flag off-hours actions, `open-close` in Lubumbashi time (default `6-21`) |

The server refuses to start if a required secret is missing or too weak.

## 4. Project layout

```
index.js                 app, security headers, CORS, rate limits, route mounting
middleware/
  auth.js                JWT check, loads the user (inactive accounts are refused)
  isAdmin.js             admin-only guard
  security.js            NoSQL-injection filter, request hygiene
  auditTrail.js          records every action in the audit log (see §7)
models/                  Mongoose schemas (Product, Sale, StockMovement, Entry, Expense, AuditLog, …)
routes/                  one router per area (sales, products, entries, expenses, analytics, audit, …)
utils/
  accessPolicy.js        who may open which module and do what in it (list: accessCatalogue.js)
  profitPipeline.js      aggregation stages for valid sale lines (revenue, units)
  stockLedger.js         stock movements, opening / closing stock per period
  auditActions.js        catalogue of actions and their category
  auditRules.js          rules that mark an action as suspicious
  notifications/         registry, service, outbox worker, Web Push, live streams
test/                    node:test suites (no database needed)
```

## 5. Access control

`utils/accessPolicy.js` is the single source of truth and mirrors the client navigation:

- **Modules and actions** (`utils/accessCatalogue.js`): the list of modules, the actions of each and what every role has by
  default. An administrator can replace it for one user with `PUT /api/users/:id/access` — `{ access: [{ module, actions }] }`,
  or `null` to follow the role again. It applies to the next request, without signing the user out, and is written in the audit log.
  Routes ask `requirePageAccess(page)` or `requireAction(page, action)`; the client only copies the result.
- Administrators always have everything. `/admin`, the approvals and `/audit` can never be given, nor can: validating an expense,
  approving a request or a transfer, voiding a sale, editing an article or correcting its stock, passwords.
- `User.permissions` and `User.actionPermissions` (earlier versions) are still read with the meaning they had until the user's
  access is saved once; nothing writes them any more.
- `requirePageAccess(...)` protects each router; refusals are logged with the flag `ACCESS_DENIED`.
- **Histories** (sales, cash in, cash out): only administrators read another day. For every other role,
  `utils/historyScope.js` refuses other periods and records created on another day (`403`, code `TODAY_ONLY`),
  on lists, statistics, single records, receipt reprints and edits. Refusals are written to the audit log.
- Identity fields (`salesPerson`, `recordedBy`, `validatedBy`) always come from the authenticated user,
  never from the request body.
- `POST /api/auth/verify-password` re-checks the password before the reports open (wrong password → `422`).
  With `purpose: "reports"` the answer carries `reportsAccess`, a proof tied to the session. `/api/analytics/*` and
  `/api/cash-closings/counted` require it in the `X-Reports-Access` header (otherwise `403`, `REPORTS_PASSWORD_REQUIRED`).
- The same check counts wrong passwords per account and per address in MongoDB (5 and 20 in 15 minutes, then `429`).
- **Exchange rate** — sales, entries and expenses are recorded at the rate in force on the server (`utils/currentRate.js`).
  A request carrying another one records nothing: `409`, `RATE_CHANGED`. Debts keep the rate typed with them.
- **Once only** — `middleware/once.js` records creditors, debts, articles, stock movements and rates once per
  `X-Idempotency-Key` (collection `completedrequests`, kept one day).
- **Inactivity** — `utils/sessionActivity.js` ends every session after 5 minutes without real use (`401`, `SESSION_IDLE`).
  The app reports real use with `POST /api/auth/activity`; other requests do not count. Collection `sessionactivities`.

## 6. Money and stock

- **Prices** — products carry **no purchase price and no selling price to manage**: every selling price is typed
  at the till when the sale is made (NewSale) and stored on the sale line (USD, with the FC snapshot).
- **Net cash** — `GET /api/analytics/summary` and `GET /api/analytics/timeseries` compute, with MongoDB aggregation
  pipelines, the sales revenue, the money in (entries), the validated expenses and the net cash:
  - net cash = (sales + money in) − validated expenses;
  - voided / corrected sales are never revenue;
  - `timeseries` returns zero-filled day / week / month buckets for the trend chart.
- **Stock** — every change is a `StockMovement`; the dashboard tells, per sold item, the opening stock of the
  period, what came in, what was sold and what remains.
- **Stock figures** (`utils/stockPrivacy.js`) — only administrators receive them. The others get `availability`
  (`in`, `low`, `out`): `stock` and `minStock` are removed from every product answer, refusals never say how many are left, and the
  dashboard and the stock card are administrators' only.
- **Stock transfers** (`utils/stockTransfers.js`, `/api/stock-transfers`) — whoever has the action (`inventory_manager` by default)
  asks for available articles to be sent to a shop defined by an administrator (`Shop`: Administration, « Boutiques »). Asking
  changes no stock. One request at a time: until an administrator decides, its author can neither send another nor withdraw it
  (unique index on `pendingOf`). The approval takes every article in one transaction (`transfer_out` movements) or, if one is short,
  none, and the request waits. It also creates a single-use code (`TRF:…`, encrypted): `POST /:id/receipt` prints the slip (every copy
  counted and journaled), `POST /exit/scan` lets the goods out once in "Contrôle sortie". Nothing is written in the other shop's system.
- **Role change** — `PUT /api/users/:id/role` ends the user's sessions and removes the modules and actions chosen one by one,
  which would otherwise replace those of the new role.

- **Printing** — the server never prints. Every document is printed by the browser, through the printer driver of the
  cashier's computer (see the client README). `GET /api/sales/:id/receipt-token` authorizes each reprint (session,
  role, voided or corrected sale, pending edit) and records it in the audit log. `POST /api/print/receipt` and
  `/api/print/stub` only answer `410`, so that installed copies of the app that are not updated yet print in the browser.

## 7. Audit trail

`middleware/auditTrail.js` writes an `AuditLog` entry for every non-GET request, every refusal, sensitive reads
and injection attempts (passwords and tokens are removed from the stored details). `utils/auditRules.js` marks
an entry **suspicious** (shown in red in the interface) for, among others:

failed or brute-force logins · repeated access refusals · actions outside business hours · deletions and voids ·
privilege changes (especially on one's own account) · large stock
removals · bursts of activity · exchange-rate jumps ≥ 10 % · validating one's own expense · identity mismatch ·
injection attempts · server errors.

API (admin only): `GET /api/audit` (filters, pagination, summary) and `PATCH /api/audit/:id/review`.
Entries cannot be edited or deleted through the API (`PUT` / `DELETE` → `405`). Old ones are deleted each day by
`utils/auditRetention.js` (see `AUDIT_RETENTION_DAYS`). Its first start on a database also deletes, once, every entry
recorded before it (mark `audit_retention_start` in the `maintenance` collection).

## 8. Main endpoints

| Area | Routes |
|---|---|
| Auth | `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/verify-password`, `POST /api/auth/activity` |
| Sales | `GET/POST /api/sales`, `PUT /api/sales/:id`, `PATCH /api/sales/:id/void`, receipt scan / verify, edit approvals |
| Products & stock | `/api/products`, `/api/categories`, `/api/dashboard/summary`, `/api/stock-transfers` |
| Cash | `/api/entries`, `/api/expenses`, `/api/creditors`, `/api/exchange-rates` |
| Reports | `/api/analytics/summary`, `/api/analytics/timeseries` |
| Admin | `/api/users`, `/api/settings/receipt`, `/api/audit` |

Server messages are sent in French; the client shows them in the user's language (FR / EN).

## 9. Administrator notifications

Only accounts whose **current, server-validated role is `admin`** have notifications. Every route under
`/api/notifications` requires a session and that role (other roles get `403`, even with a hand-made request).

**Events.** `utils/notifications/registry.js` is the allowlist (type, category, priority, destination, push yes/no,
deduplication, retention). Business routes only call `enqueueNotification(type, { resourceId, params, actor })`.
*New sale*, *low stock*, *security alert* and *payment confirmed* are prohibited (also under other names); the
dashboard stock alerts, the audit log and receipt verification keep working exactly as before.

**Delivery.** The event is written to `notification_outbox` — inside the business transaction when there is one, so
a rolled-back operation notifies nobody. A MongoDB-backed worker (started with the server, safe with several
instances) creates one compact document per administrator (`notifications`; the author of the action is not
notified), sends the live update (`GET /api/notifications/stream`, server-sent events over `fetch`, token in the
`Authorization` header) and the Web Push messages (VAPID, `web-push`). Failures are retried with exponential
backoff; a failed notification never fails the business operation. Push texts are generic (no amounts, names or
customers on the lock screen).

**Storage.** Notifications are deleted at the end of their business day (midnight in Lubumbashi), read or not: each
day starts with none (`service.startNewDay`, run by the worker). Requests waiting for approval stay in their queue. At most
`NOTIFICATION_MAX_PER_ADMIN` per administrator (expired, then read, then low/normal items are removed first; unread
high-priority items are kept). Done outbox jobs expire after 24 h, failed ones after 7 days, inactive devices after
90 days. Notifications are not an audit or financial record.

**Revocation.** Demotion, deactivation or deletion of an administrator removes their devices, closes their live
streams and deletes their notification history. Logout stops the devices registered by that session (not a logout for inactivity, `{"reason":"inactivity"}`); "log out
everywhere" and session revocation stop all of them.

**Configuration.** See `.env.example`. Generate the VAPID keys once with `node scripts/generate-vapid-keys.js` and
set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (`mailto:` or `https://`) on the server only.
Without keys the notification centre still works (no device notifications). The server refuses to start if a
notification setting is invalid.

| Route | Purpose |
|---|---|
| `GET /api/notifications` | Those of today: `status`, `category`, `priority`, `from`, `to` (business dates), `cursor`, `limit` (≤ 50) |
| `GET /api/notifications/unread-count` | `{ unread, rev }` — `rev` only grows; clients ignore older values |
| `PATCH /api/notifications/read-all`, `PATCH /:id/read`, `PATCH /:id/unread` | Read state |
| `DELETE /api/notifications/read`, `DELETE /:id` | Delete read ones / one |
| `GET /api/notifications/:id/target` | Checks that the record still exists (`410 RESOURCE_GONE` otherwise) and returns the in-app route |
| `GET/PATCH /api/notifications/preferences` | Device alerts: all, high priority only, muted categories |
| `GET /api/notifications/push/public-key`, `POST/DELETE /api/notifications/push/subscribe` | Web Push devices (only browser push services are accepted) |
| `GET /api/notifications/stream` | Live updates |

## 10. Tests

```bash
npm test                    # unit + architecture tests (in-memory, no MongoDB)
npm run test:integration    # downloads a local MongoDB once (scripts/prepareTestMongo.js), then starts temporary replica sets
```

## Own account and password

- Administrators only. `POST /api/auth/change-password` changes their own password; `PUT /api/users/:id/password` gives another user a new one and requires the administrator's own password. Both end every session of the account. `/admin` can no longer be granted: an old stored permission is ignored.
- Policy (`utils/passwords.js`): 8 to 128 characters, no common or sequential password, no account identifier (name, e-mail, phone), different from the current one. Existing passwords keep working and never expire.
- New hashes are `hs384:` + bcrypt(12) of an HMAC-SHA-384 digest, so nothing is cut at bcrypt's 72 bytes. Older bcrypt hashes are still verified. **After the first password change or account creation, do not roll back to a server version without `utils/passwords.js`: it cannot read the new hashes.**
- 5 wrong attempts per account and 20 per address in 15 minutes, counted in MongoDB (`security_throttles`), so the limit holds across instances.

## Signing in with a phone number

- `POST /api/auth/login` accepts `{ phone, password }` or `{ email, password }`. Numbers are stored in international form (`utils/phone.js`) and are unique.
- Administrators only: `PUT /api/users/:id/phone` (an empty value removes the number); `POST /api/users` accepts an optional `phone`.

## Receipt of a validated expense

Rules in `utils/expenseReceipts.js`; separate from the receipts of sales.

- From its validation, an expense carries `payout`: `to_print` → `printed` → `paid`. `POST /api/expenses/:id/receipt` prints once and returns the code of the QR (`DEP:` + 16 characters); the same `X-Idempotency-Key` finishes a lost answer for 5 minutes. `POST /api/expenses/payout/scan` confirms that the money was given (cashier supervisor only). `POST /api/expenses/:id/receipt/reopen` gives another chance (administrator, with a reason) and cancels the old paper.
- Only an administrator validates or rejects an expense (403 for everyone else, without creating an approval request). Requests sent by managers before this rule can still be decided.
- Expenses validated before this feature have no `payout` and keep their previous receipt.
- The money still counts from the validation: reports and cash closing do not read `payout`.
- Every print is kept in `expense_receipts`, with a hash of its code.

## Receipt of an entry

- A new entry carries `reception`: `pending` → `received`. `POST /api/entries` and `POST /api/entries/:id/receipt` return
  the code of the QR (`ENT:` + 16 characters), the same on both papers. `POST /api/entries/reception/scan` confirms the
  money once. An edited entry gets a new code; the former paper is refused, and so is a deleted entry.
- The role `cashier_supervisor` alone may scan `DEP:` and `ENT:` codes (`requireCashDesk`), administrators included in the refusal.
- The scan is a control added to the entry. It does not change any total: an active entry counts as before.

## Totals

- Every total of a list comes from MongoDB (`utils/recordTotals.js`), over the whole period and not the page on screen.
  A sale counts when `completed` only (`VALID_SALE_MATCH`), an expense when `validated`, an entry when `active`; whatever is voided,
  refunded, replaced, rejected, deleted or reversed never does.
- An edit proposed by anybody but an administrator changes nothing until an administrator accepts it. Accepted, it
  rewrites the sale: its last version is the one counted, once, on the day of the sale.
- Period lists: `GET /api/customers`, `/creditors/overview`, `/products/movements` (admin), `/exchange-rates/history`,
  `/approvals/history`. `export=1` raises a page to 500 records for the PDF.

## Cash closing

Rules in `utils/cashClosing.js`, figures in `utils/cashFlow.js`, routes under `/api/cash-closings`.

- Net cash (unchanged) = valid sales + entries − validated expenses, all payment methods.
- Expected physical cash = opening cash + cash sales whose payment is confirmed + cash entries − validated cash expenses, by currency.
- The cash is declared in **dollars only**: `physicalCashFC` is refused (`USD_ONLY`) unless absent or 0. Sales, entries and expenses in francs are converted at the closing's rate. Closings declared earlier with francs keep them, and carry them forward.
- **Closing = counted physical cash − net cash** (`utils/closingResult.js`), the net cash being the one of the reports for that day. It is worked out from the frozen amounts on every read, so closings recorded under the former rule (counted − expected drawer) follow it too, without any record being rewritten.
- The closing screen, its print and its PDF show only the lines of the reports (starting cash, sales, entries, validated expenses, net cash) and the counted cash. A closing is "to review" only when that net cash moved.
- The expected physical cash only explains the closing, on the reports page: opening cash, other payment methods, payments confirmed another day, rate effect, and what stays unexplained (`GET /counted`).
- Carry-forward creates one `Entry` (two for an earlier closing with francs) with `classification: "CASH_CARRY_FORWARD"`, dated at the start of the next business day, or of the day given as `destinationDate` (up to 31 days ahead) (`carryForward.postedAt` is the real time). Every total of entries must filter with `EXTERNAL_ENTRY_MATCH`.
- `POST /:id/withdraw` marks the validated cash as taken: no entry, no expense, no change of any total; the next day opens at zero. It can still be put back with a carry-forward.
- What a day starts with, and why, comes from `utils/openingState.js` (carried, not carried, rejected, put aside, empty, waiting, none). Reports and closings always show the starting cash, zero included, with that reason.
- `cash_closing_events` is the permanent history. It has no retention setting.

Deployment: deploy the server before the client. No data migration: new collections and indexes are created at start, existing records are not modified. MongoDB must be a replica set (Atlas is).
