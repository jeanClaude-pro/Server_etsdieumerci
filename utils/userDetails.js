// Personal details of an account (date of birth, address, person to call…).
// Typed by an administrator, sent to administrators only, and never written in
// the audit journal: it records which details changed, not their content.
const { normalizePhone } = require("./phone");
const { currentBusinessDate } = require("./queryHelpers");

const TEXT_LIMITS = Object.freeze({ fullName: 120, address: 200, emergencyName: 120, notes: 500 });
const DETAIL_FIELDS = Object.freeze(["fullName", "birthDate", "address", "emergencyName", "emergencyPhone", "hiredOn", "notes"]);
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A day of the calendar, kept as text: a birthday has no time zone. */
function isDay(value) {
  const match = DAY.exec(value);
  if (!match || Number(match[1]) < 1900) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Checks what the administrator typed. Every field is optional; an empty one
 * is removed. Returns { details } (null when nothing remains) or { error }.
 */
function parseUserDetails(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Informations personnelles invalides" };
  if (Object.keys(value).some((key) => !DETAIL_FIELDS.includes(key))) return { error: "Informations personnelles invalides" };
  const details = {};
  for (const key of DETAIL_FIELDS) {
    const raw = value[key];
    if (raw === undefined || raw === null || raw === "") continue;
    if (typeof raw !== "string") return { error: "Informations personnelles invalides" };
    const text = raw.trim();
    if (!text) continue;
    if (TEXT_LIMITS[key] && text.length > TEXT_LIMITS[key]) return { error: "Un des textes est trop long" };
    details[key] = text;
  }
  if (details.birthDate && (!isDay(details.birthDate) || details.birthDate >= currentBusinessDate())) {
    return { error: "Date de naissance invalide" };
  }
  if (details.hiredOn && (!isDay(details.hiredOn) || (details.birthDate && details.hiredOn <= details.birthDate))) {
    return { error: "Date d'engagement invalide" };
  }
  if (details.emergencyPhone) {
    details.emergencyPhone = normalizePhone(details.emergencyPhone);
    if (!details.emergencyPhone) return { error: "Numéro de la personne à prévenir invalide" };
  }
  return { details: Object.keys(details).length ? details : null };
}

/** Names of the details that differ, for the journal. */
function changedDetails(before, after) {
  return DETAIL_FIELDS.filter((key) => (before?.[key] || "") !== (after?.[key] || ""));
}

module.exports = { DETAIL_FIELDS, changedDetails, parseUserDetails };
