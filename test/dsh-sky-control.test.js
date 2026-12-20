const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  runControl,
  createVoiceGrants,
  controlGoal,
} = require("../plugins/dsh-sky/control.mjs");
const { createBackend } = require("../plugins/dsh-sky/backend.mjs");
const windows = { skip: process.platform !== "win32" };
test("computer-operation goals choose the general planner when a route is not narrowed", () => {
  assert.deepEqual(controlGoal("点击搜索"), {
    text: "点击搜索",
    goal: "点击搜索",
    forced: false,
  });
  assert.deepEqual(controlGoal("电脑操作，在 Excel 里点击那个蓝色的按钮"), {
    text: "在 Excel 里点击那个蓝色的按钮",
    goal: "电脑操作：在 Excel 里点击那个蓝色的按钮",
    forced: true,
  });
  assert.equal(controlGoal("在微信里搜索张三", true).forced, true);
  assert.equal(
    controlGoal("在微信里搜索张三", true).goal,
    "电脑操作：在微信里搜索张三",
  );
  assert.equal(
    controlGoal("在 Example.exe 点击搜索，然后切到记事本点击那个蓝色的按钮")
      .forced,
    true,
  );
  assert.equal(
    controlGoal("在 Example.exe 点击 Next，切到记事本点击 Back").forced,
    false,
  );
  assert.equal(
    controlGoal(
      "在 WINWORD.EXE 点击表示引用的选项卡；然后在 EXCEL.EXE 点击表示数据的选项卡",
    ).forced,
    false,
  );
  assert.equal(
    controlGoal("在当前窗口，依次点击公式、视图、审阅、开始选项卡").forced,
    false,
  );
  assert.equal(controlGoal("点击搜索，然后点击发送").forced, false);
  const long = "在 A.exe 点击" + "甲".repeat(470) + "，然后切到 B.exe 点击按钮";
  assert.equal(long.length, 496);
  assert.deepEqual(controlGoal(long), {
    text: long,
    goal: long,
    forced: false,
  });
  assert.throws(() => controlGoal("电脑操作"), /说明/);
  assert.throws(() => controlGoal("电脑操作，" + "a".repeat(496)), /缩短/);
});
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
  "app grants survive voice restarts and title changes but never approve a sensitive click",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    const appGrants = {
      approved: null,
      identify: (path) => ({ path }),
      allows: (identity) => identity.path === appGrants.approved,
      remember: (identity) => {
        appGrants.approved = identity.path;
      },
    };
    f.options.appGrants = appGrants;
    await f.run();
    assert.equal(f.reviews.length, 1);
    assert.match(f.reviews[0], /记住/);
    f.options.voiceGrants.clear();
    f.options.voiceGrants = createVoiceGrants();
    f.selected = { ...f.selected, title: "Another page", hwnd: 888n };
    await f.run();
    f.options.text = "输入「天气」";
    await f.run();
    assert.equal(f.reviews.length, 1);
    f.options.text = "点击发送";
    await f.run();
    assert.equal(f.reviews.length, 2);
    assert.match(f.reviews[1], /发送/);
    f.options.text = "点击搜索";
    appGrants.approved = null;
    f.allow = false;
    await assert.rejects(f.run(), /拒绝/);
    assert.equal(f.reviews.length, 3);
  },
);

test(
  "Chrome waits for navigation and never requests the departed page as an image",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    f.selected = {
      ...f.selected,
      app: "chrome.exe",
      path: "C:\\Apps\\chrome.exe",
    };
    f.options.text = "在 Chrome 中点击 github。";
    f.options.appGrants = {
      identify: (path) => ({ path }),
      allows: () => true,
    };
    f.vision = true;
    const waits = [],
      wanted = [];
    f.deps.delay = async (ms) => {
      waits.push(ms);
    };
    const open = f.deps.window;
    f.deps.window = (client, target) => {
      const window = open(client, target);
      return {
        ...window,
        async observe(...args) {
          const result = await window.observe(...args);
          wanted.push(args[2].preferredName);
          if (!f.execute.length)
            result.nodes.push({
              id: "site",
              name: "GitHub",
              role: "Hyperlink",
            });
          return result;
        },
      };
    };
    await f.run();
    assert.deepEqual(wanted, ["github", undefined]);
    assert.deepEqual(waits, [300]);
    assert.deepEqual(f.reviews, []);
    assert.equal(f.execute.length, 1);
    assert.equal(f.execute[0].id, "site");
  },
);
test(
  "a named Chrome step with a task prefix rechecks the requested control in MCP",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    f.selected = {
      ...f.selected,
      app: "chrome.exe",
      path: "C:\\Apps\\chrome.exe",
    };
    f.options.text = "在当前窗口，请执行以下操作：点击「返回列表」。";
    f.options.appGrants = {
      identify: (path) => ({ path }),
      allows: () => true,
    };
    f.outputs.push({ action: "click", node: 2 }, done);
    const open = f.deps.window;
    const wanted = [];
    f.deps.window = (client, target) => {
      const view = open(client, target);
      return {
        ...view,
        async observe(...args) {
          const result = await view.observe(...args);
          wanted.push(args[2].preferredName);
          if (!f.execute.length)
            result.nodes.push({ id: "back", name: "返回列表", role: "Button" });
          return result;
        },
      };
    };
    await f.run();
    assert.deepEqual(wanted, ["返回列表", undefined]);
    assert.equal(f.execute.length, 1);
    assert.equal(f.execute[0].id, "back");
    assert.deepEqual(f.reviews, []);
  },
);
test(
  "missing or duplicate Chrome links stop only this command before image access or dispatch",
  windows,
  async (t) => {
    for (const duplicate of [false, true]) {
      const f = voiceWindow(t);
      f.selected = {
        ...f.selected,
        app: "chrome.exe",
        path: "C:\\Apps\\chrome.exe",
      };
      f.options.text = "点击 GitHub";
      f.options.appGrants = {
        identify: (path) => ({ path }),
        allows: () => true,
      };
      f.vision = true;
      const open = f.deps.window;
      f.deps.window = (client, target) => {
        const window = open(client, target);
        return {
          ...window,
          async observe(...args) {
            const result = await window.observe(...args);
            if (duplicate)
              result.nodes.push(
                { id: "a", name: "GitHub", role: "Hyperlink" },
                { id: "b", name: "GITHUB", role: "Button" },
              );
            return result;
          },
        };
      };
      await assert.rejects(f.run(), {
        code: duplicate ? "DSH_SKY_TARGET_AMBIGUOUS" : "DSH_SKY_TARGET_MISSING",
      });
      assert.deepEqual(f.reviews, []);
      assert.equal(f.captures, undefined);
      assert.deepEqual(f.execute, []);
      assert.equal(f.submissions, undefined);
    }
  },
);
test(
  "saved access never grants pixels and a revoked executable cannot dispatch",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    let active = true;
    f.options.appGrants = {
      identify: (path) => ({ path }),
      allows: () => active,
    };
    f.vision = true;
    f.options.text = "读取窗口的图标颜色";
    f.allow = false;
    await assert.rejects(f.run(), /取消本次画面/);
    assert.equal(f.reviews.length, 1);
    assert.match(f.reviews[0], /仅本次.*画面/);
    assert.equal(f.captures, undefined);
    f.options.text = "点击搜索";
    const open = f.deps.window;
    f.deps.window = (client, target) => {
      const window = open(client, target);
      return {
        ...window,
        async observe(...args) {
          const result = await window.observe(...args);
          active = false;
          return result;
        },
      };
    };
    await assert.rejects(f.run(), /授权已撤销/);
    assert.deepEqual(f.execute, []);
  },
);
function voiceWindow(t) {
  const f = harness(t);
  f.selected = { ...example, dpi: 96, klass: "ExampleWindow" };
  f.options.text = "点击搜索";
  f.options.voiceGrants = createVoiceGrants();
  f.deps.desktop = () => ({
    current: () => f.selected,
    locate: () => ({ kind: "found", target: f.selected, foreground: true }),
  });
  return f;
}
test(
  "only the same voice session, exact window and model can reuse navigation consent",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    const original = f.options.confirm;
    f.options.confirm = (msg, options) => {
      assert.ok(options.voiceGrant && options.appGrant);
      assert.match(msg, /会话/);
      return original(msg);
    };
    await f.run();
    await f.run();
    assert.equal(f.reviews.length, 1);
    assert.equal(f.execute.length, 2);
    assert.equal(f.connections, 2);
    assert.equal(f.closed, 2);
    for (const patch of [
      { hwnd: 321n },
      { started: 422n },
      { pid: 43 },
      { tid: 99 },
      { path: "C:\\Elsewhere\\Example.exe" },
      { title: "不同文档" },
      { dpi: 144 },
      { width: 809 },
      { klass: "Other" },
    ]) {
      const before = f.reviews.length;
      f.selected = { ...f.selected, ...patch };
      await f.run();
      assert.equal(f.reviews.length, before + 1);
    }
    const before = f.reviews.length;
    f.provider = "deepseek-official";
    await f.run();
    f.options.voiceGrants.clear();
    await f.run();
    f.options.voiceGrants = createVoiceGrants();
    await f.run();
    assert.equal(f.reviews.length, before + 3);
  },
);
test(
  "voice navigation cannot inherit a visual grant or authorize typing and sensitive clicks",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    f.vision = true;
    f.allow = "visual";
    await f.run();
    f.allow = true;
    await f.run();
    assert.equal(f.reviews.length, 2);
    f.options.text = "输入「天气」";
    await f.run();
    assert.equal(f.reviews.length, 3);
    f.options.text = "点击发送";
    await f.run();
    assert.equal(f.reviews.length, 5);
    assert.match(f.reviews[4], /发送/);
    f.options.text = "点击屏幕中的蓝色图标";
    f.allow = false;
    await assert.rejects(f.run(), /拒绝/);
    assert.equal(f.reviews.length, 6);
    assert.equal(f.captures, undefined);
    f.options.text = "点击搜索";
    f.allow = true;
    await f.run();
    assert.equal(f.reviews.length, 7);
  },
);
test(
  "voice checkpoints pause before selection, model submission and dispatch, then recheck the target",
  windows,
  async (t) => {
    for (const phase of ["select", "model", "execute"]) {
      const f = voiceWindow(t);
      if (phase === "model") {
        f.options.text = "请找到相关内容";
        f.outputs.push(done);
      }
      const waiting = Promise.withResolvers(),
        resume = Promise.withResolvers();
      f.options.beforeAction = async (signal) => {
        assert.ok(signal instanceof AbortSignal);
        if (
          phase === "select" ||
          (phase === "model" && f.log.at(-1)?.includes("DeepSeek 正在核对")) ||
          (phase === "execute" && f.log.at(-1)?.startsWith("正在操作"))
        ) {
          waiting.resolve();
          await resume.promise;
        }
      };
      const attempt = f.run();
      await waiting.promise;
      if (phase === "select") {
        assert.equal(f.reviews.length, 0);
        f.life.abort();
      } else {
        assert.equal(f.observation, 1);
        f.selected = { ...f.selected, title: "替换窗口" };
      }
      resume.resolve();
      await assert.rejects(attempt);
      assert.equal(f.submissions, undefined);
      assert.deepEqual(f.execute, []);
    }
  },
);
test(
  "voice grants expire after denial, takeover and mid-task revocation",
  windows,
  async (t) => {
    for (const reason of ["deny", "takeover", "revoke"]) {
      const f = voiceWindow(t);
      await f.run();
      f.options.beforeAction = async () => {
        if (f.observation < 3) return;
        if (reason === "deny") f.denied = true;
        if (reason === "takeover") f.takeover();
        if (reason === "revoke") f.options.voiceGrants.clear();
      };
      await assert.rejects(f.run());
      assert.equal(f.execute.length, 1);
      assert.equal(f.reviews.length, 1);
      f.denied = false;
      delete f.options.beforeAction;
      await f.run();
      assert.equal(f.reviews.length, 2);
    }
  },
);
test(
  "speech arriving during a final MCP check or UIA arm fences dispatch and forces a fresh guard",
  windows,
  async (t) => {
    for (const native of [false, true]) {
      for (const revoke of [false, true]) {
        const f = voiceWindow(t);
        const make = f.deps.backend,
          view = f.deps.window;
        let dispatching = false,
          held = false,
          calls = 0,
          resumed = false;
        let checked = false,
          rearmed = false;
        if (native) {
          f.options.text = "请选择搜索控件";
          f.outputs.push({ action: "click", node: 0 }, done);
        }
        f.options.isHeld = () => held;
        f.options.beforeAction = async () => {
          if (!held) return;
          assert.equal(calls, 0);
          held = false;
          resumed = true;
          if (revoke) f.selected = { ...f.selected, started: 456n };
        };
        f.deps.backend = (options) => {
          const rust = make(options);
          return {
            ...rust,
            async request(data) {
              if (data.op === "nativeAction") {
                assert.ok(checked && rearmed && !held);
                calls++;
                return { kind: "selected", dispatched: true };
              }
              const result = await rust.request(data);
              if (
                dispatching &&
                !resumed &&
                data.op === (native ? "arm" : "check")
              )
                held = true;
              if (resumed && data.op === "check") checked = true;
              if (resumed && data.op === "arm") rearmed = true;
              return result;
            },
          };
        };
        f.deps.window = (client, target) => {
          const driver = view(client, target);
          return {
            ...driver,
            async observe(...args) {
              const screen = await driver.observe(...args);
              screen.nodes[0].role = "Button";
              return screen;
            },
            nativeCenter: () => native && { x: 55, y: 72 },
            async act(action, _signal, options) {
              dispatching = true;
              await client.beforeRun();
              if (native)
                return options.nativeAction({
                  id: action.id,
                  role: "Button",
                  name: "搜索",
                  rect: [45, 62, 20, 20],
                });
              assert.ok(checked && !held);
              calls++;
              return { dispatched: true };
            },
          };
        };
        if (revoke) await assert.rejects(f.run(), /改变/);
        else await f.run();
        assert.equal(calls, revoke ? 0 : 1);
        assert.ok(resumed);
      }
    }
  },
);
test(
  "directional voice scrolling checks the requested direction at dispatch",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    await f.run();
    const view = f.deps.window;
    f.deps.window = (...args) => {
      const driver = view(...args);
      return {
        ...driver,
        async observe(...params) {
          const screen = await driver.observe(...params);
          screen.nodes[0].scrollable = true;
          return screen;
        },
      };
    };
    f.options.text = "向下滚动";
    await f.run();
    assert.equal(f.reviews.length, 1);
    assert.equal(f.execute.at(-1).lines, -1);
    const make = f.deps.backend;
    f.deps.backend = (options) => {
      const backend = make(options);
      return {
        ...backend,
        async request(data) {
          const result = await backend.request(data);
          if (result.kind === "execute") result.action.lines = 1;
          return result;
        },
      };
    };
    await assert.rejects(f.run(), /导航/);
    assert.equal(f.execute.length, 2);
  },
);
test(
  "a reused voice grant cannot choose a different control after a missing match",
  windows,
  async (t) => {
    for (const proposal of [{ action: "click", node: 0 }, click]) {
      const f = voiceWindow(t);
      await f.run();
      f.options.text = "下一页";
      f.outputs.push(proposal);
      await assert.rejects(f.run(), /导航/);
      assert.equal(f.reviews.length, 1);
      assert.equal(f.execute.length, 1);
    }
  },
);
test(
  "a voice window can be reused in a named route only after its own approval",
  windows,
  async (t) => {
    const f = crossApp(t);
    f.options.voiceGrants = createVoiceGrants();
    const desktop = f.deps.desktop();
    const complete = (target) => ({
      ...target,
      klass: "ExampleWindow",
      dpi: 96,
    });
    f.deps.desktop = () => ({
      ...desktop,
      current: () => complete(desktop.current()),
      locate: (...args) => {
        const found = desktop.locate(...args);
        return { ...found, target: complete(found.target) };
      },
    });
    await f.run();
    assert.equal(f.reviews.length, 2);
    await f.run();
    assert.equal(f.execute.length, 6);
    assert.equal(f.reviews.length, 2);
  },
);
test(
  "clearing consent during MCP shutdown cannot publish a just-finished grant",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    const mcp = f.deps.mcp;
    f.deps.mcp = (options) => {
      const client = mcp(options);
      return {
        ...client,
        async close() {
          f.options.voiceGrants.clear();
          await client.close();
        },
      };
    };
    await f.run();
    f.deps.mcp = mcp;
    await f.run();
    assert.equal(f.reviews.length, 2);
  },
);
test(
  "a voice interruption while preparing a model request rechecks denials before submission",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    f.options.text = "请找到相关内容";
    let preparing = false;
    f.options.beforeAction = async () => {
      if (preparing) f.denied = true;
    };
    f.deps.infer = async (_, { beforeSubmit }) => {
      preparing = true;
      await beforeSubmit();
      assert.fail("model request should have been blocked");
    };
    await assert.rejects(f.run(), /拒绝/);
    assert.ok(preparing);
    assert.equal(f.execute.length, 0);
  },
);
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
  "granting visual access does not capture for a unique named click",
  windows,
  async (t) => {
    const f = harness(t);
    f.vision = true;
    f.allow = "visual";
    f.options.text = "点击搜索";
    await f.run();
    assert.equal(f.execute[0].id, "q");
    assert.equal(f.captures, undefined);
    assert.equal(f.submissions, undefined);
  },
);
test(
  "controls-only planning under a visual grant cannot use background execution",
  windows,
  async (t) => {
    const f = crossApp(t);
    f.vision = true;
    f.allow = "visual";
    f.options.text =
      "在 Example.exe 点击表示搜索的按钮，然后切到记事本点击搜索，再回到 Example.exe 点击搜索";
    f.outputs.push({ action: "click", node: 0 });
    const desktop = f.deps.desktop();
    const front = [];
    f.deps.desktop = () => ({
      ...desktop,
      activate(target) {
        front.push(target.app);
        return desktop.activate(target);
      },
      inspect() {
        assert.fail("visual grant cannot invoke in background");
      },
    });
    await f.run();
    assert.deepEqual(front, ["Notepad.exe", "Example.exe"]);
    assert.equal(f.captures, undefined);
    assert.deepEqual(f.submissions, [
      { app: "Example.exe", navigation: true, visual: false, frames: 0 },
    ]);
  },
);
test(
  "explicit computer-operation planning uses the frame instead of the local route",
  windows,
  async (t) => {
    const f = harness(t);
    f.vision = true;
    f.allow = "visual";
    f.located = { kind: "found", target: example, foreground: true };
    f.options.text =
      "电脑操作，在 Example.exe 中点击搜索，然后切到记事本点击搜索，再回到 Example.exe 点击搜索";
    f.outputs.push({ action: "done", message: "请核对结果" });
    await f.run();
    assert.equal(f.submissions.length, 1);
    assert.equal(f.submissions[0].navigation, undefined);
    assert.equal(f.submissions[0].visual, true);
    assert.equal(f.submissions[0].frames, 1);
  },
);
test(
  "complex cross-app routes default to screen planning",
  windows,
  async (t) => {
    const f = harness(t);
    f.vision = true;
    f.allow = "visual";
    f.located = { kind: "found", target: example, foreground: true };
    f.options.text =
      "在 Example.exe 点击搜索，然后切到记事本点击那个蓝色的按钮";
    f.outputs.push({ action: "done", message: "请核对结果" });
    await f.run();
    assert.equal(f.submissions.length, 1);
    assert.equal(f.submissions[0].navigation, undefined);
    assert.equal(f.submissions[0].visual, true);
    assert.equal(f.submissions[0].frames, 1);
  },
);
test(
  "visual fallback needs consent and never reuses a prior controls-only read",
  windows,
  async (t) => {
    for (const mode of [
      "empty",
      "absent",
      "conditional",
      "screen",
      "declined",
      "unexpected",
    ]) {
      const f = harness(t);
      f.vision = true;
      f.allow = mode === "declined" ? true : "visual";
      f.options.text =
        mode === "conditional"
          ? "如果当前页面显示提示，点击搜索"
          : mode === "screen"
            ? "根据截图点击搜索"
            : "点击搜索";
      const view = f.deps.window;
      f.deps.window = (...args) => {
        const v = view(...args);
        return {
          ...v,
          async observe(...params) {
            const result = await v.observe(...params);
            if (!params[2].visual) {
              if (["empty", "declined"].includes(mode)) result.nodes = [];
              if (mode === "absent") result.nodes = result.nodes.slice(1);
              if (mode === "unexpected") result.frame = { data: "unexpected" };
            }
            return result;
          },
        };
      };
      f.outputs.push(done);
      if (["declined", "unexpected"].includes(mode)) {
        await assert.rejects(f.run(), /没有可用控件|未请求画面/);
        assert.equal(f.submissions, undefined);
      } else {
        await f.run();
        assert.equal(f.captures, 1);
        assert.equal(f.submissions[0].frames, 1);
      }
    }
  },
);
test(
  "ribbon observation requires an Office process and a pure named tab sequence",
  windows,
  async (t) => {
    for (const [app, goal, ribbon] of [
      ["EXCEL.EXE", "在当前窗口，依次点击公式、视图、审阅选项卡", true],
      [
        "WINWORD.EXE",
        "在当前窗口，依次点击表示视图的选项卡；然后点击表示审阅的选项卡。",
        true,
      ],
      ["POWERPNT.EXE", "在当前窗口中按顺序点击「插入」、「视图」选项卡", true],
      ["chrome.exe", "在当前窗口，依次点击公式、视图、审阅选项卡", false],
      [
        "EXCEL.EXE",
        "在当前窗口，依次点击公式、视图、审阅选项卡，然后复制",
        false,
      ],
      ["WINWORD.EXE", "如果有表格，点击表示视图的选项卡", false],
    ]) {
      const f = harness(t);
      f.selected = { ...example, app, path: "C:\\Office\\" + app };
      f.options.text = goal;
      f.vision = true;
      f.allow = "visual";
      const flags = [];
      const view = f.deps.window;
      f.deps.window = (...args) => {
        const v = view(...args);
        return {
          ...v,
          async observe(...params) {
            flags.push(params[2]);
            const result = await v.observe(...params);
            if (flags.length === 2 || ribbon) throw Error("end of observation");
            return result;
          },
        };
      };
      await assert.rejects(f.run(), /end of observation/);
      assert.equal(flags[0].ribbon, ribbon || undefined, goal);
      assert.equal(flags[0].visual, false);
      if (!ribbon) assert.equal(flags[1].visual, true);
    }
  },
);
test(
  "a second visible Office ribbon requires a new controls-only grant without focus theft",
  windows,
  async (t) => {
    for (const scenario of [
      "steady",
      "cancel",
      "visual",
      "owner",
      "other",
      "mismatch",
    ]) {
      const consent =
        scenario === "cancel" ? false : scenario === "visual" ? "visual" : true;
      const f = harness(t);
      f.vision = true;
      const excel = { ...example, app: "EXCEL.EXE", title: "Sheet" };
      const word = {
        ...example,
        app: "WINWORD.EXE",
        title: "Guide",
        hwnd: 122n,
      };
      f.selected = excel;
      f.options.text =
        "在 EXCEL.EXE 点击表示视图的选项卡；然后在 WINWORD.EXE 点击表示审阅的选项卡；然后在 EXCEL.EXE 点击表示插入的选项卡";
      f.deps.desktop = () => ({
        current: () => f.selected,
        locate: (_, name) => ({
          target: name === excel.app ? excel : word,
          foreground: name === excel.app,
        }),
        inspect: (w) => {
          assert.notEqual(w, f.selected);
          return w;
        },
        activate: () => assert.fail("must not steal focus"),
      });
      f.options.confirm = async (msg, opt) => {
        f.reviews.push(msg);
        if (f.reviews.length === 1) return true;
        assert.ok(opt.appGrant && !opt.offerVisual);
        assert.match(msg, /WINWORD.EXE.*Guide/);
        return consent;
      };
      f.deps.mcp = ({ confirm, beforeRun }) => ({
        beforeRun,
        confirm,
        ready: async () => {},
        close: async () => {},
      });
      f.deps.window = (client, target) => {
        let granted = false,
          selectedTab;
        const nodes = ["视图", "审阅", "插入"].map((name) => ({
          name,
          id: name,
          role: "TabItem",
        }));
        return {
          buttonCenter: () => ({ x: 40, y: 50 }),
          async observe(_, title, opts) {
            await client.beforeRun();
            if (!granted) {
              if (!(await client.confirm("allow", target.app)))
                throw Error("denied");
              granted = true;
              if (target === word && scenario === "owner") f.selected = word;
              if (target === word && scenario === "other")
                f.selected = { ...word, hwnd: 989n };
            }
            assert.ok(opts.ribbon && !opts.visual);
            if (scenario === "mismatch" && target === word && selectedTab)
              return { nodes, unselectedTabs: [selectedTab] };
            return { nodes, selectedTab };
          },
          async act(action, signal, opts) {
            await client.beforeRun();
            assert.equal(opts.invokeOnly, target !== f.selected);
            selectedTab = action.id;
            f.execute.push(action.id);
            return { dispatched: true };
          },
        };
      };
      f.outputs.push(...[0, 1, 2].map((node) => ({ action: "click", node })));
      if (scenario === "other") await assert.rejects(f.run(), /改变/);
      else if (scenario === "mismatch")
        await assert.rejects(f.run(), /选项卡与上次操作不符/);
      else if (consent === true) await f.run();
      else await assert.rejects(f.run(), /denied/);
      assert.equal(f.reviews.length, 2);
      assert.deepEqual(
        f.execute,
        consent === true && scenario !== "other"
          ? ["视图", "审阅", "插入"]
          : ["视图"],
      );
    }
  },
);
test(
  "foreground Office tabs arm the guard and stop on inconsistent later selection",
  windows,
  async (t) => {
    for (const mode of ["normal", "missing", "mismatch", "final"]) {
      const f = harness(t);
      f.selected = {
        ...example,
        app: "EXCEL.EXE",
        path: "C:\\Office\\EXCEL.EXE",
      };
      f.options.text = "在当前窗口，依次点击公式、视图选项卡";
      f.vision = true;
      f.allow = "visual";
      f.outputs.push(
        { action: "click", node: 0 },
        { action: "click", node: 1 },
      );
      const factory = f.deps.backend;
      let arms = 0;
      f.deps.backend = (opts) => {
        const backend = factory(opts);
        return {
          ...backend,
          request(data) {
            if (data.op === "arm") arms++;
            return backend.request(data);
          },
        };
      };
      const view = f.deps.window;
      f.deps.window = (...args) => {
        const v = view(...args);
        return {
          ...v,
          async observe(...params) {
            await v.observe(...params);
            assert.equal(params[2].ribbon, true);
            const nodes = ["公式", "视图", "插入"].map((name) => ({
              role: "TabItem",
              name,
              id: name,
            }));
            const selectedTab =
              mode === "missing"
                ? undefined
                : mode === "mismatch" ||
                    (mode === "final" && f.observation === 3)
                  ? "插入"
                  : ["插入", "公式", "视图"][f.observation - 1];
            return { nodes, selectedTab };
          },
          buttonCenter: () => ({ x: 55, y: 85 }),
          async act(a, s, options) {
            assert.equal(options.invokeOnly, false);
            return v.act(a, s);
          },
        };
      };
      if (mode === "mismatch" || mode === "final")
        await assert.rejects(f.run(), /选项卡/);
      else assert.match(await f.run(), /已投递 2/);
      assert.equal(f.execute.length, mode === "mismatch" ? 1 : 2);
      assert.equal(arms, 2 + f.execute.length);
      assert.equal(f.captures, undefined);
      assert.equal(f.submissions.length, f.execute.length);
      assert.ok(f.submissions.every((s) => s.navigation));
    }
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
  "Chrome sends only a verified search control and the requested text to one native write",
  windows,
  async (t) => {
    for (const revoke of [true, false]) {
      const f = voiceWindow(t);
      f.selected = {
        ...f.selected,
        app: "chrome.exe",
        path: "C:\\Apps\\chrome.exe",
      };
      f.options.text = "输入「rust」";
      let active = true;
      f.options.appGrants = {
        identify: (path) => ({ path }),
        allows: () => active,
      };
      const writes = [];
      const backend = f.deps.backend,
        open = f.deps.window;
      f.deps.backend = (opts) => {
        const rust = backend(opts);
        return {
          ...rust,
          async request(data) {
            if (data.op !== "nativeAction") return rust.request(data);
            writes.push(data);
            return { kind: "selected", dispatched: true };
          },
        };
      };
      const search = {
        id: "q",
        name: "搜索",
        role: "Edit",
        rect: [41, 55, 20, 20],
      };
      f.deps.window = (client, target) => {
        const view = open(client, target);
        return {
          ...view,
          async observe(...args) {
            const result = await view.observe(...args);
            result.nodes[0].rect = search.rect;
            return result;
          },
          nativeCenter: () => ({ x: 51, y: 65 }),
          async act(a, signal, opts) {
            assert.equal(a.kind, "type");
            assert.equal(opts.invokeOnly, false);
            await client.beforeRun();
            active = !revoke;
            return opts.nativeAction(search);
          },
        };
      };
      if (revoke) await assert.rejects(f.run(), /授权已撤销/);
      else {
        await f.run();
        assert.deepEqual(writes[0].control, search);
        assert.equal(writes[0].target.path, f.selected.path);
        assert.equal(writes[0].text, "rust");
      }
      assert.equal(writes.length, revoke ? 0 : 1);
      assert.deepEqual(f.execute, []);
      assert.deepEqual(f.reviews, []);
    }
  },
);
test(
  "a non-Office model click rechecks the grant after MCP and requires its normal review",
  windows,
  async (t) => {
    for (const revoke of [true, false]) {
      const f = harness(t);
      f.outputs.push(click, done);
      let calls = 0;
      const backend = f.deps.backend,
        window = f.deps.window;
      f.deps.backend = (opts) => {
        const rust = backend(opts);
        return {
          ...rust,
          async request(data) {
            if (data.op !== "nativeAction") return rust.request(data);
            assert.equal(f.reviews.length, 2);
            assert.equal(data.target.path, example.path);
            assert.equal(data.target.started, "11");
            assert.equal(data.id, "ok");
            calls++;
            return { kind: "selected", dispatched: true };
          },
        };
      };
      f.deps.window = (client, target) => ({
        ...window(client, target),
        nativeCenter: () => ({ x: 51, y: 65 }),
        async act(a, signal, options) {
          assert.equal(options.invokeOnly, false);
          await client.beforeRun();
          f.denied = revoke;
          return options.nativeAction({
            id: a.id,
            name: "发送",
            role: "Button",
            rect: [41, 55, 20, 20],
          });
        },
      });
      if (revoke) await assert.rejects(f.run(), /拒绝/);
      else assert.match(await f.run(), /请核对/);
      assert.equal(calls, revoke ? 0 : 1);
      assert.match(f.reviews[0], /原生 UIA/);
      assert.match(f.reviews[1], /发送/);
      assert.deepEqual(f.execute, []);
    }
  },
);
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
