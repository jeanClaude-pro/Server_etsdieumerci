// Central allowlist of the business events that may notify administrators.
//
// Nothing outside this table can produce a notification: enqueue() refuses
// any other type. To add, disable or tune an event, edit this file only — the
// routes merely say "this happened" with the event type and a reference.
//
// Each entry defines:
//   category   — groups events in the notification centre and filters
//   priority   — high | normal | low (push urgency, grouping, retention)
//   resource   — the business record the notification points to
//   push       — whether a device notification is appropriate
//   dedupe     — what makes two occurrences "the same event"
//                 "resource": one notification per record
//                 "occurrence": one per occurrence id given by the caller
//                 "cooldown": at most one per record per cooldownMs
//   unreadRetentionDays — optional shorter retention for unread items
//   params     — the only parameter names kept (short display values)
//
// Translation keys are derived from the type: notifications.events.<type>.title
// and .body on the client, and pushText.js for lock-screen-safe push texts.

const CATEGORIES = Object.freeze(["sales", "finance", "debts", "inventory", "verification", "administration"]);
const PRIORITIES = Object.freeze(["high", "normal", "low"]);
const RESOURCE_TYPES = Object.freeze([
  "sale", "saleEdit", "changeRequest", "expense", "entry", "cashClosing", "product", "creditor", "user", "exchangeRate", "settings", "stockTransfer",
]);

// These four events must NEVER notify anyone (push, in-app, history, counters,
// outbox). The patterns also catch renamed equivalents, so a "new sale",
// "low stock", "security" or "payment confirmed" event cannot slip in under
// another name. The underlying business records and the security audit log
// keep working exactly as before.
const PROHIBITED_EVENT_TYPES = Object.freeze([
  "sale.created",
  "inventory.low_stock",
  "security.alert",
  "payment.confirmed",
]);
const PROHIBITED_PATTERNS = Object.freeze([
  /^sale\.(created|registered|new|recorded|completed)$/,
  /(^|[._-])(low[._-]?stock|stock[._-]?low|stock[._-]?warning|minimum[._-]?stock|min[._-]?stock|reorder)([._-]|$)/,
  /(^|[._-])(security|intrusion|login[._-]?fail(ed|ure)?|suspicious|brute[._-]?force)([._-]|$)/,
  /(^|[._])payment[_-]?(confirmed|approved|received|accepted|validated|ok)([._]|$)/,
  /^payment\./,
]);

function isProhibitedEventType(type) {
  const value = String(type || "").toLowerCase();
  return PROHIBITED_EVENT_TYPES.includes(value) || PROHIBITED_PATTERNS.some((pattern) => pattern.test(value));
}

const id = (value) => (value ? String(value) : "");

// Destinations inside the client application. Only these shapes are ever sent
// to a browser; the service worker and the app re-validate them.
const ROUTES = Object.freeze({
  saleEdit: (resourceId) => `/admin/sale-edit-approvals?sale=${id(resourceId)}`,
  changeRequest: (resourceId) => `/admin/sale-edit-approvals?request=${id(resourceId)}`,
  sale: (resourceId) => `/sales?sale=${id(resourceId)}`,
  expense: (resourceId) => `/sortiehistory?expense=${id(resourceId)}`,
  entry: (resourceId) => `/entryhistory?entry=${id(resourceId)}`,
  cashClosing: (resourceId) => `/reports/cash-closing?closing=${id(resourceId)}`,
  product: (resourceId) => `/products?product=${id(resourceId)}`,
  creditor: (resourceId) => `/remboursements?creditor=${id(resourceId)}`,
  user: (resourceId) => `/admin?user=${id(resourceId)}`,
  exchangeRate: () => "/rate",
  settings: () => "/admin",
  // Opens over "Nouvelle vente" ("/" would redirect and lose the request).
  stockTransfer: (resourceId) => `/new-sale?transfer=${id(resourceId)}`,
});

const SAFE_ROUTE = /^\/(?:[a-z0-9-]+(?:\/[a-z0-9-]+)*)?(?:\?[a-z]+=[a-f0-9]{24})?$/;

function isSafeRoute(route) {
  return typeof route === "string" && route.length <= 120 && SAFE_ROUTE.test(route);
}

const MINUTE = 60 * 1000;

const EVENTS = {
  // ---------------------------------------------------------------- sales
  // A non-administrator asked for a modification (sortie, exchange rate,
  // account…); nothing changes until an administrator approves it.
  "approval.requested": {
    category: "administration", priority: "high", resource: "changeRequest", push: true, dedupe: "occurrence",
    params: ["action", "requestedBy", "reference"],
  },
  "sale.edit_requested": {
    category: "sales", priority: "high", resource: "saleEdit", push: true, dedupe: "occurrence",
    params: ["saleNumber", "requestedBy"],
  },
  "sale.edit_approved": {
    category: "sales", priority: "normal", resource: "sale", push: true, dedupe: "occurrence",
    params: ["saleNumber", "reviewedBy"],
  },
  "sale.edit_rejected": {
    category: "sales", priority: "normal", resource: "sale", push: true, dedupe: "occurrence",
    params: ["saleNumber", "reviewedBy"],
  },
  "sale.voided": {
    category: "sales", priority: "normal", resource: "sale", push: true, dedupe: "resource",
    params: ["saleNumber", "actor"],
  },
  "sale.deleted": {
    category: "sales", priority: "normal", resource: "sale", push: true, dedupe: "resource",
    params: ["saleNumber", "actor"],
  },
  "sale.corrected": {
    category: "sales", priority: "normal", resource: "sale", push: true, dedupe: "occurrence",
    params: ["saleNumber", "actor"],
  },

  // -------------------------------------------------------------- finance
  "expense.approval_requested": {
    category: "finance", priority: "high", resource: "expense", push: true, dedupe: "resource",
    params: ["expenseId", "kind", "actor"],
  },
  "expense.recorded": {
    category: "finance", priority: "normal", resource: "expense", push: true, dedupe: "resource",
    params: ["expenseId", "actor"],
  },
  "expense.updated": {
    category: "finance", priority: "normal", resource: "expense", push: true, dedupe: "occurrence",
    params: ["expenseId", "actor"],
  },
  "expense.rejected": {
    category: "finance", priority: "normal", resource: "expense", push: true, dedupe: "resource",
    params: ["expenseId", "actor"],
  },
  "expense.deleted": {
    category: "finance", priority: "normal", resource: "expense", push: true, dedupe: "resource",
    params: ["expenseId", "actor"],
  },
  "cash.entry_corrected": {
    category: "finance", priority: "normal", resource: "entry", push: true, dedupe: "occurrence",
    params: ["entryId", "actor"],
  },
  "cash.entry_deleted": {
    category: "finance", priority: "normal", resource: "entry", push: true, dedupe: "occurrence",
    params: ["entryId", "actor"],
  },
  "cash.entry_restored": {
    category: "finance", priority: "low", resource: "entry", push: false, dedupe: "occurrence",
    params: ["entryId", "actor"], unreadRetentionDays: 30,
  },

  // One consolidated notification per declaration: it carries the outcome
  // (balanced, shortage, surplus) instead of a second alert. The amount is
  // shown inside the application only, never on a lock screen (pushText.js).
  "cash.closing_submitted": {
    category: "finance", priority: "high", resource: "cashClosing", push: true, dedupe: "occurrence",
    params: ["businessDate", "outcome", "amountUSD", "actor"],
  },
  "cash.closing_review_required": {
    category: "finance", priority: "normal", resource: "cashClosing", push: true, dedupe: "occurrence",
    params: ["businessDate"],
  },
  "cash.withdrawn": {
    category: "finance", priority: "normal", resource: "cashClosing", push: true, dedupe: "occurrence",
    params: ["businessDate", "actor"],
  },
  "cash.carried_forward": {
    category: "finance", priority: "low", resource: "cashClosing", push: false, dedupe: "occurrence",
    params: ["businessDate", "destinationDate", "actor"], unreadRetentionDays: 30,
  },

  // ---------------------------------------------------------------- debts
  "debt.creditor_created": {
    category: "debts", priority: "low", resource: "creditor", push: false, dedupe: "resource",
    params: ["creditorName", "actor"], unreadRetentionDays: 30,
  },
  "debt.recorded": {
    category: "debts", priority: "normal", resource: "creditor", push: true, dedupe: "occurrence",
    params: ["creditorName", "actor"],
  },
  "debt.repayment_applied": {
    category: "debts", priority: "normal", resource: "creditor", push: true, dedupe: "occurrence",
    params: ["creditorName", "expenseId", "actor"],
  },
  "debt.creditor_archived": {
    category: "debts", priority: "normal", resource: "creditor", push: true, dedupe: "resource",
    params: ["creditorName", "actor"],
  },

  // ------------------------------------------------------------ inventory
  // One notification when a product goes from available to zero (the ledger
  // movement that emptied it is the occurrence), never while it stays empty.
  "inventory.out_of_stock": {
    category: "inventory", priority: "high", resource: "product", push: true, dedupe: "occurrence",
    params: ["productName"],
  },
  "inventory.stock_adjusted": {
    category: "inventory", priority: "normal", resource: "product", push: true, dedupe: "occurrence",
    params: ["productName", "actor"],
  },
  // The stock manager asks to send stock to another shop; nothing leaves the
  // stock until an administrator approves.
  "stock.transfer_requested": {
    category: "inventory", priority: "high", resource: "stockTransfer", push: true, dedupe: "occurrence",
    params: ["requestedBy", "shopName", "count"],
  },
  "inventory.product_deactivated": {
    category: "inventory", priority: "normal", resource: "product", push: true, dedupe: "occurrence",
    params: ["productName", "actor"],
  },
  "inventory.product_reactivated": {
    category: "inventory", priority: "low", resource: "product", push: false, dedupe: "occurrence",
    params: ["productName", "actor"], unreadRetentionDays: 30,
  },

  // --------------------------------------------- payment & exit control
  // A cancelled or superseded receipt presented at the cash desk or the exit:
  // an exceptional discrepancy, at most one alert per receipt per 30 minutes.
  "verification.invalid_receipt": {
    category: "verification", priority: "high", resource: "sale", push: true, dedupe: "cooldown",
    cooldownMs: 30 * MINUTE, params: ["saleNumber", "stage", "reason", "actor"],
  },
  "verification.manual_override": {
    category: "verification", priority: "normal", resource: "sale", push: true, dedupe: "occurrence",
    params: ["count", "actor"],
  },

  // ------------------------------------------------------- administration
  "user.created": {
    category: "administration", priority: "normal", resource: "user", push: true, dedupe: "resource",
    params: ["username", "role", "actor"],
  },
  "user.role_changed": {
    category: "administration", priority: "normal", resource: "user", push: true, dedupe: "occurrence",
    params: ["username", "fromRole", "toRole", "actor"],
  },
  "user.password_reset": {
    category: "administration", priority: "normal", resource: "user", push: true, dedupe: "occurrence",
    params: ["username", "actor"],
  },
  "user.deactivated": {
    category: "administration", priority: "normal", resource: "user", push: true, dedupe: "occurrence",
    params: ["username", "actor"],
  },
  "user.reactivated": {
    category: "administration", priority: "normal", resource: "user", push: true, dedupe: "occurrence",
    params: ["username", "actor"],
  },
  "user.deleted": {
    category: "administration", priority: "normal", resource: "user", push: true, dedupe: "resource",
    params: ["username", "actor"],
  },
  "config.exchange_rate_changed": {
    category: "administration", priority: "normal", resource: "exchangeRate", push: true, dedupe: "occurrence",
    params: ["previousRate", "newRate", "actor"],
  },
  "config.receipt_settings_changed": {
    category: "administration", priority: "low", resource: "settings", push: false, dedupe: "occurrence",
    params: ["actor"], unreadRetentionDays: 30,
  },
};

for (const [type, definition] of Object.entries(EVENTS)) {
  if (isProhibitedEventType(type)) throw new Error(`Notification registry: ${type} is a prohibited event`);
  if (!CATEGORIES.includes(definition.category)) throw new Error(`Notification registry: bad category for ${type}`);
  if (!PRIORITIES.includes(definition.priority)) throw new Error(`Notification registry: bad priority for ${type}`);
  if (!ROUTES[definition.resource]) throw new Error(`Notification registry: no route for ${type}`);
  if (!["resource", "occurrence", "cooldown"].includes(definition.dedupe)) {
    throw new Error(`Notification registry: bad dedupe policy for ${type}`);
  }
  if (definition.dedupe === "cooldown" && !(definition.cooldownMs > 0)) {
    throw new Error(`Notification registry: cooldown missing for ${type}`);
  }
  Object.freeze(definition.params);
  Object.freeze(definition);
}
Object.freeze(EVENTS);

function eventDefinition(type) {
  return Object.prototype.hasOwnProperty.call(EVENTS, type) ? EVENTS[type] : null;
}

function routeFor(type, resourceId) {
  const definition = eventDefinition(type);
  if (!definition) return null;
  const route = ROUTES[definition.resource](resourceId);
  return isSafeRoute(route) ? route : null;
}

/**
 * Stable identity of one business event. Two enqueue() calls with the same
 * key are the same event: retried requests and outbox retries never create a
 * second notification.
 */
function dedupeKeyFor(type, { resourceId, occurrence, now = Date.now() } = {}) {
  const definition = eventDefinition(type);
  if (!definition) throw new Error(`Unknown notification event: ${type}`);
  const resource = id(resourceId) || "-";
  if (definition.dedupe === "resource") return `${type}:${resource}`;
  if (definition.dedupe === "cooldown") {
    return `${type}:${resource}:${occurrence ? `${String(occurrence).slice(0, 40)}:` : ""}${Math.floor(now / definition.cooldownMs)}`;
  }
  if (!occurrence) throw new Error(`Notification ${type} needs an occurrence id`);
  return `${type}:${resource}:${String(occurrence).slice(0, 80)}`;
}

const MAX_PARAM_LENGTH = 80;
// Control characters (U+0000–U+001F, U+007F) become spaces in stored labels.
const withoutControlCharacters = (value) =>
  Array.from(String(value), (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 ? " " : char;
  }).join("");

/** Keeps only the declared parameters, as short primitive display values. */
function cleanParams(type, params = {}) {
  const definition = eventDefinition(type);
  const output = {};
  if (!definition || !params || typeof params !== "object") return output;
  for (const name of definition.params) {
    const value = params[name];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "number") {
      if (Number.isFinite(value)) output[name] = value;
    } else if (typeof value === "boolean") {
      output[name] = value;
    } else {
      output[name] = withoutControlCharacters(value).trim().slice(0, MAX_PARAM_LENGTH);
    }
  }
  return output;
}

module.exports = {
  CATEGORIES,
  EVENTS,
  PRIORITIES,
  PROHIBITED_EVENT_TYPES,
  RESOURCE_TYPES,
  cleanParams,
  dedupeKeyFor,
  eventDefinition,
  isProhibitedEventType,
  isSafeRoute,
  routeFor,
};
