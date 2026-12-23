// A record sent again after a lost answer must not be recorded twice. The
// client sends the same key until it gets an answer; a unique index refuses
// the second write, and the route returns the record already saved.
const REQUEST_KEY = /^[A-Za-z0-9_-]{16,128}$/;

/** The key of the request, or null when the client sent none. */
function requestKeyOf(req) {
  const key = String(req.get("X-Idempotency-Key") || "").trim();
  if (!key) return null;
  if (!REQUEST_KEY.test(key)) throw Object.assign(new Error("Invalid idempotency key"), { status: 400 });
  return key;
}

/** The saved record as the client receives it: the key stays on the server. */
function withoutRequestKey(document) {
  const record = document.toObject();
  delete record.requestKey;
  return record;
}

module.exports = { requestKeyOf, withoutRequestKey };
