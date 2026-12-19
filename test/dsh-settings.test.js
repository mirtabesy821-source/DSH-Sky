const fs = require("node:fs");
const vm = require("node:vm");
const test = require("node:test");
const assert = require("node:assert/strict");
const ai = require("../app/ai");
const {
  modelSettings,
  credentials,
  readKey,
  saveConfig,
} = require("../app/providers");

const harness = { provider: "dsh", model: "deepseek-flash", preferences: "" };

test("Harness is separate from the DeepSeek API connection and its keys", () => {
  const env = { DEEPSEEK_API_KEY: "api-only" };
  const config = { deepseekSecret: "existing" };
  assert.equal(ai.serviceName("dsh"), "DeepSeek Harness");
  assert.equal(ai.serviceName("deepseek"), "DeepSeek");
  assert.equal(ai.serviceFor("dsh"), undefined);
  assert.equal(ai.isLive("dsh"), false);
  assert.equal(credentials(config, env).dsh, undefined);
  assert.equal(readKey("dsh", config, null, env), null);
  assert.equal(readKey("deepseek", config, null, env), "api-only");
  const next = saveConfig(config, harness, null, {});
  assert.equal(next.deepseekSecret, "existing");
  assert.equal(next.provider, "dsh");
  assert.equal(next.models.dsh, harness.model);
});

test("Harness fixes its model and does not inherit automatic listening or sharing", () => {
  const old = {
    provider: "deepseek",
    models: { dsh: "other", deepseek: "my-model" },
    reviewMode: "never",
    autoListen: true,
    shareControls: true,
  };
  assert.equal(modelSettings(old, {}).dsh, harness.model);
  assert.throws(
    () => saveConfig(old, { ...harness, model: "other" }, null, {}),
    /Choose a model/,
  );
  const prefs = { ...harness, autoListen: true, shareControls: true };
  const next = saveConfig(old, prefs, null, {});
  assert.equal(next.models.deepseek, "my-model");
  assert.equal(next.reviewMode, "matters");
  assert.equal(next.autoListen, false);
  assert.equal(next.shareControls, false);
  assert.equal(saveConfig(next, prefs, null, {}).autoListen, true);
});

// Run the real Settings renderer, with only the bar and IPC supplied here.
function settings(platform, connect) {
  const panel = { addEventListener() {}, classList: { toggle() {} } };
  const view = {
    querySelector: (selector) =>
      selector.includes("heading") ? { focus() {} } : null,
    querySelectorAll: () => [],
    replaceChildren(...rows) {
      this.rows = rows;
    },
    append(error) {
      this.problem = error;
    },
  };
  const sandbox = {
    ...ai,
    panel,
    window: panel,
    input: {},
    document: {},
    prefs: { platform, provider: "here", models: modelSettings({}, {}) },
    $: () => view,
    h: (tag, props, text) => ({ tag, ...props, text }),
    opens: (title, detail, click) => ({ title, detail, click }),
    toggles: (title, detail) => ({ title, detail }),
    btn: (style, title) => ({ title }),
    two: (button) => button,
    tip: (text) => text,
    tr: (text) => text,
    reason: (error) => error.message,
    round() {},
    refresh() {},
    fail: assert.fail,
    sky: {
      invoke: async (method, args) => {
        if (method === "settings") return new Promise(() => {});
        assert.equal(method, "connect");
        return connect(args);
      },
    },
  };
  vm.runInNewContext(
    fs.readFileSync(require.resolve("../app/settings"), "utf8") +
      '\ngo("switch");',
    sandbox,
  );
  const button = view.rows.find((r) => r.title === "DeepSeek Harness");
  return { view, button, sandbox };
}

test("only Windows offers Harness, and connects without prompting for a key", async () => {
  assert.equal(settings("darwin").button, undefined);
  assert.equal(settings("linux").button, undefined);
  const { button, view } = settings("win32", (args) => {
    assert.deepEqual(
      { ...args },
      {
        connection: "dsh",
        model: harness.model,
      },
    );
    return { ...harness, configured: true };
  });
  assert.match(button.detail, /DSH-Sky needs no separate API key/);
  await button.click({ currentTarget: button });
  assert.equal(view.problem, undefined);
  assert.equal(view.rows[1].title, "DeepSeek Harness");
  assert.equal(view.rows[1].detail, "DeepSeek Flash");
  assert.match(view.rows[2], /Whisper/);
  assert.match(view.rows[3], /app access separately/);
});

test("a failed Harness switch shows the error and keeps the previous AI", async () => {
  const { button, view, sandbox } = settings("win32", () => {
    throw Error("Cannot connect");
  });
  await button.click({ currentTarget: button });
  assert.equal(button.disabled, false);
  assert.equal(view.problem.role, "alert");
  assert.equal(view.problem.text, "Cannot connect");
  assert.equal(sandbox.prefs.provider, "here");
});

test("Harness hides unused settings and distinguishes local controls from app access", () => {
  const { view, sandbox } = settings("win32");
  const row = (title) => view.rows.find((item) => item.title === title);
  Object.assign(sandbox.prefs, {
    provider: "dsh",
    permissions: {},
    controlNames: true,
  });
  sandbox.go("more");
  assert.equal(row("Instructions"), undefined);
  assert.equal(row("Share button names"), undefined);
  assert.equal(row("Slower mouse").detail, "Local actions only");
  sandbox.go("access");
  assert.ok(view.rows.some((text) => /app access separately/.test(text)));

  sandbox.prefs.provider = "deepseek";
  sandbox.go("more");
  assert.ok(row("Instructions"));
  assert.ok(row("Share button names"));
  assert.equal(row("Slower mouse").detail, "So you can follow along");
});
