const { test } = require("node:test");
const assert = require("node:assert/strict");
const { runControl } = require("../plugins/dsh-sky/control.mjs");
const { createBackend } = require("../plugins/dsh-sky/backend.mjs");
const windows = { skip: process.platform !== "win32" };
const example = {
  app: "Example.exe",
  pid: 500,
  started: 11n,
  tid: 1,
  hwnd: 123n,
  path: "C:\\Apps\\Example.exe",
  title: "示例",
};
function harness(t) {
  const life = new AbortController();
  const f = {
    selected: example,
    log: [],
    reviews: [],
    allow: true,
    closed: 0,
    observation: 0,
    outputs: [],
    life,
    provider: "deepseek-account",
    denied: false,
    execute: [],
    connections: 0,
  };
  const model = () => ({ provider: f.provider, model: "deepseek-flash" });
  const scope = {
    get(name) {
      if (name === "cuaAccess")
        return {
          applications: async () => ({
            persistentAvailable: true,
            allowedApps: [],
            blockedApps: f.denied
              ? [{ id: "block", name: "Example", executablePath: example.path }]
              : [],
          }),
        };
      if (name === "agentDefaultModel") return { currentSelection: model };
      throw Error("unexpected API: " + name);
    },
  };
  f.options = {
    text: "搜索「天气」后发送",
    signal: life.signal,
    caption: (s) => f.log.push(s),
    confirm: async (msg) => {
      f.reviews.push(msg);
      return f.allow;
    },
  };
  f.deps = {
    desktop: () => ({
      current: () => f.selected,
      activate: (target) => {
        f.selected = target;
      },
    }),
    delay: async (ms) => {
      if (ms === 4000) f.onChoose?.();
    },
    backend(opts) {
      // Run the real packaged state machine. No synthetic HWND ever reaches Win32.
      const rust = createBackend(opts);
      f.takeover = () => opts.onStop(Error("用户接管"));
      return {
        ...rust,
        request: async (data) => {
          if (["arm", "check", "pause"].includes(data.op))
            return { kind: "guarding" };
          return rust.request(data);
        },
      };
    },
    resolve: async () => model(),
    mcp({ confirm, beforeRun }) {
      f.connections++;
      return {
        ready: async () => {},
        close: async () => {
          f.closed++;
        },
        beforeRun,
        elicit: () => confirm("本次允许？", f.selected.app),
      };
    },
    window(client, target) {
      let granted = false;
      return {
        async observe() {
          await client.beforeRun();
          if (!granted && !f.noGrant) {
            if (!(await client.elicit())) throw Error("已拒绝");
            granted = true;
          }
          f.observation++;
          return {
            nodes: [
              {
                id: "q",
                name: "搜索",
                role: "Edit",
                focused: true,
                typeable: true,
              },
              { id: "ok", name: "发送", role: "Button", focused: false },
            ],
          };
        },
        async act(a) {
          await client.beforeRun();
          f.execute.push({ ...a, app: target.app });
          return { dispatched: true };
        },
      };
    },
    infer: async (_, params) => {
      const view = JSON.parse(params.text);
      assert.ok(view.elements.length);
      assert.ok(!params.frames?.length);
      assert.equal(params.control, true);
      f.onModel?.();
      const step = f.outputs.shift();
      assert.ok(step);
      return JSON.stringify(step);
    },
  };
  t.after(() => life.abort());
  f.run = () => runControl(scope, f.options, f.deps);
  return f;
}
const click = { action: "click", node: 1 },
  type = { action: "type", node: 0, text: "天气" },
  done = { action: "done", message: "请核对结果" };
test(
  "one application grant, multiple observations, a distinct send review, one MCP connection",
  windows,
  async (t) => {
    const f = harness(t);
    f.outputs.push({ action: "click", node: 0 }, type, click, done);
    assert.match(await f.run(), /请核对/);
    assert.equal(f.reviews.length, 2);
    assert.match(f.reviews[0], /Example/);
    assert.match(f.reviews[1], /发送/);
    assert.deepEqual(
      f.execute.map((a) => a.kind),
      ["click", "type", "click"],
    );
    assert.equal(f.observation, 4);
    assert.equal(f.connections, 1);
    assert.equal(f.closed, 1);
  },
);
test(
  "denied application, denied send and missing MCP grant do not dispatch",
  windows,
  async (t) => {
    for (const patch of [
      { allow: false },
      { denied: true },
      { noGrant: true },
      {
        onModel() {
          this.allow = false;
        },
      },
    ]) {
      const f = Object.assign(harness(t), patch);
      f.outputs.push(click);
      await assert.rejects(f.run(), /拒绝|授权|取消/);
      assert.deepEqual(f.execute, []);
      assert.equal(f.closed, 1);
    }
  },
);
test(
  "identity, title, desktop grant, model and input are checked again after planning",
  windows,
  async (t) => {
    for (const change of [
      { pid: 9 },
      { title: "另一页面" },
      { width: 300 },
      { path: "C:\\other\\Example.exe" },
      { hwnd: 10n },
      { started: 12n },
      "denied",
      "switch",
      "cancel",
      "takeover",
    ]) {
      const f = harness(t);
      f.outputs.push(type);
      f.onModel = () => {
        if (change === "denied") f.denied = true;
        else if (change === "switch") f.provider = "deepseek-official";
        else if (change === "cancel") f.life.abort();
        else if (change === "takeover") f.takeover();
        else f.selected = { ...example, ...change };
      };
      await assert.rejects(f.run());
      assert.deepEqual(f.execute, []);
      assert.equal(f.closed, 1);
    }
  },
);
test(
  "a change during the consent prompt invalidates the selected view",
  windows,
  async (t) => {
    const f = harness(t);
    f.options.confirm = async () => {
      f.selected = { ...example, title: "另一标题" };
      return true;
    };
    f.outputs.push(type, done);
    await assert.rejects(f.run(), /改变/);
    assert.deepEqual(f.execute, []);
  },
);
test(
  "model text cannot run code, inject fields or select an unrequested application",
  windows,
  async (t) => {
    for (const action of [
      { action: "exec", code: "test" },
      { ...type, method: "paste" },
      { action: "switch", app: "Edge" },
      { action: "click", node: 900 },
    ]) {
      const f = harness(t);
      f.outputs.push(action);
      await assert.rejects(f.run());
      assert.deepEqual(f.execute, []);
    }
  },
);
test(
  "cross-app steps use separate grants and return only to the original window",
  windows,
  async (t) => {
    const f = harness(t);
    f.options.text = "在 Example 查看，然后切到记事本，再返回 Example";
    let n = 0;
    f.onChoose = () => {
      if (n++ === 1)
        f.selected = {
          ...example,
          app: "Notepad.exe",
          path: "C:\\Windows\\Notepad.exe",
          hwnd: 200n,
        };
    };
    f.outputs.push(
      { action: "switch", app: "记事本" },
      { action: "switch", app: "Example" },
      done,
    );
    await f.run();
    assert.equal(f.observation, 3);
    assert.equal(f.reviews.length, 2);
    assert.equal(f.selected, example);
    assert.equal(f.connections, 1);
  },
);
