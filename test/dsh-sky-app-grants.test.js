const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { syncBuiltinESMExports } = require("node:module");
const { createAppGrants } = require("../plugins/dsh-sky/app-grants.mjs");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sky-app-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "chrome.exe");
  fs.writeFileSync(exe, "test binary");
  const open = () =>
    createAppGrants({
      get: (name) => (name === "profileContext" ? { dir } : null),
    });
  return { dir, exe, open };
}
test("an app grant survives a fresh host for that installation only, until revoked", (t) => {
  const { dir, exe, open } = fixture(t);
  const grants = open(),
    identity = grants.identify(exe);
  assert.equal(grants.allows(identity), false);
  grants.remember(identity);
  const later = open();
  assert.equal(later.allows(later.identify(exe)), true);
  const second = path.join(dir, "other");
  fs.mkdirSync(second);
  const duplicate = path.join(second, "chrome.exe");
  fs.copyFileSync(exe, duplicate);
  assert.equal(later.allows(later.identify(duplicate)), false);
  const [{ id, app }] = later.list();
  assert.equal(app, "chrome.exe");
  assert.deepEqual(later.list(), [{ id, app }]);
  assert.equal(JSON.stringify(later.list()).includes(dir), false);
  later.revoke(id);
  assert.equal(grants.allows(identity), false);
  assert.deepEqual(open().list(), []);
});
test("a changed executable cannot inherit or finish a pending grant", (t) => {
  const { exe, open } = fixture(t);
  const grants = open(),
    identity = grants.identify(exe);
  grants.remember(identity);
  fs.writeFileSync(exe, "different program");
  assert.equal(grants.allows(identity), false);
  assert.equal(open().allows(grants.identify(exe)), false);
  assert.throws(() => grants.remember(identity), /变化/);
});
test("malformed or externally added grants cannot silently expand a running host's access", (t) => {
  const { dir, exe, open } = fixture(t);
  const grants = open(),
    identity = grants.identify(exe);
  assert.deepEqual(grants.list(), []);
  open().remember(identity);
  assert.equal(grants.allows(identity), false);
  const file = path.join(dir, "dsh-sky-app-grants.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      apps: [{ app: "chrome.exe", id: identity.id, access: "admin" }],
    }),
  );
  assert.throws(() => grants.allows(identity), /无法核验/);
  assert.throws(() => open().remember(identity), /无法核验/);
});
test("selecting a mode never upgrades a legacy app grant or restores a previous mode grant", (t) => {
  const { dir, exe, open } = fixture(t);
  const host = open(),
    identity = host.identify(exe);
  host.remember(identity);
  const file = path.join(dir, "dsh-sky-app-grants.json");
  const legacy = fs.readFileSync(file, "utf8");
  assert.equal(host.controlMode(), "auto");
  assert.equal(open().allowsControl(identity, "auto"), false);
  for (const mode of ["full", "auto", "manual", "full"]) {
    host.setControlMode(mode);
    assert.equal(open().controlMode(), mode);
    assert.equal(host.allowsControl(identity, mode), false);
    assert.equal(open().allowsControl(identity, mode), false);
    if (mode === "manual") {
      assert.throws(() => host.rememberControl(identity, mode));
    } else {
      host.rememberControl(identity, mode);
      host.setControlMode(mode);
      assert.equal(host.allowsControl(identity, mode), true);
      assert.equal(open().allowsControl(identity, mode), true);
      const other = mode === "full" ? "auto" : "full";
      assert.equal(host.allowsControl(identity, other), false);
      assert.throws(() => host.rememberControl(identity, other));
    }
    assert.equal(fs.readFileSync(file, "utf8"), legacy);
  }
  for (const mode of ["admin", null, undefined, true, ["full"]])
    assert.throws(() => host.setControlMode(mode));
  assert.equal(host.controlMode(), "full");
});

test("a control grant requires the ordinary grant and the original program", (t) => {
  const { dir, exe, open } = fixture(t);
  const host = open(),
    identity = host.identify(exe);
  host.rememberControl(identity, "auto");
  assert.equal(open().allows(identity), true);
  const modeFile = path.join(dir, "dsh-sky-control-mode.json");
  const saved = fs.readFileSync(modeFile, "utf8");
  assert.ok(!saved.includes("chrome.exe") && !saved.includes("test binary"));
  const other = path.join(dir, "copy.exe");
  fs.copyFileSync(exe, other);
  assert.equal(host.allowsControl(host.identify(other), "auto"), false);
  fs.writeFileSync(exe, "updated binary");
  assert.equal(host.allowsControl(identity, "auto"), false);
  assert.equal(open().allowsControl(host.identify(exe), "auto"), false);
  assert.throws(() => host.rememberControl(identity, "auto"), /变化/);
  fs.writeFileSync(exe, "test binary");
  fs.unlinkSync(path.join(dir, "dsh-sky-app-grants.json"));
  assert.equal(open().allowsControl(host.identify(exe), "auto"), false);
});

test("running hosts see revocations but never acquire outside approvals", (t) => {
  const { exe, open } = fixture(t);
  const host = open(),
    identity = host.identify(exe);
  host.remember(identity);
  const before = open();
  host.rememberControl(identity, "auto");
  assert.equal(before.allowsControl(identity, "auto"), false);
  const approved = open();
  assert.equal(approved.allowsControl(identity, "auto"), true);
  before.revoke(identity.id);
  assert.equal(host.allowsControl(identity, "auto"), false);
  const later = open();
  later.remember(identity);
  assert.equal(open().allowsControl(identity, "auto"), false);
  later.rememberControl(identity, "auto");
  assert.equal(approved.allowsControl(identity, "auto"), false);
  assert.equal(open().allowsControl(identity, "auto"), true);
  later.setControlMode("full");
  assert.equal(approved.controlMode(), "full");
  assert.equal(approved.allowsControl(identity, "full"), false);
});

test("an explicit auto selection is saved without elevating an app even after a forged addition", (t) => {
  const { dir, exe, open } = fixture(t);
  const host = open(),
    identity = host.identify(exe);
  host.remember(identity);
  assert.equal(host.setControlMode("auto"), "auto");
  const file = path.join(dir, "dsh-sky-control-mode.json");
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(settings, { version: 1, mode: "auto", grants: [] });
  settings.grants.push({
    id: identity.id,
    token: "11111111-1111-4111-8111-111111111111",
  });
  fs.writeFileSync(file, JSON.stringify(settings));
  assert.equal(host.allowsControl(identity, "auto"), false);
  host.revoke(identity.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).grants, []);
});

test("malformed control settings cannot authorize an app or complete a pending grant", (t) => {
  const { dir, exe, open } = fixture(t);
  const host = open(),
    identity = host.identify(exe);
  host.rememberControl(identity, "auto");
  const file = path.join(dir, "dsh-sky-control-mode.json");
  const good = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const raw of [
    "{",
    " ".repeat(65537),
    JSON.stringify({ ...good, version: 2 }),
    JSON.stringify({ ...good, mode: "manual" }),
    JSON.stringify({ ...good, mode: "other" }),
    JSON.stringify({ ...good, extra: true }),
    JSON.stringify({ ...good, grants: [...good.grants, ...good.grants] }),
  ]) {
    fs.writeFileSync(file, raw);
    assert.throws(() => host.controlMode(), /无法核验/);
    assert.throws(() => open().allowsControl(identity, "auto"), /无法核验/);
    assert.throws(() => host.rememberControl(identity, "auto"), /无法核验/);
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  }
  fs.writeFileSync(file, JSON.stringify(good));
  assert.equal(host.allowsControl(identity, "auto"), false);
});

test("a failed mode write leaves no new app grant, temporary file or approval", (t) => {
  const { dir, exe, open } = fixture(t);
  const host = open(),
    identity = host.identify(exe);
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(dir, "dsh-sky-control-mode.json"))
      throw Error("synthetic write failure");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => host.rememberControl(identity, "auto"), /未能写入/);
    assert.equal(host.allows(identity), false);
    assert.equal(open().allows(identity), false);
    assert.equal(open().allowsControl(identity, "auto"), false);
    host.remember(identity);
    assert.throws(() => host.rememberControl(identity, "auto"), /未能写入/);
    assert.equal(open().allows(identity), true);
    assert.equal(
      fs.readdirSync(dir).some((name) => name.endsWith(".tmp")),
      false,
    );
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test(
  "Chrome launch prompts once and its grant works for the next control host",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { exe, open } = fixture(t);
    const { createEngine } = require("../plugins/dsh-sky/engine.mjs");
    const { parseLaunch, launch } = require("../plugins/dsh-sky/actions.mjs");
    const scope = {
      get: () => ({
        applications: async () => ({
          persistentAvailable: false,
          allowedApps: [],
          blockedApps: [],
        }),
      }),
    };
    const launches = [],
      prompts = [];
    const host = {
      resolve: async () => [
        { path: exe, original: "chrome.exe", publisher: "Google LLC" },
      ],
      dispatch: async (file) => launches.push(file),
    };
    const engine = createEngine(scope, {
      parseLaunch,
      appGrants: open(),
      launch: (scope, intent, signal, _, access) =>
        launch(scope, intent, signal, host, access),
      resolveModel: assert.fail,
      infer: assert.fail,
    });
    const run = (confirm) =>
      engine.ask({
        text: "打开谷歌浏览器",
        signal: new AbortController().signal,
        confirm,
      });
    await run(() => false);
    assert.deepEqual(launches, []);
    assert.deepEqual(open().list(), []);
    await run((prompt, options) => {
      prompts.push(options);
      return true;
    });
    assert.deepEqual(prompts, [{ appGrant: true, rememberApp: true }]);
    engine.clear();
    const later = open();
    assert.equal(later.allows(later.identify(exe)), true);
    await run(assert.fail);
    assert.deepEqual(launches, [exe, exe]);
    later.revoke(later.list()[0].id);
    await run(() => false);
    assert.deepEqual(launches, [exe, exe]);
  },
);
