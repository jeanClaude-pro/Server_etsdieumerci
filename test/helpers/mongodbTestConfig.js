const path = require("node:path");

const TEST_MONGODB_VERSION = process.env.MONGOMS_VERSION || "8.0.15";
const TEST_MONGODB_DOWNLOAD_DIR = process.env.MONGOMS_DOWNLOAD_DIR ||
  path.resolve(__dirname, "../../.cache/mongodb-binaries");

function replicaSetOptions() {
  // Every integration process is explicitly a test process. No MONGO_URI is
  // accepted or read here; the URI always comes from the ephemeral server.
  process.env.NODE_ENV = "test";
  // Ignore inherited VAPID credentials. Notification tests inject their own
  // configuration and record deliveries in memory.
  process.env.WEB_PUSH_ENABLED = "false";
  return {
    binary: { version: TEST_MONGODB_VERSION, downloadDir: TEST_MONGODB_DOWNLOAD_DIR },
    replSet: { count: 1, storageEngine: "wiredTiger" },
  };
}

module.exports = { TEST_MONGODB_DOWNLOAD_DIR, TEST_MONGODB_VERSION, replicaSetOptions };
