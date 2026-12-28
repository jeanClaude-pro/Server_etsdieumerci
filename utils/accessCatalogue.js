// The modules an administrator can open to a user, and what the user may do in
// each. THE list: the server decides from it, and the client shows the same one
// (jean-client/src/access/catalogue.ts, compared by test/moduleAccess.test.js).
//
// A module is named by its page ("/" is "Nouvelle vente", for history's sake).
// Opening a module gives what the page shows; each action is given apart.
// A module without actions does one thing, which opening it allows.
//
// Not in the list, hence the administrators' alone: Administration, the
// approvals, the audit log, and whatever shows stock figures: the dashboard
// and the stock card (utils/stockPrivacy.js). Also never an action here, because the shop's
// rules keep them for administrators: validating expenses, approving changes
// and transfers, correcting or deleting records, passwords.
const MODULES = Object.freeze({
  "/": ["sell", "price", "transfer"], // Nouvelle vente
  "/entry": [],
  "/sortie": [],
  "/rate": ["propose"],
  "/sales": ["edit", "print"],
  "/entryhistory": [],
  "/sortiehistory": ["edit", "delete", "print"],
  "/products": ["create", "restock"],
  "/customers": [],
  "/payment-approval": ["expenses"],
  "/payment-verification": [],
  "/reports": [],
  "/reports/cash-closing": [],
  "/remboursements": ["create", "loan"],
});

const SHOP_FLOOR = {
  "/": ["sell", "price"],
  "/entry": [],
  "/sortie": [],
  "/sales": ["edit", "print"],
  "/entryhistory": [],
  "/sortiehistory": ["edit", "delete", "print"],
};

/** What each role may do until an administrator chooses otherwise for a user. */
const ROLE_ACCESS = Object.freeze({
  admin: MODULES,
  manager: { ...SHOP_FLOOR, "/rate": ["propose"], "/products": [] },
  inventory_manager: { ...SHOP_FLOOR, "/": ["sell", "price", "transfer"], "/products": [], "/payment-verification": [] },
  cashier_supervisor: { ...SHOP_FLOOR, "/payment-approval": ["expenses"], "/reports/cash-closing": [] },
  staff: {},
});

module.exports = { MODULES, ROLE_ACCESS };
