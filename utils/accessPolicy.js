// Who may open which module, and do what in it.
//
// The client receives the result (effectiveAccess, sent with the session) to
// build its menus and buttons. THIS file is the one that decides: a route
// protected here refuses the request even if a user crafts it by hand.
//
//   1. An administrator may do everything; nobody can restrict one.
//   2. A user whose access was chosen by an administrator (User.access) has
//      exactly that, whatever the role.
//   3. Otherwise the role decides (utils/accessCatalogue.js).
//   4. Pages outside the catalogue belong to administrators alone.
//
// Read from the database on every request: a change applies at once.
const { MODULES, ROLE_ACCESS } = require("./accessCatalogue");

const ADMIN_PATH = "/admin";

// Modules that the pages-only permissions of earlier versions could change.
const FORMER_PAGES = ["/", "/entry", "/sortie", "/rate", "/sales", "/entryhistory", "/sortiehistory", "/products"];

/**
 * Permissions stored before modules had actions (User.permissions and
 * User.actionPermissions), read with the meaning they had. Null: none.
 * They disappear when an administrator saves the user's access.
 */
function formerAccess(user) {
  const pages = (user.permissions || []).filter((page) => page !== ADMIN_PATH);
  const extra = user.actionPermissions || [];
  const prices = extra.includes("edit_receipts");
  const reprints = extra.includes("reprint_receipts");
  if (!pages.length && !prices && !reprints) return null;

  const byRole = ROLE_ACCESS[user.role] || {};
  const access = { ...byRole };
  if (pages.length) {
    for (const page of FORMER_PAGES) {
      if (!pages.includes(page)) delete access[page];
      else if (!access[page]) {
        access[page] = page === "/" ? (user.role === "staff" ? ["sell"] : ["sell", "price"])
          : page === "/sales" || page === "/sortiehistory" ? [...MODULES[page]] : [];
      }
    }
  }
  if (prices && access["/"]) access["/"] = [...new Set([...access["/"], "price"])];
  if (reprints && access["/sales"]) access["/sales"] = [...new Set([...access["/sales"], "print"])];
  return access;
}

/** Access chosen for this user: { page: [actions] }, or null when the role decides. */
function chosenAccess(user) {
  if (!user || user.role === "admin") return null;
  if (Array.isArray(user.access)) {
    // Saved before a module or an action was withdrawn: that part opens nothing.
    return Object.fromEntries(user.access.filter(({ module }) => Object.hasOwn(MODULES, module))
      .map(({ module, actions }) => [module, (actions || []).filter((action) => MODULES[module].includes(action))]));
  }
  return formerAccess(user);
}

function effectiveAccess(user) {
  if (!user?.role || user.isActive === false) return {};
  return chosenAccess(user) || ROLE_ACCESS[user.role] || {};
}

/** Same access as a list, in the order of the catalogue: the shape stored and sent. */
const asList = (access) => Object.keys(MODULES).filter((module) => access[module])
  .map((module) => ({ module, actions: MODULES[module].filter((action) => access[module].includes(action)) }));

/**
 * The access an administrator sends for a user. Null means "by the role".
 * Anything unknown is refused, never ignored: what is saved is what was shown.
 */
function parseAccess(value) {
  if (value === null) return { access: null };
  const problem = { error: "Accès demandé invalide" };
  if (!Array.isArray(value) || value.length > Object.keys(MODULES).length) return problem;
  const access = {};
  for (const item of value) {
    const { module, actions } = item || {};
    if (typeof module !== "string" || !Object.hasOwn(MODULES, module) || access[module] || !Array.isArray(actions)) return problem;
    if (new Set(actions).size !== actions.length || actions.some((action) => !MODULES[module].includes(action))) return problem;
    access[module] = actions;
  }
  return { access: asList(access) };
}

function canAccessPage(user, path) {
  if (!user || !user.role || user.isActive === false) return false;
  if (user.role === "admin") return true;
  return Object.hasOwn(MODULES, path) && Boolean(effectiveAccess(user)[path]);
}

function canDo(user, path, action) {
  if (!MODULES[path]?.includes(action)) throw new Error(`Unknown action: ${path} ${action}`);
  if (!canAccessPage(user, path)) return false;
  return user.role === "admin" || effectiveAccess(user)[path].includes(action);
}

/** May type a selling price; the others sell at the catalogue price. */
const canSetPrices = (user) => canDo(user, "/", "price");

function refuse(res, denied) {
  res.locals.accessDenied = denied;
  return res.status(403).json({
    code: "ACCESS_DENIED",
    // Both fields: the screens read one or the other.
    error: "Accès refusé : votre rôle ne permet pas cette opération.",
    message: "Accès refusé : votre rôle ne permet pas cette opération.",
  });
}

/**
 * Express middleware: the request passes when the user may open at least one
 * of the given pages. Must run after the authentication middleware.
 */
function requirePageAccess(...paths) {
  return (req, res, next) => (paths.some((path) => canAccessPage(req.user, path)) ? next() : refuse(res, { reason: "page_access", pages: paths }));
}

/** Same, for one action of one module. */
function requireAction(path, action) {
  if (!MODULES[path]?.includes(action)) throw new Error(`Unknown action: ${path} ${action}`);
  return (req, res, next) => (canDo(req.user, path, action) ? next() : refuse(res, { reason: "action_access", pages: [path], action }));
}

/** Entries and expenses: the papers are scanned by the cashier supervisor, nobody else. */
function requireCashDesk(req, res, next) {
  if (req.user?.role === "cashier_supervisor") return next();
  return refuse(res, { reason: "role" });
}

function requireAdmin(req, res, next) {
  if (req.user?.role === "admin") return next();
  res.locals.accessDenied = { reason: "admin_required" };
  return res.status(403).json({ code: "ACCESS_DENIED", message: "Accès réservé aux administrateurs." });
}

module.exports = {
  ADMIN_PATH,
  asList,
  canAccessPage,
  canDo,
  canSetPrices,
  chosenAccess,
  effectiveAccess,
  parseAccess,
  requireAction,
  requireAdmin,
  requireCashDesk,
  requirePageAccess,
};
