// The exchange rate is the one in force on the server, never the one a browser
// sends: a page left open since yesterday, or a hand-made request, would turn
// the same francs into other dollars.
const ExchangeRate = require("../models/ExchangeRate");

const RATE_CHANGED = Object.freeze({
  code: "RATE_CHANGED",
  error: "Le taux de change a été modifié. Vérifiez les montants puis validez à nouveau.",
});

/** Are the rates used by the request (those it gives) the rate in force? */
async function usesCurrentRate(...rates) {
  const given = rates.filter((rate) => rate !== undefined && rate !== null && rate !== "").map(Number);
  if (!given.length) return true;
  const current = await ExchangeRate.getCurrentRate();
  return Boolean(current) && given.every((rate) => Math.abs(rate - current.rate) < 1e-6);
}

module.exports = { RATE_CHANGED, usesCurrentRate };
