const { test } = require("node:test");
const assert = require("node:assert/strict");
const { resolveHarness, checkDesktopVersion } = require("../app/dsh-launch");

const exe = "DeepSeek Harness.exe";
const root = "E:\\软件 & 工具\\DeepSeek Harness";
const desktop = root + "\\" + exe;
const installed = (dir) => {
  const files = new Set([
    dir + "\\" + exe,
    dir + "\\resources\\app.asar",
    dir + "\\resources\\runtime\\cli\\bin\\dsh.cmd",
  ]);
  return (file) => files.has(file);
};

test("a custom desktop location supplies fixed arguments without a shell", () => {
  const result = resolveHarness({
    platform: "win32",
    env: { DSH_SKY_EXE: desktop },
    exists: installed(root),
  });
  assert.equal(result.command, desktop);
  assert.deepEqual(result.args, [
    "--expose-internals",
    root +
      "\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js",
  ]);
  assert.equal(result.env.ELECTRON_RUN_AS_NODE, "1");
});

test("upgrading the connector keeps old paths and prefers an explicit DSH-Sky path", () => {
  for (const env of [
    { OPENSKY_DSH_EXE: desktop },
    { DSH_SKY_EXE: desktop, OPENSKY_DSH_EXE: "invalid" },
  ]) {
    assert.equal(
      resolveHarness({ platform: "win32", env, exists: installed(root) })
        .command,
      desktop,
    );
  }
});

test("an invalid explicit path never selects another installation", () => {
  for (const value of [
    "",
    exe,
    "C:Apps\\" + exe,
    "\\\\share\\folder\\" + exe,
    "C:\\apps\\..\\" + exe,
    "C:\\apps\\dsh.cmd",
    "C:\\apps\\Other.exe",
    desktop + " --patch another.yml",
  ]) {
    assert.throws(
      () =>
        resolveHarness({
          platform: "win32",
          env: { DSH_SKY_EXE: value },
          exists: () => true,
        }),
      /DSH_SKY_EXE/,
    );
  }
});

test("an incomplete desktop installation fails without exposing its path", () => {
  for (const part of ["app.asar", "dsh.cmd", exe]) {
    assert.throws(
      () =>
        resolveHarness({
          platform: "win32",
          env: { DSH_SKY_EXE: desktop },
          exists: (file) => !file.endsWith(part),
        }),
      (e) => /DeepSeek Harness/.test(e.message) && !e.message.includes(root),
    );
  }
});

test("finds desktop installs on Windows without consulting PATH or npm", () => {
  const env = {
    ProgramFiles: "C:\\Program Files",
    LOCALAPPDATA: "C:\\Users\\Example\\AppData\\Local",
    Path: "C:\\old\\npm",
  };
  for (const dir of [
    "C:\\Program Files\\DeepSeek Harness",
    "C:\\Users\\Example\\AppData\\Local\\Programs\\DeepSeek Harness",
  ]) {
    const exists = installed(dir);
    const result = resolveHarness({ platform: "win32", env, exists });
    assert.equal(result.command, dir + "\\" + exe);
  }
  assert.throws(
    () =>
      resolveHarness({ platform: "win32", env, exists: installed(env.Path) }),
    /DSH_SKY_EXE/,
  );
});

test("only the reviewed desktop profile may run", () => {
  checkDesktopVersion(desktop, () => JSON.stringify({ version: "0.3.0-rc.4" }));
  assert.throws(
    () => checkDesktopVersion(desktop, () => '{"version":"0.4"}'),
    /not supported/,
  );
  assert.throws(
    () => checkDesktopVersion(desktop, () => "malformed"),
    /Could not check/,
  );
});

test("only the desktop runtime's own settings reach the child", () => {
  const keep = {
    UserProfile: "C:\\Users\\Example",
    HOME: "E:\\Home",
    APPDATA: "E:\\Home\\Roaming",
    LOCALAPPDATA: "E:\\Home\\Local",
    DSH_HOME: "E:\\DSH",
    SystemRoot: "C:\\Windows",
    TEMP: "E:\\Temp",
    https_proxy: "http://127.0.0.1:8080",
    NO_PROXY: "localhost",
  };
  const env = Object.freeze({
    ...keep,
    DSH_SKY_EXE: desktop,
    OPENSKY_CUSTOM_BASE_URL: "https://private.example",
    OPENAI_API_KEY: "synthetic",
    DEEPSEEK_API_KEY: "synthetic",
    GH_TOKEN: "synthetic",
    DSH_CUA_CONSENT: "allow",
    DSH_PERMISSION_MODE: "danger-full-access",
    DSH_TELEMETRY_DISABLED: "",
    NODE_OPTIONS: "--inspect",
    NODE_PATH: "C:\\other",
    ELECTRON_RUN_AS_NODE: "0",
    ELECTRON_ENABLE_LOGGING: "1",
  });
  const result = resolveHarness({
    platform: "win32",
    env,
    exists: installed(root),
  });
  assert.deepEqual(result.env, {
    ...keep,
    DSH_PERMISSION_MODE: "read-only",
    DSH_TELEMETRY_DISABLED: "1",
    ELECTRON_RUN_AS_NODE: "1",
  });
});

test("another platform cannot start the Windows desktop runtime", () => {
  assert.throws(
    () =>
      resolveHarness({
        platform: "linux",
        env: { DSH_SKY_EXE: desktop },
        exists: installed(root),
      }),
    /Windows/,
  );
});
