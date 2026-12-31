// A session ends after five minutes without real use, for every role.
//
// The app reports the use it sees (touch, key, scan) with POST /auth/activity.
// Ordinary requests do not count: open pages refresh themselves without anyone
// in front of them. The app closes at the same moment by itself; the check made
// here also covers a closed browser and a copied token.
const SessionActivity = require("../models/SessionActivity");

const IDLE_LIMIT_MS = 5 * 60 * 1000;

/** Never moves the last use backwards: several tabs report the same session. */
async function recordUse({ jti, exp }, usedAt = new Date()) {
  const write = () => SessionActivity.updateOne(
    { jti },
    { $max: { lastUseAt: usedAt }, $setOnInsert: { expiresAt: new Date(exp * 1000) } },
    { upsert: true }
  );
  try {
    await write();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    await write(); // two tabs created it at the same time
  }
}

/** Without a report yet, a session counts from the moment it was opened. */
async function isSessionIdle({ jti, iat }) {
  const activity = await SessionActivity.findOne({ jti }).select("lastUseAt").lean();
  const lastUse = Math.max(activity ? new Date(activity.lastUseAt).getTime() : 0, (Number(iat) || 0) * 1000);
  return Date.now() - lastUse >= IDLE_LIMIT_MS;
}

module.exports = { IDLE_LIMIT_MS, isSessionIdle, recordUse };
