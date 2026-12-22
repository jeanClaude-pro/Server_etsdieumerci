// Phone numbers are stored in one international form (+243812345678), so that
// a number identifies one account whatever way it is typed.
const E164 = /^\+[1-9]\d{6,14}$/;

/** Canonical form, or null when it is not a complete international number. */
function normalizePhone(value) {
  if (typeof value !== "string" || value.length > 40) return null;
  let phone = value.replace(/[\s().\-/\u00a0\u202f]/g, "");
  if (phone.startsWith("00")) phone = `+${phone.slice(2)}`;
  // "+243 081…": the national 0 is not dialled after the country code.
  phone = phone.replace(/^\+2430+/, "+243");
  return E164.test(phone) ? phone : null;
}

module.exports = { normalizePhone };
