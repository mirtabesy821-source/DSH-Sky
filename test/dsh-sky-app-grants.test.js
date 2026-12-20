const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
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
