const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("integration MongoDB is pinned, prepared once, cached per platform, and test files are sequential", () => {
  const pkg = JSON.parse(read("package.json"));
  const workflow = read(".github/workflows/ci.yml");
  const prepare = read("scripts/prepareTestMongo.js");
  const config = read("test/helpers/mongodbTestConfig.js");
  assert.match(pkg.scripts["pretest:integration"], /prepareTestMongo/);
  assert.match(pkg.scripts["test:integration"], /--test-concurrency=1/);
  assert.match(workflow, /runner\.os.*runner\.arch.*MONGOMS_VERSION/);
  assert.match(workflow, /MONGOMS_RUNTIME_DOWNLOAD:\s*"false"/);
  assert.match(prepare, /MongoBinary\.getPath/);
  assert.match(prepare, /mongod.*--version|\["--version"\]/s);
  assert.match(config, /8\.0\.15/);
  assert.doesNotMatch(config, /process\.env\.MONGO_URI/);
});

test("automated email mode is explicit in CI", () => {
  const workflow = read(".github/workflows/ci.yml");
  assert.match(workflow, /NODE_ENV:\s*test/);
  assert.match(workflow, /EMAIL_MODE:\s*test/);
});
