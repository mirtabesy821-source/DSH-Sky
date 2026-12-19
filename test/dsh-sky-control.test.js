const { test } = require("node:test");
const assert = require("node:assert/strict");
const { runControl } = require("../plugins/dsh-sky/control.mjs");
const { createBackend } = require("../plugins/dsh-sky/backend.mjs");
const windows = { skip: process.platform !== "win32" };
test(
  "a cached model never arms the native guard before startup is acknowledged",
  windows,
  async (t) => {
    const f = harness(t);
    const make = f.deps.backend;
    const starting = Promise.withResolvers();
    let acknowledged = false;
    f.deps.backend = (opts) => {
      const rust = make(opts);
      return {
        ...rust,
        async request(data) {
          if (data.op === "arm")
            assert.ok(acknowledged, "overlapping native requests");
          const reply = await rust.request(data);
          if (data.op === "start") {
            await starting.promise;
            acknowledged = true;
          }
          return reply;
        },
      };
    };
    f.located = { kind: "found", target: example, foreground: true };
    f.outputs.push(done);
    setImmediate(() => starting.resolve());
    await f.run();
    assert.equal(f.observation, 1);
  },
);
function crossApp(t) {
  const f = harness(t);
  const other = {
    ...example,
    app: "Notepad.exe",
    hwnd: 2n,
    path: "C:\\Windows\\Notepad.exe",
  };
  f.options.text =
    "在 Example.exe 中点击搜索，然后切到记事本点击搜索，再回到 Example.exe 点击搜索";
  const desktop = f.deps.desktop();
  f.deps.desktop = () => ({
    ...desktop,
    locate: (_, name) => {
      assert.ok(name === "记事本" || name === "Example.exe");
      const target = name === "记事本" ? other : example;
      return { kind: "found", target, foreground: target === f.selected };
    },
  });
  const window = f.deps.window;
  f.deps.window = (...args) => {
    const driver = window(...args);
    return {
      ...driver,
      async observe(...params) {
        const screen = await driver.observe(...params);
        screen.nodes[0].role = "Button";
        screen.nodes[0].id = "button-" + f.observation;
        return screen;
      },
    };
  };
  return f;
}
test(
  "explicit navigation binds each application before reading its controls",
  windows,
  async (t) => {
    const f = crossApp(t);
    assert.match(await f.run(), /已投递 3/);
    assert.deepEqual(
      f.execute.map((a) => [a.app, a.id]),
      [
        ["Example.exe", "button-1"],
        ["Notepad.exe", "button-2"],
        ["Example.exe", "button-3"],
      ],
    );
    assert.equal(f.reviews.length, 2);
    assert.equal(f.observation, 4);
    assert.equal(f.submissions, undefined);
    assert.equal(f.connections, 1);
  },
);
test(
  "early done gets a second decision on the same unexecuted navigation step",
  windows,
  async (t) => {
    const f = crossApp(t);
    f.options.text =
      "在 Example.exe 点击表示搜索的按钮，切到记事本点击表示搜索的按钮";
    const view = f.deps.window;
    f.deps.window = (...args) => {
      const v = view(...args);
      return {
        ...v,
        async observe(...args) {
          const screen = await v.observe(...args);
          screen.nodes[0].id = "search";
          return screen;
        },
      };
    };
    f.outputs.push(
      done,
      { action: "click", node: 0 },
      { action: "click", node: 0 },
    );
    assert.match(await f.run(), /已投递 2/);
    assert.deepEqual(
      f.submissions.map((s) => s.app),
      ["Example.exe", "Example.exe", "Notepad.exe"],
    );
    assert.deepEqual(
      f.execute.map((a) => a.app),
      ["Example.exe", "Notepad.exe"],
    );
    assert.equal(f.reviews.length, 2);
    assert.equal(f.observation, 4);
    assert.ok(f.submissions.every((s) => s.navigation));
  },
);
test(
  "a refreshed control identity, user takeover or denial vetoes reconsideration",
  windows,
  async (t) => {
    for (const scenario of ["identity", "input", "denied", "declined"]) {
      const f = crossApp(t);
      f.options.text =
        "在 Example.exe 点击表示搜索的按钮，切到记事本点击表示搜索的按钮";
      f.outputs.push(scenario === "declined" ? { action: "stop" } : done);
      f.onModel = () => {
        if (scenario === "input") f.takeover();
        if (scenario === "denied") f.denied = true;
      };
      await assert.rejects(f.run(), /变化|接管|拒绝|禁止|未确定/);
      assert.equal(f.execute.length, 0);
      assert.equal(f.submissions.length, 1);
      assert.equal(f.observation, scenario === "identity" ? 2 : 1);
    }
  },
);
function backgroundPair(t) {
  const f = crossApp(t);
  const desktop = f.deps.desktop();
  f.deps.desktop = () => ({
    ...desktop,
    activate(target) {
      if (target === example) throw Error("should not steal focus");
      return desktop.activate(target);
    },
    inspect(target, point) {
      assert.equal(target, example);
      if (point) {
        assert.deepEqual(point, { x: 85, y: 112 });
        f.checkedPoint = true;
        if (f.covered) throw Error("遮挡");
      }
      return target;
    },
  });
  const window = f.deps.window;
  f.deps.window = (...args) => {
    const v = window(...args);
    return {
      ...v,
      buttonCenter() {
        return { x: 85, y: 112 };
      },
      async act(action, signal, options) {
        if (options?.invokeOnly) {
          assert.ok(f.checkedPoint);
          f.background = action.id;
        }
        return v.act(action, signal);
      },
    };
  };
  return f;
}
test(
  "returning to an authorized window invokes only a visible named button, without refocusing",
  windows,
  async (t) => {
    const f = backgroundPair(t);
    await f.run();
    assert.equal(f.background, "button-3");
    assert.equal(f.selected.app, "Notepad.exe");
    assert.equal(f.reviews.length, 2);
    const g = backgroundPair(t);
    g.covered = true;
    await assert.rejects(g.run(), /遮挡/);
    assert.equal(g.execute.length, 2);
  },
);
test(
  "Invoke may activate the approved owner but never a third application",
  windows,
  async (t) => {
    for (const other of [false, true]) {
      const f = backgroundPair(t);
      const view = f.deps.window;
      f.deps.window = (...args) => {
        const v = view(...args);
        return {
          ...v,
          async act(...params) {
            const result = await v.act(...params);
            if (params[2].invokeOnly)
              f.selected = other ? { ...example, hwnd: 45n } : example;
            return result;
          },
        };
      };
      if (other) await assert.rejects(f.run(), /改变/);
      else assert.match(await f.run(), /已投递 3/);
    }
  },
);
const example = {
  app: "Example.exe",
  pid: 500,
  started: 11n,
  tid: 1,
  hwnd: 123n,
  path: "C:\\Apps\\Example.exe",
  title: "示例",
  x: 20,
  y: 40,
  width: 800,
  height: 600,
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
    onTiming: (sample) => (f.timings ??= []).push(sample),
    confirm: async (msg) => {
      f.reviews.push(msg);
      return f.allow;
    },
  };
  f.deps = {
    desktop: () => ({
      current: () => f.selected,
      locate: (goal, name) =>
        f.located ?? { kind: "manual", reason: "missing", name },
      activate: (target) => {
        f.activated = target;
        f.selected = target;
        return true;
      },
    }),
    delay: async (ms) => {
      if (ms === 4000) {
        f.manual = true;
        f.onChoose?.();
      }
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
    resolve: async () => ({ ...model(), vision: !!f.vision }),
    overlay: () => ({
      show: (_target, marks) => {
        f.marks = marks;
        return !f.hide;
      },
      isVisible: () => !f.hide,
      dispose: () => {
        f.disposed = true;
      },
    }),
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
        async observe(_s, _title, flags) {
          await client.beforeRun();
          if (!granted && !f.noGrant) {
            if (!(await client.elicit())) throw Error("已拒绝");
            granted = true;
          }
          f.observation++;
          if (flags?.visual) {
            f.captures = (f.captures || 0) + 1;
            return {
              nodes: [
                {
                  id: "menu",
                  role: "Button",
                  name: "选择",
                  box: [30, 40, 60, 22],
                },
              ],
              frame: { at: 0, data: "synthetic-" + f.captures },
              bounds: f.bounds || example,
            };
          }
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
      (f.submissions ??= []).push({
        app: view.app,
        ...(params.navigation ? { navigation: true } : {}),
        visual: params.visual,
        frames: params.frames.length,
      });
      if (params.visual) {
        assert.equal(params.frames[0].data, "synthetic-" + f.captures);
        assert.deepEqual(view.elements[0].at(-1), [30, 40, 60, 22]);
      } else assert.ok(!params.frames?.length);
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
test(
  "unique foreground window avoids the countdown, local commands skip model calls",
  windows,
  async (t) => {
    const f = harness(t);
    f.options.text = "点击搜索，再输入「天气」";
    f.located = { kind: "found", target: example, foreground: true };
    assert.match(await f.run(), /投递/);
    assert.ok(!f.manual);
    assert.deepEqual(
      f.execute.map((a) => a.kind),
      ["click", "type"],
    );
    assert.equal(f.reviews.length, 1);
    assert.equal(f.observation, 3);
    assert.equal(f.timings.length, 2);
    assert.ok(
      f.timings.every((sample) => sample.modelMs === 0 && sample.stepMs > 0),
    );
  },
);
test(
  "automatic selection never activates denied apps and rechecks title before access",
  windows,
  async (t) => {
    const f = harness(t);
    f.denied = true;
    f.located = { kind: "found", target: example };
    await assert.rejects(f.run(), /拒绝/);
    assert.equal(f.activated, undefined);
    const g = harness(t);
    g.located = { kind: "manual", reason: "missing", title: "另一份文档" };
    await assert.rejects(g.run(), /不符/);
    assert.equal(g.reviews.length, 0);
  },
);
test(
  "plain app approval on a vision model never grants screenshots",
  windows,
  async (t) => {
    const f = harness(t);
    f.vision = true;
    f.outputs.push({ action: "done", message: "结束" });
    await f.run();
    assert.equal(f.captures, undefined);
    assert.match(f.reviews[0], /画面/);
  },
);
test(
  "visual control ties each model call to one current frame, marks points and requires physical review",
  windows,
  async (t) => {
    for (const trial of [
      "allow",
      "reject",
      "hidden",
      "wrong-window",
      "withdraw",
    ]) {
      const f = harness(t);
      f.vision = true;
      f.options.text = "找出圆形图标并打开";
      if (trial === "wrong-window") f.bounds = { ...example, x: 800 };
      if (trial === "hidden") f.hide = true;
      f.options.confirm = async (msg, opts) => {
        f.reviews.push(msg);
        if (opts?.offerVisual) return "visual";
        if (trial === "withdraw") f.hide = true;
        assert.equal(opts.avoidY, 340);
        return trial !== "reject";
      };
      f.outputs.push(
        { action: "point", x: 530, y: 500, label: "圆形图标" },
        { action: "done", message: "已结束" },
      );
      if (trial === "allow") {
        await f.run();
        assert.equal(f.captures, 2);
        assert.equal(f.reviews.length, 2);
        assert.equal(f.execute[0].kind, "point");
        assert.ok(f.marks[0].w > 0);
        assert.ok(f.disposed);
      } else {
        await assert.rejects(f.run());
        assert.equal(f.execute.length, 0);
      }
    }
  },
);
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
  "switching windows never transfers a visual grant or stale frame",
  windows,
  async (t) => {
    const f = harness(t);
    f.vision = true;
    f.options.text = "在 Example 查看然后切到记事本";
    f.options.confirm = async (msg) => {
      f.reviews.push(msg);
      return f.reviews.length === 1 ? "visual" : true;
    };
    f.onChoose = () => {
      if (f.observation)
        f.selected = {
          ...example,
          hwnd: 42n,
          app: "Notepad.exe",
          path: "C:\\Windows\\Notepad.exe",
        };
    };
    f.outputs.push({ action: "switch", app: "记事本" }, done);
    await f.run();
    assert.equal(f.reviews.length, 2);
    assert.deepEqual(f.submissions, [
      { app: "Example.exe", visual: true, frames: 1 },
      { app: "Notepad.exe", visual: false, frames: 0 },
    ]);
  },
);
test(
  "automatic background selection must activate and verify the original window",
  windows,
  async (t) => {
    const f = harness(t);
    f.selected = { ...example, hwnd: 12n };
    f.located = { kind: "found", target: example, foreground: false };
    f.outputs.push(done);
    await f.run();
    assert.equal(f.activated, example);
    assert.ok(!f.manual);
    const g = harness(t);
    g.located = { kind: "found", target: example, foreground: false };
    g.deps.desktop = () => ({
      locate: () => g.located,
      activate: () => true,
      current: () => ({ ...example, title: "其他窗口" }),
    });
    await assert.rejects(g.run(), /改变/);
    assert.equal(g.reviews.length, 0);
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
