const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const {
  createVoiceConsent,
  voiceIdentity,
} = require("../plugins/dsh-sky/voice-consent.mjs");

const local = { id: "sensevoice-local", language: "zh", cloud: false };
const cloud = { id: "deepseek-asr", language: "auto", cloud: true };

function profile(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "dsh-sky-voice-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scope = {
    get(key) {
      assert.equal(key, "profileContext");
      return { dir };
    },
  };
  return {
    dir,
    path: join(dir, "dsh-sky-voice-consent.json"),
    start: () => createVoiceConsent(scope),
  };
}

test("voice consent accepts only catalog identities in the correct location", () => {
  assert.deepEqual(voiceIdentity("cloud", cloud.id, "auto"), cloud);
  assert.deepEqual(voiceIdentity("local", local.id, "zh"), local);
  for (const args of [
    ["local", cloud.id, "zh"],
    ["cloud", local.id, "auto"],
    ["off", cloud.id, "auto"],
    ["cloud", "other", "auto"],
    ["local", local.id, "zh\n"],
    ["local", local.id, "unknown"],
    ["local", local.id, ["zh"]],
    ["local", local.id],
  ])
    assert.equal(voiceIdentity(...args), null);
});

test("a native grant survives restart only in its own Harness profile", (t) => {
  const a = profile(t);
  const b = profile(t);
  const store = a.start();
  assert.equal(store.status(), "off");
  assert.equal(store.matches(cloud), false);
  assert.deepEqual(fs.readdirSync(a.dir), []);
  store.remember({ ...cloud, maxSeconds: 15, title: "not retained" });
  assert.deepEqual(JSON.parse(fs.readFileSync(a.path, "utf8")), {
    version: 1,
    ...cloud,
  });
  const next = a.start();
  assert.equal(next.status(), "cloud");
  assert.ok(next.matches(cloud));
  assert.equal(b.start().status(), "off");
  for (const other of [
    null,
    local,
    { ...cloud, language: "zh" },
    { ...cloud, cloud: false },
    { ...cloud, cloud: "true" },
    { ...cloud, id: "another" },
  ])
    assert.equal(next.matches(other), false);
  next.remember(local);
  assert.equal(a.start().status(), "local");
  assert.equal(store.matches(cloud), false);
  assert.ok(next.matches(local));
  next.revoke();
  next.revoke();
  assert.equal(next.status(), "off");
  assert.equal(store.matches(local), false);
  assert.equal(a.start().status(), "off");
  assert.deepEqual(fs.readdirSync(a.dir), []);
});

test("invalid providers and missing profiles cannot create permissions", (t) => {
  const a = profile(t);
  const store = a.start();
  for (const invalid of [
    null,
    { ...local, cloud: "false" },
    { ...local, cloud: true },
    { ...cloud, language: "" },
  ])
    assert.throws(() => store.remember(invalid), /转写服务/);
  assert.deepEqual(fs.readdirSync(a.dir), []);
  const warn = t.mock.method(console, "warn", () => {});
  for (const dir of [undefined, "."]) {
    const unavailable = createVoiceConsent({ get: () => ({ dir }) });
    assert.equal(unavailable.status(), "off");
    assert.throws(() => unavailable.remember(cloud), /保存/);
    assert.equal(unavailable.matches(cloud), false);
  }
  assert.equal(warn.mock.callCount(), 2);
});

test("an external file cannot enable or change a running host's speech grant", (t) => {
  const a = profile(t);
  const running = a.start();
  const writer = a.start();
  writer.remember(local);
  assert.equal(running.matches(local), false);
  const confirmed = a.start();
  assert.equal(confirmed.matches(local), true);
  writer.remember({ ...local, language: "en" });
  assert.equal(confirmed.matches({ ...local, language: "en" }), false);
  assert.equal(confirmed.status(), "off");
  writer.remember(local);
  assert.equal(confirmed.matches(local), false);
  confirmed.remember(local);
  assert.equal(confirmed.matches(local), true);
  writer.revoke();
  assert.equal(confirmed.matches(local), false);
});

test("incomplete, malformed and future consent files require fresh approval", (t) => {
  const a = profile(t);
  const valid = JSON.stringify({ version: 1, ...local });
  const warn = t.mock.method(console, "warn", () => {});
  fs.writeFileSync(a.path + ".aborted.tmp", valid);
  assert.equal(a.start().status(), "off");
  for (const content of [
    valid.slice(0, -1),
    JSON.stringify({ version: 2, ...local }),
    JSON.stringify({ version: 1, ...local, cloud: true }),
    JSON.stringify({ version: 1, ...local, screen: true }),
    "x".repeat(513),
  ]) {
    fs.writeFileSync(a.path, content);
    const store = a.start();
    assert.equal(store.status(), "off");
    assert.equal(store.matches(local), false);
    store.remember(cloud);
    assert.ok(store.matches(cloud));
  }
  assert.equal(warn.mock.callCount(), 5);
  for (const { arguments: args } of warn.mock.calls) {
    assert.equal(args.length, 1);
    assert.match(args[0], /^DSH-Sky: unable to verify voice consent/);
    assert.equal(args[0].includes(a.dir), false);
  }
});

test("a failed replacement or removal fails closed without stray temp files", (t) => {
  const a = profile(t);
  const store = a.start();
  store.remember(cloud);
  fs.unlinkSync(a.path);
  fs.mkdirSync(a.path);
  assert.throws(() => store.remember(local), /保存/);
  assert.equal(store.matches(local), false);
  assert.deepEqual(fs.readdirSync(a.dir), ["dsh-sky-voice-consent.json"]);
  assert.throws(() => store.revoke(), /删除/);
  fs.rmdirSync(a.path);
  a.start().remember(cloud);
  assert.equal(store.matches(cloud), false);
  store.revoke();
  assert.equal(a.start().status(), "off");
});
