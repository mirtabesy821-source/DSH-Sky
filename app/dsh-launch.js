const { win32: path } = require("node:path");
// Electron's patched fs treats app.asar as a directory.
const fs = process.versions.electron
  ? require("original-fs")
  : require("node:fs");

const exe = "DeepSeek Harness.exe";
const allowed = new Set([
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "DSH_HOME",
  "PROGRAMFILES",
  "PROGRAMW6432",
  "PROGRAMDATA",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "TEMP",
  "TMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

function localPath(file) {
  return (
    typeof file === "string" &&
    /^[a-z]:[\\/]/i.test(file) &&
    !/[<>:"|?*\x00-\x1f]/.test(file.slice(2)) &&
    !file.split(/[\\/]/).includes("..")
  );
}

function installedFile(file) {
  try {
    return (
      fs.statSync(file, { throwIfNoEntry: false })?.isFile() &&
      fs.realpathSync.native(file).toLowerCase() === file.toLowerCase()
    );
  } catch {
    throw Error("Could not check the DeepSeek Harness installation.");
  }
}

function locations(env) {
  const file = env.DSH_SKY_EXE ?? env.OPENSKY_DSH_EXE;
  if (file !== undefined) {
    if (
      !localPath(file) ||
      path.basename(file).toLowerCase() !== exe.toLowerCase()
    )
      throw Error(
        "Set DSH_SKY_EXE to the full path of DeepSeek Harness.exe.",
      );
    return [path.normalize(file)];
  }
  const roots = [env.ProgramFiles, env.ProgramW6432];
  if (localPath(env.LOCALAPPDATA))
    roots.push(path.join(env.LOCALAPPDATA, "Programs"));
  return roots
    .filter(localPath)
    .map((dir) => path.join(dir, "DeepSeek Harness", exe));
}

function resolveHarness({
  env = process.env,
  platform = process.platform,
  exists = installedFile,
} = {}) {
  if (platform !== "win32")
    throw Error("This connection requires DeepSeek Harness for Windows.");
  const command = locations(env).find((file) => {
    const resources = path.join(path.dirname(file), "resources");
    return (
      exists(file) &&
      exists(path.join(resources, "app.asar")) &&
      exists(path.join(resources, "runtime/cli/bin/dsh.cmd"))
    );
  });
  if (!command)
    throw Error("Install DeepSeek Harness or check DSH_SKY_EXE.");
  // Mirror the desktop dsh.cmd launcher without interpreting a shell script.
  const cli = path.join(
    path.dirname(command),
    "resources",
    "app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js",
  );
  const child = {
    ELECTRON_RUN_AS_NODE: "1",
    DSH_PERMISSION_MODE: "read-only",
    DSH_TELEMETRY_DISABLED: "1",
  };
  for (const key of Object.keys(env))
    if (allowed.has(key.toUpperCase())) child[key] = env[key];
  return {
    command,
    args: ["--expose-internals", cli],
    env: child,
  };
}

// Only the desktop app can read the other Electron app's asar as a directory.
// Changes to bundled plugins need a fresh review of dsh-profile.yml.
function checkDesktopVersion(command, read = require("node:fs").readFileSync) {
  let version;
  try {
    const file = path.join(
      path.dirname(command),
      "resources/app.asar/package.json",
    );
    version = JSON.parse(read(file, "utf8")).version;
  } catch {
    throw Error("Could not check the DeepSeek Harness installation.");
  }
  if (version !== "0.3.0-rc.4")
    throw Error(
      "This version of DeepSeek Harness is not supported. Use 0.3.0-rc.4.",
    );
}

module.exports = { resolveHarness, checkDesktopVersion };
