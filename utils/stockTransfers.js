// Stock sent to another shop: request by the stock manager, decision by an
// administrator. Every rule lives here; the routes only translate HTTP.
//
// Asking changes no stock. Approving takes every quantity out of the stock and
// marks the request approved in ONE transaction: all the products leave, or
// none does and the request stays pending. Until that decision the requester
// can do nothing more: no other request, no change, no withdrawal.
//
// An approved transfer leaves with a printed slip, scanned once at the exit:
//   approved → to_print → printed → out
//
// Stock figures are for administrators only (utils/stockPrivacy.js).
const mongoose = require("mongoose");
const Product = require("../models/Product");
const Shop = require("../models/Shop");
const StockTransfer = require("../models/StockTransfer");
const { createCode, hashCode } = require("./expenseReceipts");
const { enqueueNotification } = require("./notifications/service");
const { SELLABLE_PRODUCT_FILTER } = require("./productAvailability");
const { currentBusinessDate } = require("./queryHelpers");
const { applyStockChange, roundQuantity } = require("./stockLedger");
const { unitDimension } = require("./inventoryUnits");
const { decryptReceiptToken, encryptReceiptToken } = require("./receiptTokenCrypto");
const { canSeeStock } = require("./stockPrivacy");
const { runTransaction } = require("./transaction");

const MAX_ITEMS = 100;
const MAX_QUANTITY = 1_000_000;

class TransferError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** A transfer as this user may receive it: quantities asked for, no stock figure. */
function transferFor(user, transfer) {
  const without = (source, ...keys) => Object.fromEntries(Object.entries(source).filter(([key]) => !keys.includes(key)));
  const shown = without(transfer, "pendingOf", "requestKey");
  if (shown.exit) shown.exit = without(shown.exit, "codeHash", "codeCiphertext", "scanKey");
  if (canSeeStock(user)) return shown;
  return { ...shown, items: shown.items.map(({ product, name, category, unit, quantity }) => ({ product, name, category, unit, quantity })) };
}

const isId = (value) => typeof value === "string" && mongoose.isObjectIdOrHexString(value);
const shortText = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

// ---------------------------------------------------------------- shops

function parseShopName(value) {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (name.length < 2 || name.length > 80) throw new TransferError(400, "INVALID_SHOP_NAME", "Le nom de la boutique doit comporter entre 2 et 80 caractères");
  return { name, nameKey: name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase() };
}

const shopExists = (error) => (error?.code === 11000 ? new TransferError(409, "SHOP_EXISTS", "Une boutique porte déjà ce nom") : error);

async function createShop(user, body = {}) {
  try {
    return (await Shop.create({ ...parseShopName(body.name), createdBy: user._id })).toObject();
  } catch (error) {
    throw shopExists(error);
  }
}

async function updateShop(id, body = {}) {
  const set = {};
  if (body.name !== undefined) Object.assign(set, parseShopName(body.name));
  if (body.isActive !== undefined) {
    if (typeof body.isActive !== "boolean") throw new TransferError(400, "INVALID_SHOP", "Demande invalide");
    set.isActive = body.isActive;
  }
  if (!Object.keys(set).length) throw new TransferError(400, "INVALID_SHOP", "Demande invalide");
  let shop;
  try {
    shop = await Shop.findByIdAndUpdate(id, { $set: set }, { returnDocument: "after", runValidators: true }).lean();
  } catch (error) {
    throw shopExists(error);
  }
  if (!shop) throw new TransferError(404, "SHOP_NOT_FOUND", "Boutique introuvable");
  return shop;
}

const listShops = (user) => Shop.find(user.role === "admin" ? {} : { isActive: true }).select("name isActive").sort({ nameKey: 1 }).lean();

// ------------------------------------------------------------- products

/** Quantities already asked for in requests that wait for a decision. */
async function pendingQuantities(productIds) {
  const rows = await StockTransfer.aggregate([
    { $match: { status: "pending", ...(productIds ? { "items.product": { $in: productIds } } : {}) } },
    { $unwind: "$items" },
    { $group: { _id: "$items.product", quantity: { $sum: "$items.quantity" } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), roundQuantity(row.quantity)]));
}

/** What can still be asked for: active and in stock once the pending requests are served. No figure. */
async function transferableProducts() {
  const [products, pending] = await Promise.all([
    Product.find(SELLABLE_PRODUCT_FILTER).select("name category unit stock").sort({ name: 1 }).lean(),
    pendingQuantities(),
  ]);
  return products
    .filter((product) => roundQuantity(product.stock - (pending.get(String(product._id)) || 0)) > 0)
    .map(({ _id, name, category, unit }) => ({ _id, name, category, unit, whole: unitDimension(unit) === "piece" }));
}

// -------------------------------------------------------------- request

function parseItems(value) {
  if (!Array.isArray(value) || !value.length) throw new TransferError(400, "NO_ITEMS", "Ajoutez au moins un article");
  if (value.length > MAX_ITEMS) throw new TransferError(400, "TOO_MANY_ITEMS", "Une demande contient 100 articles au plus");
  const quantities = new Map();
  for (const item of value) {
    const quantity = Number(item?.quantity);
    if (!isId(item?.productId)) throw new TransferError(400, "INVALID_ITEM", "Article invalide");
    if (!["number", "string"].includes(typeof item.quantity) || !Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_QUANTITY || roundQuantity(quantity * 1000) % 1 !== 0) {
      throw new TransferError(400, "INVALID_QUANTITY", "Quantité invalide");
    }
    const id = item.productId.toLowerCase();
    if (quantities.has(id)) throw new TransferError(400, "DUPLICATE_ITEM", "Un article est présent deux fois dans la demande");
    quantities.set(id, quantity);
  }
  return quantities;
}

const stillPending = () => new TransferError(409, "REQUEST_PENDING", "Votre demande précédente attend encore la décision de l'administrateur. Vous pourrez en faire une autre ensuite.");

/** Records the request once: the same key sent again gets the request already recorded. */
async function requestTransfer(user, body = {}, requestKey = null) {
  const recorded = async () => {
    const transfer = requestKey ? await StockTransfer.findOne({ requestedBy: user._id, requestKey }).lean() : null;
    return transfer && { transfer, replayed: true };
  };
  const previous = await recorded();
  if (previous) return previous;
  try {
    return { transfer: await recordTransfer(user, body, requestKey), replayed: false };
  } catch (error) {
    // Its twin may have been recorded meanwhile, and even hold the stock asked for.
    const twin = await recorded();
    if (twin) return twin;
    // Two different requests at the same instant: the index kept only one.
    throw error?.code === 11000 && error.keyPattern?.pendingOf ? stillPending() : error;
  }
}

async function recordTransfer(user, body, requestKey) {
  if (await StockTransfer.exists({ requestedBy: user._id, status: "pending" })) throw stillPending();
  const quantities = parseItems(body.items);
  if (!isId(body.shopId)) throw new TransferError(400, "NO_SHOP", "Choisissez la boutique de destination");

  const shop = await Shop.findOne({ _id: body.shopId, isActive: true }).lean();
  if (!shop) throw new TransferError(409, "SHOP_UNAVAILABLE", "Cette boutique n'est plus disponible. Choisissez-en une autre.");

  const ids = [...quantities.keys()].map((id) => new mongoose.Types.ObjectId(id));
  const [products, pending] = await Promise.all([
    Product.find({ _id: { $in: ids } }).select("name category unit stock status").lean(),
    pendingQuantities(ids),
  ]);
  const byId = new Map(products.map((product) => [String(product._id), product]));
  const items = [...quantities].map(([id, quantity]) => {
    const product = byId.get(id);
    if (!product || product.status !== "active") throw new TransferError(409, "PRODUCT_UNAVAILABLE", `${product?.name || "Article"} n'est plus disponible. Actualisez la liste.`);
    if (unitDimension(product.unit) === "piece" && !Number.isInteger(quantity)) throw new TransferError(400, "INVALID_QUANTITY", "Quantité invalide");
    const available = Math.max(0, roundQuantity(product.stock - (pending.get(id) || 0)));
    if (quantity > available) {
      throw new TransferError(409, "INSUFFICIENT_STOCK", `Stock insuffisant pour ${product.name}. Réduisez la quantité demandée.`, { productId: id });
    }
    return { product: product._id, name: product.name, category: product.category || "", unit: product.unit || "", quantity };
  });

  const _id = new mongoose.Types.ObjectId();
  return runTransaction(async (session) => {
    const [created] = await StockTransfer.create([{
      _id,
      number: `TR-${currentBusinessDate().replaceAll("-", "")}-${_id.toString().slice(-6).toUpperCase()}`,
      shop: shop._id,
      shopName: shop.name,
      items,
      note: shortText(body.note, 300),
      requestedBy: user._id,
      pendingOf: user._id,
      requestedByName: String(user.username || "").slice(0, 120),
      ...(requestKey ? { requestKey } : {}),
    }], { session });
    await enqueueNotification("stock.transfer_requested", {
      resourceId: created._id,
      occurrence: String(created._id),
      params: { requestedBy: user.username, shopName: shop.name, count: items.length },
      actor: user._id,
    }, { session });
    return created.toObject();
  });
}

// ------------------------------------------------------------- decision

const decided = () => new TransferError(409, "ALREADY_DECIDED", "Cette demande n'est plus en attente");

async function closePending(id, filter, set, session = null) {
  const transfer = await StockTransfer.findOneAndUpdate({ _id: id, status: "pending", ...filter }, { $set: set, $unset: { pendingOf: "" } }, { returnDocument: "after", session }).lean();
  if (transfer) return transfer;
  if (!await StockTransfer.exists({ _id: id, ...filter }).session(session)) throw new TransferError(404, "TRANSFER_NOT_FOUND", "Demande de transfert introuvable");
  throw decided();
}

const reviewFields = (admin, note) => ({
  reviewedBy: admin._id,
  reviewedByName: String(admin.username || "").slice(0, 120),
  reviewedAt: new Date(),
  reviewNote: shortText(note, 300),
});

function approveTransfer(admin, id, note) {
  return runTransaction(async (session) => {
    // First the claim: of two decisions at once, only one takes the stock.
    const transfer = await closePending(id, {}, { status: "approved", ...reviewFields(admin, note) }, session);

    // Every article that no longer fits is named, not only the first one.
    const products = await Product.find({ _id: { $in: transfer.items.map((item) => item.product) } }).select("stock status").session(session).lean();
    const byId = new Map(products.map((product) => [String(product._id), product]));
    const problems = transfer.items.flatMap((item) => {
      const product = byId.get(String(item.product));
      const available = product?.status === "active" ? product.stock : 0;
      return item.quantity > available ? [{ name: item.name, quantity: item.quantity, available }] : [];
    });
    if (problems.length) {
      const detail = problems.map((item) => `${item.name} (demandé ${item.quantity}, disponible ${item.available})`).join(", ");
      throw new TransferError(409, "INSUFFICIENT_STOCK", `Transfert impossible, stock insuffisant : ${detail}`, { problems });
    }

    const items = [];
    for (const item of transfer.items) {
      // The conditional decrement is the real guard: a sale made at the same
      // moment cannot be oversold (utils/stockLedger.js).
      const changed = await applyStockChange({
        productId: item.product,
        quantity: -item.quantity,
        type: "transfer_out",
        session,
        user: admin,
        reason: `Transfert ${transfer.number} vers ${transfer.shopName}, demandé par ${transfer.requestedByName}`,
        requireActive: true,
      });
      items.push({ ...item, stockBefore: roundQuantity(changed.stock + item.quantity), stockAfter: changed.stock });
    }
    const code = createCode(CODE_PREFIX);
    const exit = { status: "to_print", prints: 0 };
    await StockTransfer.updateOne({ _id: transfer._id }, { $set: { items, exit: { ...exit, codeHash: hashCode(code), codeCiphertext: encryptReceiptToken(code) } } }, { session });
    return { ...transfer, items, exit };
  });
}

const rejectTransfer = (admin, id, note) => closePending(id, {}, { status: "rejected", ...reviewFields(admin, note) });

// --------------------------------------------------------- slip and exit

// "TRF:" + 16 characters, like the expense receipts ("DEP:"): never mistaken
// for a sale ("EDM1:") or for an expense.
const CODE_PREFIX = "TRF:";
const CODE_PATTERN = /^TRF:[0-9A-HJKMNP-TV-Z]{16}$/;

function normalizeCode(value) {
  if (typeof value !== "string" || value.length > 64) return null;
  const code = value.trim().toUpperCase(); // a keyboard scanner may send lower case
  return CODE_PATTERN.test(code) ? code : null;
}

const alreadyOut = (transfer) => new TransferError(409, "ALREADY_OUT", "Cette marchandise est déjà sortie : le bon ne peut plus être imprimé", { outAt: transfer.exit.outAt, outByName: transfer.exit.outByName });

/**
 * The slip of an approved transfer, for the requester or an administrator.
 * A torn slip can be printed again: every copy carries the same code, which
 * lets the goods out once, and says which print it is.
 */
async function printSlip(user, id) {
  const own = user.role === "admin" ? { _id: id } : { _id: id, requestedBy: user._id };
  const transfer = await StockTransfer.findOne(own).select("+exit.codeCiphertext").lean();
  if (!transfer) throw new TransferError(404, "TRANSFER_NOT_FOUND", "Demande de transfert introuvable");
  if (transfer.status !== "approved") throw new TransferError(409, "NOT_APPROVED", "Le bon s'imprime après la confirmation de l'administrateur");
  if (!transfer.exit) throw new TransferError(409, "NO_CONTROL", "Ce transfert a été confirmé avant le contrôle à la sortie");
  const code = decryptReceiptToken(transfer.exit.codeCiphertext);
  const printed = await StockTransfer.findOneAndUpdate(
    { _id: id, status: "approved", "exit.status": { $in: ["to_print", "printed"] } },
    { $set: { "exit.status": "printed", "exit.printedAt": new Date(), "exit.printedByName": String(user.username || "").slice(0, 120) }, $inc: { "exit.prints": 1 } },
    { returnDocument: "after" }
  ).lean();
  if (!printed) throw alreadyOut(await StockTransfer.findById(id).lean());
  return { transfer: printed, code };
}

/** Scan in "Contrôle sortie": the goods leave, once. `allowed` tells whether they may. */
async function confirmExit(user, value, scanKey = null) {
  const code = normalizeCode(value);
  if (!code) throw new TransferError(400, "INVALID", "Ce code n'est pas un bon de transfert");
  const codeHash = hashCode(code);
  const out = await StockTransfer.findOneAndUpdate(
    { "exit.codeHash": codeHash, status: "approved", "exit.status": "printed" },
    { $set: { "exit.status": "out", "exit.outAt": new Date(), "exit.outBy": user._id, "exit.outByName": String(user.username || "").slice(0, 120), ...(scanKey ? { "exit.scanKey": scanKey } : {}) } },
    { returnDocument: "after" }
  ).lean();
  if (out) return { transfer: out, allowed: true };
  const known = await StockTransfer.findOne({ "exit.codeHash": codeHash }).select("+exit.scanKey").lean();
  if (!known) throw new TransferError(404, "NOT_FOUND", "BON DE TRANSFERT INTROUVABLE");
  // The very scan already recorded, whose answer was lost: allowed again.
  const same = Boolean(scanKey) && known.exit.scanKey === scanKey && String(known.exit.outBy) === String(user._id);
  return { transfer: known, allowed: same, replayed: same };
}

// ----------------------------------------------------------------- list

/** Administrators read every request; the stock manager, their own. */
async function listTransfers(user, { status, skip, limit, period = {} }) {
  const own = user.role === "admin" ? {} : { requestedBy: user._id };
  const waitingExit = { status: "approved", "exit.status": { $in: ["to_print", "printed"] } };
  const filter = { ...own, ...period, ...(status === "to_control" ? waitingExit : status ? { status } : {}) };
  const [data, total, pendingCount, toControlCount] = await Promise.all([
    StockTransfer.find(filter).sort({ requestedAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
    StockTransfer.countDocuments(filter),
    StockTransfer.countDocuments({ ...own, status: "pending" }),
    StockTransfer.countDocuments({ ...own, ...waitingExit }),
  ]);
  if (!canSeeStock(user)) return { data: data.map((row) => transferFor(user, row)), total, pendingCount, toControlCount };
  // Beside each pending quantity, the stock as it is now.
  const ids = data.filter((row) => row.status === "pending").flatMap((row) => row.items.map((item) => item.product));
  const products = ids.length ? await Product.find({ _id: { $in: ids } }).select("stock status").lean() : [];
  const stocks = new Map(products.map((product) => [String(product._id), product.status === "active" ? product.stock : 0]));
  return {
    data: data.map((row) => (row.status !== "pending" ? row : { ...row, items: row.items.map((item) => ({ ...item, currentStock: stocks.get(String(item.product)) ?? 0 })) })),
    total,
    pendingCount,
    toControlCount,
  };
}

module.exports = {
  TransferError,
  approveTransfer,
  confirmExit,
  createShop,
  listShops,
  listTransfers,
  printSlip,
  rejectTransfer,
  requestTransfer,
  transferFor,
  transferableProducts,
  updateShop,
};
