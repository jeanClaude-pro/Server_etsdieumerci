const SecurityThrottle = require("../models/SecurityThrottle");

/**
 * Counts one attempt BEFORE it is checked, in a single atomic write, so
 * parallel requests cannot slip past the limit. The window is fixed: attempts
 * made while blocked never extend it, so nobody can be locked out for good.
 */
async function consumeAttempt(key, { limit, windowMs, now = new Date() }) {
  const open = { $gt: ["$resetAt", now] };
  const update = [{
    $set: {
      key,
      count: { $cond: [open, { $add: ["$count", 1] }, 1] },
      resetAt: { $cond: [open, "$resetAt", new Date(now.getTime() + windowMs)] },
    },
  }];
  const run = () => SecurityThrottle.findOneAndUpdate({ key }, update, { upsert: true, returnDocument: "after", updatePipeline: true }).lean();
  let state;
  try {
    state = await run();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    state = await run(); // two first attempts at the same instant
  }
  return {
    allowed: state.count <= limit,
    count: state.count,
    retryAfterSeconds: Math.max(1, Math.ceil((state.resetAt.getTime() - now.getTime()) / 1000)),
  };
}

/** Gives back an attempt that turned out not to be a failure. */
async function refundAttempt(key) {
  await SecurityThrottle.updateOne({ key, count: { $gt: 0 } }, { $inc: { count: -1 } });
}

async function clearAttempts(key) {
  await SecurityThrottle.deleteOne({ key });
}

const PASSWORD_WINDOW_MS = 15 * 60 * 1000;
const PASSWORD_FAILURES_PER_ACCOUNT = 5;
// Several people may share the shop's internet address.
const PASSWORD_FAILURES_PER_IP = 20;

/**
 * One allowance of wrong passwords per administrator, shared by every action
 * that asks for theirs: changing their own password, or resetting another's.
 */
async function consumePasswordAttempt(userId, ip) {
  const accountKey = `password:account:${userId}`;
  const ipKey = `password:ip:${ip}`;
  const states = await Promise.all([
    consumeAttempt(accountKey, { limit: PASSWORD_FAILURES_PER_ACCOUNT, windowMs: PASSWORD_WINDOW_MS }),
    consumeAttempt(ipKey, { limit: PASSWORD_FAILURES_PER_IP, windowMs: PASSWORD_WINDOW_MS }),
  ]);
  return {
    allowed: states.every((state) => state.allowed),
    retryAfterSeconds: Math.max(0, ...states.filter((state) => !state.allowed).map((state) => state.retryAfterSeconds)),
    // Not a guess: only wrong passwords use up the allowance.
    succeeded: () => Promise.all([clearAttempts(accountKey), refundAttempt(ipKey)]),
  };
}

module.exports = { clearAttempts, consumeAttempt, consumePasswordAttempt, refundAttempt };
