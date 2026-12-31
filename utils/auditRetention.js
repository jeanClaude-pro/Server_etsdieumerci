// The audit journal keeps the business days given by AUDIT_RETENTION_DAYS, today
// included: 2 by default (today and yesterday). 0 keeps everything. Sales, cash
// closings and their own histories are not concerned.
const mongoose = require("mongoose");
const AuditLog = require("../models/AuditLog");
const { addBusinessDays, businessDateStart, currentBusinessDate } = require("./queryHelpers");

const CHECK_EVERY_MS = 60 * 1000;

function auditRetentionDays(value = process.env.AUDIT_RETENTION_DAYS) {
  const text = String(value ?? "").trim();
  if (!text) return 2;
  const [, days] = /^(\d{1,4})(?:\s*(?:days?|jours?))?$/i.exec(text) || []; // "2" or "2 days"
  if (!days) throw new Error("AUDIT_RETENTION_DAYS must be a whole number of days, or 0 to keep everything");
  return Number(days);
}

async function deleteOldAudit(today = currentBusinessDate(), days = auditRetentionDays()) {
  if (!days) return 0;
  const { deletedCount } = await AuditLog.deleteMany({ at: { $lt: businessDateStart(addBusinessDays(today, 1 - days)) } });
  return deletedCount || 0;
}

/**
 * Once in the life of the database: the journal kept before this retention
 * existed is emptied, whatever its dates. The moment is recorded first, so an
 * interrupted deletion is resumed and never reaches a later entry.
 */
async function deleteAuditBeforeRetention(now = new Date()) {
  const marks = mongoose.connection.collection("maintenance");
  const _id = "audit_retention_start";
  await marks.updateOne({ _id }, { $setOnInsert: { at: now, done: false } }, { upsert: true });
  const mark = await marks.findOne({ _id });
  if (mark.done) return 0;
  const { deletedCount } = await AuditLog.deleteMany({ at: { $lt: mark.at } });
  await marks.updateOne({ _id }, { $set: { done: true } });
  return deletedCount || 0;
}

/** At the start of the server, then within a minute after each midnight. */
function startAuditCleanup({ everyMs = CHECK_EVERY_MS } = {}) {
  let done = null;
  let started = false;
  const run = async () => {
    const today = currentBusinessDate();
    if (done === today) return;
    try {
      if (!started) await deleteAuditBeforeRetention();
      started = true;
      await deleteOldAudit(today);
      done = today;
    } catch (error) {
      console.error("Audit clean-up failed:", error?.name || "Error"); // tried again at the next check
    }
  };
  void run();
  const timer = setInterval(() => void run(), everyMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

module.exports = { auditRetentionDays, deleteAuditBeforeRetention, deleteOldAudit, startAuditCleanup };
