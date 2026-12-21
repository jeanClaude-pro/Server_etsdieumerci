// Multi-instance relay: when another server instance changes an
// administrator's notifications, the instance holding that administrator's
// live stream hears it through a MongoDB change stream on the small
// notification_states collection and forwards the new revision.
//
// Optional by design: without a replica set (or if the stream breaks) the
// clients still converge through reconnection and low-frequency polling.

const NotificationState = require("../../models/NotificationState");
const hub = require("./hub");
const { unreadCount } = require("./service");

const RETRY_MS = 30 * 1000;

function startRelay() {
  let stream = null;
  let stopped = false;
  let retry = null;

  const open = () => {
    if (stopped) return;
    try {
      stream = NotificationState.watch(
        [{ $match: { operationType: { $in: ["insert", "update", "replace"] } } }],
        { fullDocument: "updateLookup" }
      );
    } catch {
      return;
    }
    stream.on("change", async (change) => {
      const doc = change.fullDocument;
      if (!doc || doc.origin === hub.INSTANCE_ID) return;
      const userId = String(doc.user);
      if (!hub.hasStreams(userId)) return;
      try {
        const unread = await unreadCount(doc.user);
        hub.publish(userId, "sync", { rev: doc.rev || 0, unread });
      } catch {
        /* the client reconciles on its own */
      }
    });
    stream.on("error", (error) => {
      try { stream?.close(); } catch { /* ignore */ }
      stream = null;
      // Standalone server: change streams are unavailable, stop trying.
      if (/replica set|\$changeStream|only supported/i.test(error?.message || "")) return;
      if (!stopped) {
        retry = setTimeout(open, RETRY_MS);
        retry.unref?.();
      }
    });
  };

  open();
  return {
    async stop() {
      stopped = true;
      if (retry) clearTimeout(retry);
      try { await stream?.close(); } catch { /* ignore */ }
    },
  };
}

module.exports = { startRelay };
