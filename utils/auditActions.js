// Catalogue translating an API request into a stable business action key.
// Keys are language-neutral; the client translates them (audit.actions.*).

const OBJECT_ID = /^[a-f0-9]{24}$/i;

// [method, normalized route, action, category]
const CATALOGUE = [
  ["POST", "/api/auth/login", "auth.login", "auth"],
  ["POST", "/api/auth/register", "auth.register", "auth"],
  ["POST", "/api/auth/verify-password", "auth.verify_password", "auth"],
  ["POST", "/api/auth/change-password", "auth.change_password", "auth"],
  ["POST", "/api/auth/activity", "auth.activity", "auth"],
  ["POST", "/api/auth/logout", "auth.logout", "auth"],
  ["POST", "/api/auth/logout-all", "auth.logout_all", "auth"],

  ["POST", "/api/sales", "sale.create", "sales"],
  ["PUT", "/api/sales/:id", "sale.update", "sales"],
  ["PATCH", "/api/sales/:id/void", "sale.void", "sales"],
  ["PATCH", "/api/sales/:id/complete", "sale.complete", "sales"],
  ["PATCH", "/api/sales/:id/pending", "sale.pending", "sales"],
  ["DELETE", "/api/sales/:id", "sale.delete", "sales"],
  ["POST", "/api/sales/edit-approvals/:id/decision", "sale.edit_decision", "sales"],
  ["POST", "/api/approvals/:id/decision", "approval.decision", "security"],
  ["POST", "/api/sales/receipt/approve", "receipt.approve_payment", "receipts"],
  ["POST", "/api/sales/receipt/verify", "receipt.verify_exit", "receipts"],
  ["POST", "/api/sales/receipt-control/admin-mark-complete", "receipt.admin_override", "receipts"],
  ["GET", "/api/sales/:id/receipt-token", "receipt.token_read", "receipts"],
  ["POST", "/api/receipts/lookup", "receipt.lookup", "receipts"],
  ["POST", "/api/print/receipt", "receipt.print", "receipts"],
  ["POST", "/api/print/stub", "receipt.print_stub", "receipts"],

  ["POST", "/api/products", "product.create", "stock"],
  ["PUT", "/api/products/:id", "product.update", "stock"],
  ["DELETE", "/api/products/:id", "product.delete", "stock"],
  ["POST", "/api/products/:id/stock-movements", "stock.movement", "stock"],
  ["POST", "/api/categories", "category.create", "stock"],
  ["POST", "/api/stock-transfers", "transfer.request", "stock"],
  ["POST", "/api/stock-transfers/:id/decision", "transfer.decision", "stock"],
  ["POST", "/api/stock-transfers/:id/receipt", "transfer.receipt_print", "receipts"],
  ["POST", "/api/stock-transfers/exit/scan", "transfer.exit_confirm", "receipts"],
  ["POST", "/api/stock-transfers/shops", "shop.create", "stock"],
  ["PUT", "/api/stock-transfers/shops/:id", "shop.update", "stock"],

  ["POST", "/api/entries", "entry.create", "cash"],
  ["PUT", "/api/entries/:id", "entry.update", "cash"],
  ["DELETE", "/api/entries/:id", "entry.delete", "cash"],
  ["PATCH", "/api/entries/:id/restore", "entry.restore", "cash"],
  ["POST", "/api/entries/:id/receipt", "entry.receipt_print", "cash"],
  ["POST", "/api/entries/reception/scan", "entry.reception_confirm", "cash"],

  ["GET", "/api/cash-closings", "closing.list", "cash"],
  ["GET", "/api/cash-closings/counted", "closing.list", "cash"],
  ["GET", "/api/cash-closings/:id", "closing.view", "cash"],
  ["PUT", "/api/cash-closings/draft", "closing.draft", "cash"],
  ["POST", "/api/cash-closings", "closing.submit", "cash"],
  ["POST", "/api/cash-closings/:id/resubmit", "closing.resubmit", "cash"],
  ["POST", "/api/cash-closings/:id/correction", "closing.correction", "cash"],
  ["POST", "/api/cash-closings/:id/validate", "closing.validate", "cash"],
  ["POST", "/api/cash-closings/:id/reject", "closing.reject", "cash"],
  ["POST", "/api/cash-closings/:id/reconcile", "closing.reconcile", "cash"],
  ["POST", "/api/cash-closings/:id/carry-forward", "closing.carry_forward", "cash"],
  ["POST", "/api/cash-closings/:id/withdraw", "closing.withdraw", "cash"],
  ["POST", "/api/cash-closings/:id/adjust-opening", "closing.adjust_opening", "cash"],

  ["POST", "/api/expenses", "expense.create", "expenses"],
  ["PUT", "/api/expenses/:id", "expense.update", "expenses"],
  ["PATCH", "/api/expenses/:id/validate", "expense.validate", "expenses"],
  ["PATCH", "/api/expenses/:id/reject", "expense.reject", "expenses"],
  ["POST", "/api/expenses/payout/scan", "expense.payout_confirm", "expenses"],
  ["POST", "/api/expenses/:id/receipt", "expense.receipt_print", "expenses"],
  ["POST", "/api/expenses/:id/receipt/reopen", "expense.receipt_reopen", "expenses"],
  ["DELETE", "/api/expenses/:id", "expense.delete", "expenses"],
  ["DELETE", "/api/expenses/:id/admin", "expense.admin_delete", "expenses"],

  ["POST", "/api/exchange-rates", "rate.create", "rates"],
  ["PUT", "/api/exchange-rates/:id", "rate.update", "rates"],
  ["PATCH", "/api/exchange-rates/:id/deactivate", "rate.deactivate", "rates"],

  ["POST", "/api/creditors", "creditor.create", "debts"],
  ["PUT", "/api/creditors/:id", "creditor.update", "debts"],
  ["PATCH", "/api/creditors/:id/archive", "creditor.archive", "debts"],
  ["POST", "/api/creditors/:id/loans", "loan.create", "debts"],

  ["PUT", "/api/customers/:id", "customer.update", "customers"],
  ["POST", "/api/customers/:id/recalculate", "customer.recalculate", "customers"],

  ["POST", "/api/users", "user.create", "users"],
  ["POST", "/api/users/:id/revoke-sessions", "user.revoke_sessions", "users"],
  ["PUT", "/api/users/:id/username", "user.rename", "users"],
  ["PUT", "/api/users/:id/password", "user.password_reset", "users"],
  ["PUT", "/api/users/:id/phone", "user.phone_change", "users"],
  ["PUT", "/api/users/:id/details", "user.details_change", "users"],
  ["PUT", "/api/users/:id/role", "user.role_change", "users"],
  ["PUT", "/api/users/:id/status", "user.status_change", "users"],
  ["DELETE", "/api/users/:id", "user.delete", "users"],
  ["PUT", "/api/users/:id/access", "user.access_change", "users"],
  ["PUT", "/api/users/:id/profile", "user.profile_change", "users"],

  ["PUT", "/api/settings/receipt", "settings.receipt_update", "settings"],

  ["GET", "/api/analytics/summary", "report.view", "reports"],
  ["GET", "/api/analytics/timeseries", "report.view_trend", "reports"],
  ["GET", "/api/audit", "audit.view", "security"],

  ["PATCH", "/api/notifications/read-all", "notification.read_all", "notifications"],
  ["PATCH", "/api/notifications/:id/read", "notification.read", "notifications"],
  ["PATCH", "/api/notifications/:id/unread", "notification.unread", "notifications"],
  ["DELETE", "/api/notifications/read", "notification.clear_read", "notifications"],
  ["DELETE", "/api/notifications/:id", "notification.delete", "notifications"],
  ["PATCH", "/api/notifications/preferences", "notification.preferences", "notifications"],
  ["POST", "/api/notifications/push/subscribe", "notification.device_subscribe", "notifications"],
  ["DELETE", "/api/notifications/push/subscribe", "notification.device_unsubscribe", "notifications"],
  ["PATCH", "/api/audit/:id/review", "audit.review", "security"],
];

// Reads worth journaling even when they succeed.
const SENSITIVE_READS = new Set([
  "receipt.token_read",
  "report.view",
  "audit.view",
  "closing.view",
]);

// Signs that the app is in use, and personal read-state clicks in the
// notification centre: high volume, no business effect. Not journaled when they succeed (refusals still are).
const UNJOURNALED_ACTIONS = new Set([
  "auth.activity",
  "notification.read_all",
  "notification.read",
  "notification.unread",
  "notification.clear_read",
  "notification.delete",
]);

// Actions that destroy, cancel or bypass a control.
const DESTRUCTIVE_ACTIONS = new Set([
  "sale.void",
  "sale.delete",
  "entry.delete",
  "expense.delete",
  "expense.admin_delete",
  "product.delete",
  "receipt.admin_override",
  "rate.deactivate",
  "creditor.archive",
  "user.delete",
]);

const PRIVILEGE_ACTIONS = new Set([
  "user.create",
  "user.role_change",
  "user.status_change",
  "user.delete",
  "user.access_change",
  // A sign-in identifier: as sensitive as the rights themselves.
  "user.phone_change",
  "user.password_reset",
]);

function normalizeRoute(originalUrl = "") {
  const pathOnly = String(originalUrl).split("?")[0].replace(/\/+$/, "") || "/";
  return pathOnly
    .split("/")
    .map((segment) => (OBJECT_ID.test(segment) ? ":id" : segment))
    .join("/");
}

function resourceIdOf(originalUrl = "") {
  const match = String(originalUrl).split("?")[0].match(/[a-f0-9]{24}/i);
  return match ? match[0] : null;
}

const INDEX = new Map(CATALOGUE.map(([method, route, action, category]) => [`${method} ${route}`, { action, category }]));

function describeRequest(method, originalUrl) {
  const route = normalizeRoute(originalUrl);
  const known = INDEX.get(`${method} ${route}`);
  if (known) return { route, ...known, known: true };
  const area = route.split("/")[2] || "api";
  return { route, action: `${area}.${method.toLowerCase()}`, category: "other", known: false };
}

module.exports = {
  CATALOGUE,
  DESTRUCTIVE_ACTIONS,
  PRIVILEGE_ACTIONS,
  SENSITIVE_READS,
  UNJOURNALED_ACTIONS,
  describeRequest,
  normalizeRoute,
  resourceIdOf,
};
