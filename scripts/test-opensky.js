// Plugin-only checks for a clean checkout. No npm install or desktop app.
const { spawnSync } = require("node:child_process");
const { readdirSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
function runNode(...args) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

runNode("scripts/build-opensky.js", "--check");
// Pass explicit paths so shells do not expand the glob differently. An
// empty list would make node --test run the entire desktop suite.
const tests = readdirSync(join(root, "test"), { withFileTypes: true })
  .filter((file) => file.isFile() && /^opensky-.*\.test\.js$/.test(file.name))
  .map((file) => join("test", file.name))
  .sort();
if (!tests.length) throw Error("No Opensky plugin tests found.");
runNode("--test", ...tests);
