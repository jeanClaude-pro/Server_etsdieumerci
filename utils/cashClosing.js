// Daily cash closing: declaration, administrator review, corrections and
// carry-forward to another day. Every rule lives here; the routes only
// translate HTTP. Each change is one MongoDB transaction that writes the
// closing, its history line (CashClosingEvent), the entries when there are
// any, and the notification job together — or nothing at all.
const mongoose = require("mongoose");
const CashClosing = require("../models/CashClosing");
const CashClosingEvent = require("../models/CashClosingEvent");
const ChangeRequest = require("../models/ChangeRequest");
const Entry = require("../models/Entry");
const ExchangeRate = require("../models/ExchangeRate");
const { runTransaction } = require("./transaction");
const { enqueueNotification } = require("./notifications/service");
const { CALCULATION_VERSION, computeCashFigures } = require("./cashFlow");
const { CARRY_FORWARD } = require("./entryClassification");
const { closingResult, outcomeOf, withClosingResult } = require("./closingResult");
const { round2 } = require("./profitPipeline");
const { addBusinessDays, businessDateEnd, businessDateStart, currentBusinessDate, nextBusinessDate } = require("./queryHelpers");

// Far above anything a shop's drawer can hold: stops a typing mistake.
const MAX_USD = 5_000_000;
// How far ahead cash may be put aside: a wrong year must not lose it.
const MAX_DAYS_AHEAD = 31;

class ClosingError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// --------------------------------------------------------------- amounts

function parseAmount(value) {
  const field = "physicalCashUSD";
  const text = typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) {
    throw new ClosingError(400, "INVALID_AMOUNT", "Le montant en USD doit être un nombre positif ou nul avec deux décimales au plus", { field });
  }
  const amount = Number(text);
  if (amount > MAX_USD) throw new ClosingError(400, "AMOUNT_TOO_LARGE", "Le montant déclaré est anormalement élevé", { field });
  return amount;
}

/**
 * The cash is counted in dollars only. `physicalCashFC` stays in the records
 * for the closings made before this rule; a new amount in francs is refused,
 * never ignored, so that no money can be lost on the way.
 */
function parseCounted(body) {
  const fc = body?.physicalCashFC;
  if (fc !== undefined && fc !== null && fc !== 0 && fc !== "0") {
    throw new ClosingError(400, "USD_ONLY", "La clôture de caisse se fait en dollars uniquement", { field: "physicalCashFC" });
  }
  return { physicalCashUSD: parseAmount(body?.physicalCashUSD), physicalCashFC: 0 };
}

function parseDeclaration(body = {}) {
  const observations = body.observations === undefined || body.observations === null ? "" : body.observations;
  if (typeof observations !== "string" || observations.length > 1000) {
    throw new ClosingError(400, "INVALID_OBSERVATIONS", "Les observations ne peuvent pas dépasser 1000 caractères");
  }
  return {
    ...parseCounted(body),
    observations: observations.trim(),
  };
}

function parseReason(value, code = "REASON_REQUIRED") {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason.length < 3 || reason.length > 500) throw new ClosingError(400, code, "Un motif de 3 à 500 caractères est obligatoire");
  return reason;
}

const inUSD = (usd, fc, rate) => round2(usd + fc / rate);
const inFC = (usd, fc, rate) => Math.round(usd * rate + fc);

const dayRange = (businessDate) => ({ $gte: businessDateStart(businessDate), $lte: businessDateEnd(businessDate) });

/**
 * Figures of one business day. The opening is also known without any entry:
 * the day before was settled (nothing left, taken, or put aside for later).
 */
async function dayFigures(businessDate, session = null) {
  const figures = await computeCashFigures(dayRange(businessDate), { session });
  if (!figures.openingKnown) {
    figures.openingKnown = Boolean(await CashClosing.exists({
      closingKey: addBusinessDays(businessDate, -1), carryForwardStatus: { $in: ["carried_forward", "withdrawn"] },
    }).session(session));
  }
  return figures;
}

async function currentRate(session) {
  const rate = await ExchangeRate.findOne({ isActive: true }).sort({ effectiveFrom: -1 }).session(session || null).lean();
  if (!rate?.rate) throw new ClosingError(409, "NO_EXCHANGE_RATE", "Aucun taux d'échange actif : enregistrez le taux avant la clôture");
  return { rate: rate.rate, rateId: rate._id, effectiveFrom: rate.effectiveFrom || null };
}

/** Counted cash against the net cash (utils/closingResult.js), at one rate. */
function compare(declared, expected, rate) {
  const declaredUSD = inUSD(declared.physicalCashUSD, declared.physicalCashFC, rate);
  return {
    normalizedPhysicalCashUSD: declaredUSD,
    normalizedPhysicalCashFC: inFC(declared.physicalCashUSD, declared.physicalCashFC, rate),
    ...closingResult(declaredUSD, expected.theoreticalNetCashUSD, rate),
  };
}

function expectedFields(figures, rate) {
  const { physical, netCash } = figures;
  const expectedUSD = inUSD(physical.expectedUSD, physical.expectedFC, rate);
  return {
    theoreticalNetCashUSD: netCash.netUSD,
    theoreticalNetCashFC: Math.round(netCash.netUSD * rate),
    expectedPhysicalCashUSD: expectedUSD,
    expectedPhysicalCashFC: inFC(physical.expectedUSD, physical.expectedFC, rate),
    expectedNativeUSD: physical.expectedUSD,
    expectedNativeFC: physical.expectedFC,
    rateValuationUSD: round2(expectedUSD - physical.bookValueUSD) + 0,
    currencySplitReliable: figures.currencySplitReliable,
    breakdown: {
      netCash,
      opening: physical.opening,
      openingKnown: figures.openingKnown,
      cashSales: physical.cashSales,
      cashEntries: physical.cashEntries,
      cashExpenses: physical.cashExpenses,
      ...figures.apart,
      ...figures.handover,
    },
    calculatedAt: new Date(),
    calculationVersion: CALCULATION_VERSION,
  };
}

// Same net cash as in the reports? Nothing else decides whether a closing is
// still right: closing = counted cash − net cash.
const sameNetCash = (closing, figures) => Math.abs(closing.theoreticalNetCashUSD - figures.netCash.netUSD) < 0.005;

// The content of the drawer only explains the closing, on the reports page.
const sameDrawer = (closing, figures) =>
  Math.abs(closing.expectedNativeUSD - figures.physical.expectedUSD) < 0.005 &&
  closing.expectedNativeFC === figures.physical.expectedFC;

/**
 * The closing with the figures of the day as the reports show them now: what
 * administrators see. The record keeps the figures of the count until an
 * administrator revises it (reconcileClosing).
 */
function reported(closing, figures) {
  if (sameNetCash(closing, figures)) return closing;
  const rate = closing.exchangeRateSnapshot.rate;
  const expected = expectedFields(figures, rate);
  return { ...closing, ...expected, ...compare(closing, expected, rate) };
}

/** Same, for the lists: only a closing marked "to review" can differ. */
const reportedNow = async (closing) => (closing.reviewRequired ? reported(closing, await dayFigures(closing.businessDate)) : closing);

const SNAPSHOT_FIELDS = [
  "physicalCashUSD", "physicalCashFC", "observations", "status", "normalizedPhysicalCashUSD", "normalizedPhysicalCashFC",
  "theoreticalNetCashUSD", "expectedPhysicalCashUSD", "expectedPhysicalCashFC", "expectedNativeUSD", "expectedNativeFC",
  "discrepancyUSD", "discrepancyFC", "outcome", "revision",
];
const snapshotOf = (closing) => ({
  ...Object.fromEntries(SNAPSHOT_FIELDS.map((field) => [field, closing[field] ?? null])),
  exchangeRate: closing.exchangeRateSnapshot?.rate ?? null,
});

// --------------------------------------------------------------- history

const actorFields = (ctx) => ({
  actor: ctx?.user?._id || null,
  actorName: String(ctx?.user?.username || "").slice(0, 120),
  actorRole: String(ctx?.user?.role || "").slice(0, 40),
  approvedByName: String(ctx?.approvedBy || "").slice(0, 120),
  requestId: ctx?.requestId || null,
});

async function addEvent(closing, type, ctx, { before = null, after = null, reason = "" } = {}, session) {
  await CashClosingEvent.create([{
    closing: closing._id,
    businessDate: closing.businessDate,
    type,
    revision: closing.revision || 1,
    at: new Date(),
    before,
    after,
    reason,
    ...actorFields(ctx),
  }], { session });
}

function objectId(value) {
  if (!mongoose.isObjectIdOrHexString(value)) throw new ClosingError(400, "INVALID_ID", "Identifiant de clôture invalide");
  return new mongoose.Types.ObjectId(String(value));
}

async function load(id, session = null) {
  const closing = await CashClosing.findOne({ _id: objectId(id), status: { $ne: "draft" } }).session(session).lean();
  if (!closing) throw new ClosingError(404, "NOT_FOUND", "Clôture de caisse introuvable");
  return withClosingResult(closing);
}

/** Writes only if the closing is still exactly the one that was read. */
async function change(closing, set, session) {
  const updated = await CashClosing.findOneAndUpdate(
    {
      _id: closing._id,
      status: closing.status,
      revision: closing.revision,
      carryForwardStatus: closing.carryForwardStatus,
      reviewRequired: closing.reviewRequired,
    },
    { $set: set },
    { returnDocument: "after", runValidators: true, session }
  ).lean();
  if (!updated) throw new ClosingError(409, "CHANGED_ELSEWHERE", "La clôture vient d'être modifiée; actualisez puis réessayez");
  return withClosingResult(updated);
}

const correctionKey = (id) => `cashClosing:${id}`;
const hasPendingCorrection = (id, session = null) =>
  ChangeRequest.exists({ openKey: { $eq: correctionKey(id), $type: "string" } }).session(session);

async function refusePendingCorrection(id, session) {
  if (await hasPendingCorrection(id, session)) {
    throw new ClosingError(409, "CORRECTION_PENDING", "Une demande de correction est en attente; traitez-la d'abord");
  }
}

function announceSubmission(closing, ctx, session) {
  return enqueueNotification("cash.closing_submitted", {
    resourceId: closing._id,
    occurrence: `r${closing.revision}`,
    params: {
      businessDate: closing.businessDate,
      outcome: closing.outcome,
      amountUSD: Math.abs(closing.discrepancyUSD),
      actor: ctx.user.username,
    },
    actor: ctx.user._id,
  }, { session });
}

// ----------------------------------------------------------- declaration

const draftKey = (date, user) => `draft:${date}:${user._id}`;

const alreadyDeclared = () => new ClosingError(409, "ALREADY_DECLARED", "La caisse de ce jour a déjà été clôturée");

async function saveDraft(ctx, body) {
  const declaration = parseDeclaration(body);
  const businessDate = currentBusinessDate();
  if (await CashClosing.exists({ closingKey: businessDate })) throw alreadyDeclared();
  return runTransaction(async (session) => {
    const key = draftKey(businessDate, ctx.user);
    const existing = await CashClosing.findOne({ closingKey: key }).session(session).lean();
    if (existing) {
      return CashClosing.findOneAndUpdate({ _id: existing._id, status: "draft" }, { $set: declaration }, { returnDocument: "after", session }).lean();
    }
    const [created] = await CashClosing.create([{
      ...declaration, businessDate, closingKey: key, status: "draft", declaredBy: ctx.user._id, declaredByName: ctx.user.username,
    }], { session });
    await addEvent(created, "draft_created", ctx, {}, session);
    return created.toObject();
  });
}

/**
 * Submits today's declaration. The unique closingKey makes a second closing
 * of the same day impossible, whoever sends it and however often; repeating
 * the same request (same key) returns the closing already recorded.
 */
async function submitClosing(ctx, body, submissionKey = null) {
  const declaration = parseDeclaration(body);
  const businessDate = currentBusinessDate();

  const existingFor = async () => {
    const existing = await CashClosing.findOne({ closingKey: businessDate }).select("+submissionKey").lean();
    if (!existing) return null;
    const sameRequest = submissionKey && existing.submissionKey === submissionKey && String(existing.declaredBy) === String(ctx.user._id);
    if (!sameRequest) throw alreadyDeclared();
    return { closing: existing, replayed: true };
  };
  const previous = await existingFor();
  if (previous) return previous;

  try {
    const closing = await runTransaction(async (session) => {
      const rate = await currentRate(session);
      const figures = await dayFigures(businessDate, session);
      const expected = expectedFields(figures, rate.rate);
      const values = {
        ...declaration,
        ...expected,
        ...compare(declaration, expected, rate.rate),
        exchangeRateSnapshot: rate,
        closingKey: businessDate,
        submissionKey,
        status: "submitted",
        submittedAt: new Date(),
        declaredBy: ctx.user._id,
        declaredByName: ctx.user.username,
        revision: 1,
      };
      const draft = await CashClosing.findOneAndUpdate(
        { closingKey: draftKey(businessDate, ctx.user), status: "draft" },
        { $set: values },
        { returnDocument: "after", runValidators: true, session }
      ).lean();
      const saved = draft || (await CashClosing.create([{ ...values, businessDate }], { session }))[0].toObject();
      await addEvent(saved, "submitted", ctx, { after: snapshotOf(saved) }, session);
      await announceSubmission(saved, ctx, session);
      return saved;
    });
    return { closing, replayed: false };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const winner = await existingFor();
    if (winner) return winner;
    throw error;
  }
}

/**
 * New count after a rejection, by the person who declared it or by an
 * administrator, who then becomes its author. The rejected values and their
 * author stay in the history.
 */
async function resubmitClosing(ctx, id, body) {
  const declaration = parseDeclaration(body);
  return runTransaction(async (session) => {
    const closing = await load(id, session);
    if (ctx.user.role !== "admin" && String(closing.declaredBy) !== String(ctx.user._id)) {
      throw new ClosingError(403, "NOT_YOUR_CLOSING", "Seul le superviseur qui a déclaré la caisse, ou un administrateur, peut la déclarer à nouveau");
    }
    if (closing.status !== "rejected") throw new ClosingError(409, "NOT_REJECTED", "Seule une clôture rejetée peut être déclarée à nouveau");
    const rate = closing.exchangeRateSnapshot.rate; // the day keeps its rate
    const expected = expectedFields(await dayFigures(closing.businessDate, session), rate);
    const updated = await change(closing, {
      ...declaration,
      ...expected,
      ...compare(declaration, expected, rate),
      status: "submitted",
      submittedAt: new Date(),
      declaredBy: ctx.user._id,
      declaredByName: ctx.user.username,
      revision: closing.revision + 1,
      reviewRequired: false,
      reviewDetectedAt: null,
    }, session);
    await addEvent(updated, "resubmitted", ctx, { before: snapshotOf(closing), after: snapshotOf(updated) }, session);
    await announceSubmission(updated, ctx, session);
    return updated;
  });
}

/**
 * Correction of the declared amounts. A supervisor's request reaches this
 * point only once an administrator approved it (utils/changeRequests.js).
 * The expected figures frozen at submission are kept: only the count changes.
 */
async function correctClosing(ctx, id, body) {
  const declaration = parseDeclaration(body);
  const reason = parseReason(body.reason);
  return runTransaction(async (session) => {
    const closing = await load(id, session);
    if (closing.carryForwardStatus === "carried_forward") {
      throw new ClosingError(409, "ALREADY_CARRIED", "La caisse a déjà été reportée : utilisez l'ajustement de la caisse d'ouverture");
    }
    if (closing.carryForwardStatus === "withdrawn") {
      throw new ClosingError(409, "ALREADY_WITHDRAWN", "Cette caisse est déjà marquée comme retirée");
    }
    const allowed = ctx.user.role === "admin" ? ["submitted", "validated"] : ["submitted"];
    if (!allowed.includes(closing.status)) {
      throw new ClosingError(409, "NOT_CORRECTABLE", "Cette clôture ne peut plus être corrigée dans son état actuel");
    }
    const updated = await change(closing, {
      ...declaration,
      ...compare(declaration, closing, closing.exchangeRateSnapshot.rate),
      // A corrected count has to be reviewed again.
      status: "submitted",
      carryForwardStatus: "none",
      validatedBy: null,
      validatedByName: "",
      validatedAt: null,
      revision: closing.revision + 1,
    }, session);
    await addEvent(updated, "corrected", ctx, { before: snapshotOf(closing), after: snapshotOf(updated), reason }, session);
    return updated;
  });
}

// ---------------------------------------------------------------- review

/**
 * Compares the frozen figures of a closing with the day as it stands now.
 * A difference marks the closing "to review" (once) and never touches the
 * frozen values; if the day returns to the same figures the mark is removed.
 */
async function recheckClosing(id) {
  let closing = await load(id);
  const figures = await dayFigures(closing.businessDate);
  const drifted = !sameNetCash(closing, figures);
  try {
    // A payment confirmed or a payment method corrected: the net cash of the
    // reports did not move, so there is nothing to review. The explanation follows.
    if (!drifted && !sameDrawer(closing, figures)) {
      const { rate } = closing.exchangeRateSnapshot;
      const expected = expectedFields(figures, rate);
      closing = await change(closing, { ...expected, ...compare(closing, expected, rate) });
    }
    if (drifted === closing.reviewRequired) return { closing, figures };
    const updated = await runTransaction(async (session) => {
      const next = await change(closing, { reviewRequired: drifted, reviewDetectedAt: drifted ? new Date() : null }, session);
      await addEvent(next, drifted ? "review_required" : "review_cleared", null, {
        before: { theoreticalNetCashUSD: closing.theoreticalNetCashUSD, expectedNativeUSD: closing.expectedNativeUSD, expectedNativeFC: closing.expectedNativeFC },
        after: { theoreticalNetCashUSD: figures.netCash.netUSD, expectedNativeUSD: figures.physical.expectedUSD, expectedNativeFC: figures.physical.expectedFC },
      }, session);
      // One alert per revision of the closing, not one per later sale.
      if (drifted) {
        await enqueueNotification("cash.closing_review_required", {
          resourceId: closing._id, occurrence: `r${closing.revision}`, params: { businessDate: closing.businessDate },
        }, { session });
      }
      return next;
    });
    return { closing: updated, figures };
  } catch (error) {
    // Someone else changed it at the same moment: their reading is as recent.
    if (error instanceof ClosingError) return { closing: await load(id), figures };
    throw error;
  }
}

/** Rechecks the closings of the given business days, when there are any. */
async function recheckDates(dates) {
  const closings = await CashClosing.find({ closingKey: { $in: [...new Set(dates)] } }).select("_id").lean();
  for (const { _id } of closings) await recheckClosing(_id);
}

/** Rechecks the latest closings (change whose day is not known). */
async function recheckRecent(limit = 31) {
  const closings = await CashClosing.find({ status: { $ne: "draft" } }).sort({ businessDate: -1 }).limit(limit).select("_id").lean();
  for (const { _id } of closings) await recheckClosing(_id);
}

const reviewFirst = () => new ClosingError(409, "REVIEW_REQUIRED",
  "Les ventes, entrées ou dépenses de ce jour ont changé depuis la clôture : révisez d'abord le rapprochement");

/**
 * Validation by an administrator. With `cash: "carry"` the counted money becomes,
 * in the same transaction, the starting cash of the next day or of
 * `destinationDate`; with "taken" it leaves the shop. Never before: cash that no
 * administrator validated opens no day and is counted nowhere.
 */
async function validateClosing(ctx, id, body = {}) {
  const cash = body?.cash;
  if (cash !== undefined && cash !== "carry" && cash !== "taken") {
    throw new ClosingError(400, "INVALID_CHOICE", "Choix invalide pour l'argent de la caisse");
  }
  await recheckClosing(id);
  return runTransaction(async (session) => {
    const closing = await load(id, session);
    if (closing.status !== "submitted") throw new ClosingError(409, "NOT_SUBMITTED", "Seule une clôture soumise peut être validée");
    if (closing.reviewRequired) throw reviewFirst();
    await refusePendingCorrection(closing._id, session);
    const updated = await change(closing, {
      status: "validated",
      validatedBy: ctx.user._id,
      validatedByName: ctx.user.username,
      validatedAt: new Date(),
      carryForwardStatus: "eligible",
    }, session);
    await addEvent(updated, "validated", ctx, { after: snapshotOf(updated) }, session);
    if (cash === "carry") return postOpening(ctx, updated, body, session);
    if (cash === "taken") return markTaken(ctx, updated, body, session);
    return updated;
  });
}

async function rejectClosing(ctx, id, body) {
  const reason = parseReason(body?.reason);
  return runTransaction(async (session) => {
    const closing = await load(id, session);
    if (closing.status !== "submitted") throw new ClosingError(409, "NOT_SUBMITTED", "Seule une clôture soumise peut être rejetée");
    await refusePendingCorrection(closing._id, session);
    const updated = await change(closing, {
      status: "rejected",
      rejectedBy: ctx.user._id,
      rejectedByName: ctx.user.username,
      rejectedAt: new Date(),
      rejectionReason: reason,
    }, session);
    await addEvent(updated, "rejected", ctx, { reason }, session);
    return updated;
  });
}

/** Administrator's audited revision of the expected figures. */
async function reconcileClosing(ctx, id, body) {
  const reason = parseReason(body?.reason);
  return runTransaction(async (session) => {
    const closing = await load(id, session);
    const rate = closing.exchangeRateSnapshot.rate;
    const figures = await dayFigures(closing.businessDate, session);
    if (sameNetCash(closing, figures)) {
      throw new ClosingError(409, "NOTHING_TO_RECONCILE", "Les montants théoriques n'ont pas changé depuis la clôture");
    }
    const expected = expectedFields(figures, rate);
    const updated = await change(closing, {
      ...expected,
      ...compare(closing, expected, rate),
      revision: closing.revision + 1,
      reviewRequired: false,
      reviewDetectedAt: null,
    }, session);
    await addEvent(updated, "reconciled", ctx, { before: snapshotOf(closing), after: snapshotOf(updated), reason }, session);
    return updated;
  });
}

// --------------------------------------------------------- carry-forward

/** Next day by default, or the day chosen on the calendar. */
function parseDestination(closing, value) {
  if (value === undefined || value === null || value === "") return nextBusinessDate(closing.businessDate);
  let destination = null;
  try {
    businessDateStart(value);
    destination = String(value);
  } catch { /* refused below */ }
  const today = currentBusinessDate();
  const latest = addBusinessDays(today > closing.businessDate ? today : closing.businessDate, MAX_DAYS_AHEAD);
  if (!destination || destination <= closing.businessDate || destination > latest) {
    throw new ClosingError(400, "INVALID_DESTINATION", "Choisissez un jour après la clôture, dans les 31 jours à venir");
  }
  return destination;
}

function openingEntries({ closing, declared, destination, sequence, ctx, now }) {
  const rate = closing.exchangeRateSnapshot.rate;
  const base = {
    classification: CARRY_FORWARD,
    source: "Report de caisse",
    category: "Report de caisse",
    paymentMethod: "cash",
    description: `Report de caisse du ${closing.businessDate}`,
    exchangeRate: rate,
    createdBy: ctx.user._id,
    createdAt: businessDateStart(destination),
    carryForward: {
      closing: closing._id,
      sourceBusinessDate: closing.businessDate,
      destinationBusinessDate: destination,
      sequence,
      postedAt: now,
      physicalCashUSD: declared.physicalCashUSD,
      physicalCashFC: declared.physicalCashFC,
    },
  };
  // One closing, one posting per currency and sequence: unique by nature.
  const id = (currency) => `REPORT-${closing.businessDate}-${destination}-${currency}${sequence > 1 ? `-${sequence}` : ""}`;
  const { physicalCashUSD: usd, physicalCashFC: fc } = declared;
  return [
    ...(usd > 0 ? [{
      ...base, entryId: id("USD"), amount: usd, amountUSD: usd, amountFC: Math.round(usd * rate), enteredAmount: usd, enteredCurrency: "USD",
    }] : []),
    ...(fc > 0 ? [{
      ...base, entryId: id("FC"), amount: fc / rate, amountUSD: fc / rate, amountFC: fc, enteredAmount: fc, enteredCurrency: "FC",
    }] : []),
  ];
}

/**
 * The chosen day may already be closed, or already open with other cash.
 * Both are possible, but only knowingly: confirmed, with a reason.
 */
async function confirmDestination(closing, destination, body, session) {
  const [closed, opened] = [
    await CashClosing.exists({ closingKey: destination }).session(session),
    await Entry.exists({
      classification: CARRY_FORWARD, status: "active",
      "carryForward.destinationBusinessDate": destination, "carryForward.closing": { $ne: closing._id },
    }).session(session),
  ];
  if (!closed && !opened) return "";
  if (body.confirmDestination !== true) {
    throw closed
      ? new ClosingError(409, "DESTINATION_CLOSED", "Ce jour est déjà clôturé : confirmez et indiquez le motif")
      : new ClosingError(409, "OPENING_EXISTS", "Ce jour a déjà une caisse d'ouverture : confirmez pour y ajouter ce montant et indiquez le motif");
  }
  return parseReason(body.reason);
}

/** A day already closed no longer matches its opening. */
async function markDestinationForReview(destination, session) {
  const next = await CashClosing.findOne({ closingKey: destination }).session(session).lean();
  if (!next || next.reviewRequired) return next;
  const marked = await change(next, { reviewRequired: true, reviewDetectedAt: new Date() }, session);
  await addEvent(marked, "review_required", null, { reason: "Caisse d'ouverture reportée après la clôture" }, session);
  return next;
}

/** Conditions shared by the two ways of settling a validated closing. */
async function loadForSettlement(id, session) {
  const closing = await load(id, session);
  if (closing.status !== "validated") throw new ClosingError(409, "NOT_VALIDATED", "La clôture doit être validée d'abord");
  if (closing.reviewRequired) throw reviewFirst();
  await refusePendingCorrection(closing._id, session);
  return closing;
}

/** Runs a settlement once: a repeated or simultaneous request gets the recorded result. */
async function settleOnce(id, done, work) {
  await recheckClosing(id);
  try {
    return await runTransaction(async (session) => {
      const current = await load(id, session);
      if (current.carryForwardStatus === done) return { closing: current, replayed: true };
      return { closing: await work(session), replayed: false };
    });
  } catch (error) {
    if (error?.code === 11000 || error?.code === "CHANGED_ELSEWHERE") {
      const closing = await load(id);
      if (closing.carryForwardStatus === done) return { closing, replayed: true };
    }
    throw error;
  }
}

/** Writes the starting cash of the chosen day. The closing is already validated. */
async function postOpening(ctx, closing, body, session) {
  const destination = parseDestination(closing, body.destinationDate);
  const reason = await confirmDestination(closing, destination, body, session);
  const now = new Date();
  const entries = openingEntries({ closing, declared: closing, destination, sequence: 1, ctx, now });
  const created = entries.length ? await Entry.create(entries, { session, ordered: true }) : [];
  const updated = await change(closing, {
    carryForwardStatus: "carried_forward",
    carryForwardEntryIds: created.map((entry) => entry._id),
    carryForwardBusinessDate: destination,
    carriedForwardUSD: closing.physicalCashUSD,
    carriedForwardFC: closing.physicalCashFC,
    carriedForwardBy: ctx.user._id,
    carriedForwardByName: ctx.user.username,
    carriedForwardAt: now,
  }, session);
  await markDestinationForReview(destination, session);
  await addEvent(updated, "carried_forward", ctx, {
    reason,
    after: {
      destinationBusinessDate: destination,
      physicalCashUSD: closing.physicalCashUSD,
      physicalCashFC: closing.physicalCashFC,
      entryIds: created.map((entry) => entry.entryId),
    },
  }, session);
  await enqueueNotification("cash.carried_forward", {
    resourceId: closing._id,
    occurrence: "carry",
    params: { businessDate: closing.businessDate, destinationDate: destination, actor: ctx.user.username },
    actor: ctx.user._id,
  }, { session });
  return updated;
}

/**
 * Posts the validated physical cash as the opening cash of the next day, or
 * of the day chosen. Cash first marked as taken can be put back this way.
 */
function carryForward(ctx, id, body = {}) {
  return settleOnce(id, "carried_forward", async (session) => postOpening(ctx, await loadForSettlement(id, session), body, session));
}

async function markTaken(ctx, closing, body, session) {
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 500) : "";
  const updated = await change(closing, {
    carryForwardStatus: "withdrawn",
    withdrawnBy: ctx.user._id,
    withdrawnByName: ctx.user.username,
    withdrawnAt: new Date(),
    withdrawalNote: note,
  }, session);
  await addEvent(updated, "withdrawn", ctx, {
    reason: note,
    after: { physicalCashUSD: closing.physicalCashUSD, physicalCashFC: closing.physicalCashFC },
  }, session);
  await enqueueNotification("cash.withdrawn", {
    resourceId: closing._id,
    occurrence: "withdraw",
    params: { businessDate: closing.businessDate, actor: ctx.user.username },
    actor: ctx.user._id,
  }, { session });
  return updated;
}

/**
 * Marks the validated cash as taken out of the shop: no day opens with it.
 * It is neither an expense nor a loss, so no financial total changes.
 */
function withdrawCash(ctx, id, body = {}) {
  return settleOnce(id, "withdrawn", async (session) => {
    const closing = await loadForSettlement(id, session);
    if (closing.carryForwardStatus === "carried_forward") {
      throw new ClosingError(409, "ALREADY_CARRIED", "La caisse a déjà été reportée : utilisez l'ajustement de la caisse d'ouverture");
    }
    return markTaken(ctx, closing, body, session);
  });
}

/**
 * Corrects an opening cash already posted: the original entries are kept,
 * marked "reversed", and new ones carry the corrected amounts. The closing's
 * own declaration and discrepancy never change.
 */
async function adjustOpening(ctx, id, body) {
  const amounts = parseCounted(body);
  const reason = parseReason(body?.reason);
  return runTransaction(async (session) => {
    const closing = await load(id, session);
    if (closing.carryForwardStatus !== "carried_forward") {
      throw new ClosingError(409, "NOT_CARRIED", "La caisse n'a pas encore été reportée");
    }
    const previousDay = closing.carryForwardBusinessDate;
    const destination = parseDestination(closing, body?.destinationDate || previousDay);
    if (closing.carriedForwardUSD === amounts.physicalCashUSD && closing.carriedForwardFC === amounts.physicalCashFC && destination === previousDay) {
      throw new ClosingError(400, "NO_CHANGE", "Les montants sont identiques à la caisse d'ouverture actuelle");
    }
    const now = new Date();
    const filter = { classification: CARRY_FORWARD, "carryForward.closing": closing._id };
    const last = await Entry.findOne(filter).sort({ "carryForward.sequence": -1 }).select("carryForward.sequence").session(session).lean();
    // A zero opening has no entry; the history says how many postings there were.
    const adjustments = await CashClosingEvent.countDocuments({ closing: closing._id, type: "opening_adjusted" }).session(session);
    const sequence = Math.max(last?.carryForward?.sequence || 1, adjustments + 1) + 1;
    await Entry.updateMany(
      { ...filter, status: "active" },
      { $set: { status: "reversed", "carryForward.reversedAt": now, "carryForward.reversedBy": ctx.user._id, "carryForward.reversalReason": reason } },
      { session }
    );
    const entries = openingEntries({ closing, declared: amounts, destination, sequence, ctx, now });
    const created = entries.length ? await Entry.create(entries, { session, ordered: true }) : [];
    const updated = await change(closing, {
      carryForwardEntryIds: created.map((entry) => entry._id),
      carryForwardBusinessDate: destination,
      carriedForwardUSD: amounts.physicalCashUSD,
      carriedForwardFC: amounts.physicalCashFC,
      // Two adjustments sent together: the second one fails on the revision.
      revision: closing.revision + 1,
    }, session);
    for (const day of new Set([previousDay, destination])) await markDestinationForReview(day, session);
    await addEvent(updated, "opening_adjusted", ctx, {
      reason,
      before: { destinationBusinessDate: previousDay, physicalCashUSD: closing.carriedForwardUSD, physicalCashFC: closing.carriedForwardFC, entryIds: closing.carryForwardEntryIds.map(String) },
      after: { destinationBusinessDate: destination, ...amounts, entryIds: created.map((entry) => entry.entryId) },
    }, session);
    return updated;
  });
}

// ----------------------------------------------------------------- views

/**
 * What the cashier supervisor may see: their own count and its status. The
 * expected cash, the net cash and the difference are never sent, before or
 * after the submission, so the count stays an honest count.
 */
function supervisorView(closing, { correctionPending = false, withNote = true } = {}) {
  if (!closing) return null;
  return {
    id: String(closing._id),
    businessDate: closing.businessDate,
    status: closing.status,
    declaredByName: closing.declaredByName,
    physicalCashUSD: closing.physicalCashUSD,
    physicalCashFC: closing.physicalCashFC,
    normalizedPhysicalCashUSD: closing.normalizedPhysicalCashUSD ?? null,
    normalizedPhysicalCashFC: closing.normalizedPhysicalCashFC ?? null,
    exchangeRate: closing.exchangeRateSnapshot?.rate ?? null,
    observations: withNote ? closing.observations || "" : "",
    submittedAt: closing.submittedAt || null,
    validatedAt: closing.validatedAt || null,
    rejectionReason: closing.status === "rejected" ? closing.rejectionReason : "",
    correctionPending: Boolean(correctionPending),
  };
}

module.exports = {
  ClosingError,
  adjustOpening,
  carryForward,
  compare,
  correctClosing,
  correctionKey,
  hasPendingCorrection,
  load,
  reported,
  reportedNow,
  outcomeOf,
  parseDeclaration,
  parseReason,
  recheckClosing,
  recheckDates,
  recheckRecent,
  reconcileClosing,
  rejectClosing,
  resubmitClosing,
  saveDraft,
  submitClosing,
  supervisorView,
  validateClosing,
  withdrawCash,
};
