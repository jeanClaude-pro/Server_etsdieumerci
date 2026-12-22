/**
 * Download and validate the pinned integration-test mongod before Node starts
 * test files. This is the only process allowed to populate a cold cache.
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const { MongoBinary } = require("mongodb-memory-server-core");
const {
  TEST_MONGODB_DOWNLOAD_DIR,
  TEST_MONGODB_VERSION,
} = require("../test/helpers/mongodbTestConfig");

function versionOf(binary) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["--version"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(output) : reject(new Error(`mongod --version exited ${code}`)));
  });
}

async function main() {
  await fs.mkdir(TEST_MONGODB_DOWNLOAD_DIR, { recursive: true });
  const binary = await MongoBinary.getPath({
    version: TEST_MONGODB_VERSION,
    downloadDir: TEST_MONGODB_DOWNLOAD_DIR,
    checkMD5: true,
  });
  const output = await versionOf(binary);
  if (!output.includes(`db version v${TEST_MONGODB_VERSION}`)) {
    throw new Error(`Cached MongoDB binary is not version ${TEST_MONGODB_VERSION}`);
  }
  console.log(`MongoDB ${TEST_MONGODB_VERSION} ready: ${binary}`);
}

main().catch((error) => {
  console.error(`MongoDB test binary preparation failed: ${error.message}`);
  process.exitCode = 1;
});
