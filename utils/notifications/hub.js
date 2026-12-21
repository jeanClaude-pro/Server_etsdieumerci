// Live notification streams (Server-Sent Events over an authenticated fetch).
//
// Holds the open streams of this server process, by administrator. A stream
// carries only events for its own account. Other processes learn about
// changes through the notification_states change stream (see relay below)
// and every client reconciles with the API after reconnecting, so a missed
// event is corrected, never lost.

const crypto = require("node:crypto");

const INSTANCE_ID = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const HEARTBEAT_MS = 25 * 1000;

const streams = new Map(); // userId -> Set<stream>
let total = 0;
let heartbeat = null;

function write(stream, event, data) {
  if (stream.closed) return false;
  try {
    stream.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    close(stream);
    return false;
  }
}

function close(stream, reason = "closed") {
  if (stream.closed) return;
  stream.closed = true;
  const set = streams.get(stream.userId);
  if (set) {
    set.delete(stream);
    if (set.size === 0) streams.delete(stream.userId);
  }
  total = Math.max(0, total - 1);
  try {
    if (reason !== "client") {
      stream.res.write(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`);
    }
    stream.res.end();
  } catch {
    /* already gone */
  }
  if (total === 0 && heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

function ensureHeartbeat() {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    for (const set of streams.values()) {
      for (const stream of set) {
        if (stream.closed) continue;
        try {
          stream.res.write(": ping\n\n");
        } catch {
          close(stream);
        }
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
}

/**
 * Registers an open response as a stream for `userId`. Returns null when the
 * limits are reached (the route answers 429). The oldest stream of the same
 * user is replaced first, so a phone that lost its connection without
 * closing it never locks its owner out.
 */
function openStream(userId, res, { maxPerUser, maxTotal }) {
  const key = String(userId);
  let set = streams.get(key);
  if (set && set.size >= maxPerUser) {
    const oldest = set.values().next().value;
    if (oldest) close(oldest, "replaced");
    set = streams.get(key);
  }
  if (total >= maxTotal) return null;
  const stream = { userId: key, res, closed: false, openedAt: Date.now() };
  if (!set) {
    set = new Set();
    streams.set(key, set);
  }
  set.add(stream);
  total += 1;
  ensureHeartbeat();
  return stream;
}

/** Sends one event to every stream of `userId` in this process. */
function publish(userId, event, data) {
  const set = streams.get(String(userId));
  if (!set) return 0;
  let sent = 0;
  for (const stream of [...set]) if (write(stream, event, data)) sent += 1;
  return sent;
}

/** Ends every stream of `userId` (logout, demotion, deactivation). */
function disconnectUser(userId, reason = "revoked") {
  const set = streams.get(String(userId));
  if (!set) return 0;
  const list = [...set];
  for (const stream of list) close(stream, reason);
  return list.length;
}

function hasStreams(userId) {
  return streams.has(String(userId));
}

function streamCount() {
  return total;
}

/** Closes everything (graceful shutdown). */
function closeAll(reason = "shutdown") {
  for (const set of [...streams.values()]) for (const stream of [...set]) close(stream, reason);
}

module.exports = {
  INSTANCE_ID,
  close,
  closeAll,
  disconnectUser,
  hasStreams,
  openStream,
  publish,
  streamCount,
  write,
};
