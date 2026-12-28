// Stock figures are for administrators only. Everybody else learns whether an
// article is available, never how many pieces are left: the figure does not
// leave the server, so no screen, copy of the app or hand-made request shows it.
const { stockHealth } = require("./productAvailability");

const STOCK_FIELDS = ["stock", "minStock", "lastStockUpdatedAt", "stockTrackedSince"];

const canSeeStock = (user) => user?.role === "admin";

/** A product as this user may receive it: `availability` instead of the figures. */
function productFor(user, product) {
  const plain = typeof product?.toObject === "function" ? product.toObject() : { ...product };
  const availability = { out: "out", low: "low" }[stockHealth(plain)] || "in";
  if (!canSeeStock(user)) for (const field of STOCK_FIELDS) delete plain[field];
  return { ...plain, availability };
}

module.exports = { STOCK_FIELDS, canSeeStock, productFor };
