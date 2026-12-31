// An operation sent again after a lost answer (connection cut, double tap) is
// done once: the second request receives the answer of the first. The app sends
// the same X-Idempotency-Key until it gets an answer. Sales, entries, expenses,
// closings and transfers keep their own key on the record itself.
const crypto = require("node:crypto");
const CompletedRequest = require("../models/CompletedRequest");
const { requestKeyOf } = require("../utils/requestKey");

const refuse = (res, code, error) => res.status(409).json({ code, error, message: error });

/** Express middleware, after the authentication and the access checks. */
function once(operation) {
  return async function onceOnly(req, res, next) {
    let key;
    try { key = requestKeyOf(req); } catch (error) { return res.status(400).json({ error: error.message }); }
    if (!key) return next();

    const _id = `${req.user._id}:${operation}:${key}`;
    const fingerprint = crypto.createHash("sha256").update(JSON.stringify([req.params, req.body])).digest("hex");
    try {
      await CompletedRequest.create({ _id, fingerprint });
    } catch (error) {
      if (error?.code !== 11000) {
        console.error("Request key lookup failed:", error?.name || "Error");
        return res.status(503).json({ error: "Service temporarily unavailable" });
      }
      const first = await CompletedRequest.findById(_id).lean();
      if (first && first.fingerprint !== fingerprint) return refuse(res, "KEY_REUSED", "Idempotency key already used for a different request");
      // Still running, or never answered: doing it again could do it twice.
      if (!first?.status) return refuse(res, "ALREADY_SENT", "Cette opération a déjà été envoyée. Actualisez pour voir si elle est enregistrée.");
      res.locals.audit = { summary: { replayed: true } };
      return res.status(first.status).set("Idempotency-Replayed", "true").json(JSON.parse(first.body));
    }

    const send = res.json.bind(res);
    res.json = (body) => {
      res.json = send;
      // A refusal changed nothing: the corrected request may use the key again.
      const saved = res.statusCode < 400
        ? CompletedRequest.updateOne({ _id }, { $set: { status: res.statusCode, body: JSON.stringify(body) } })
        : CompletedRequest.deleteOne({ _id });
      Promise.resolve(saved)
        .catch((error) => console.error("Request key update failed:", error?.name || "Error"))
        .finally(() => send(body));
      return res;
    };
    return next();
  };
}

module.exports = once;
