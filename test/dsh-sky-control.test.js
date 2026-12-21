const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  runControl,
  settleBrowserPage,
  createVoiceGrants,
  controlGoal,
} = require("../plugins/dsh-sky/control.mjs");
const { createBackend } = require("../plugins/dsh-sky/backend.mjs");
const { windowSelector } = require("../plugins/dsh-sky/actions.mjs");
const { voiceIntent } = require("../plugins/dsh-sky/dialogue.mjs");
const windows = { skip: process.platform !== "win32" };
test("only an explicit autonomous mode request can select the task-wide prompt", () => {
  for (const prefix of [
    "自主操控，",
    "自主操控模式：",
    "自主操作 ",
    "请你自主操控。",
    "自主操控",
  ])
    assert.deepEqual(controlGoal(prefix + "点击下一页"), {
      goal: "点击下一页",
      forced: true,
      autonomous: true,
    });
  for (const input of [
    "电脑操作，点击下一页",
    "输入「自主操控，点击下一页」",
    "搜索自主操控",
  ])
    assert.equal(controlGoal(input, true).autonomous, undefined);
  assert.throws(() => controlGoal("自主操控"), /说明/);
  for (const raw of [
    "自主操控，别点击发送",
    "请自主操控。点击删除会发生什么",
    "自主操作模式，取消任务",
    "自主操控，停止",
  ])
    assert.throws(() => controlGoal(raw), /说明/, raw);
});
test("computer-operation goals choose the general planner when a route is not narrowed", () => {
  assert.deepEqual(controlGoal("点击搜索"), {
    goal: "点击搜索",
    forced: false,
  });
  assert.deepEqual(controlGoal("电脑操作，在 Excel 里点击那个蓝色的按钮"), {
    goal: "在 Excel 里点击那个蓝色的按钮",
    forced: true,
  });
  assert.equal(controlGoal("在微信里搜索张三", true).forced, true);
  assert.equal(controlGoal("在微信里搜索张三", true).goal, "在微信里搜索张三");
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
  assert.equal(controlGoal("点击右侧蓝色按钮").forced, true);
  assert.equal(controlGoal("点击「右侧蓝色按钮」").forced, false);
  assert.equal(
    controlGoal("在 WINWORD.EXE 点击视图，然后在 EXCEL.EXE 点击数据").forced,
    false,
  );
  const long = "在 A.exe 点击" + "甲".repeat(470) + "，然后切到 B.exe 点击按钮";
  assert.equal(long.length, 496);
  assert.deepEqual(controlGoal(long), {
    goal: long,
    forced: true,
  });
  assert.throws(() => controlGoal("电脑操作"), /说明/);
  assert.equal(controlGoal("a".repeat(500), true).goal.length, 500);
  assert.throws(() => controlGoal("a".repeat(501), true), /500/);
  assert.equal(controlGoal("把浏览器里当前项目的名字填进记事本").forced, true);
  assert.equal(
    controlGoal("在 Chrome 搜索项目，然后切到记事本输入项目名").forced,
    true,
  );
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
test("waiting without any progress eventually closes a stalled task", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = harness(t);
  let signal;
  f.deps.backend = (args) => {
    signal = args.signal;
    return {
      request: async () => ({ kind: "observe" }),
      close: async () => {},
    };
  };
  f.deps.resolve = () => new Promise(() => {});
  const pending = assert.rejects(f.run(), /五分钟/);
  t.mock.timers.tick(299999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await pending;
  assert.equal(f.closed, 1);
  assert.deepEqual(f.execute, []);
});

test(
  "a progressing task can run beyond five minutes without losing its original guard",
  windows,
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = harness(t);
    f.options.text = "电脑操作，向下滚动，找到第 41 页";
    f.located = { kind: "found", target: example, foreground: true };
    const open = f.deps.window;
    f.deps.window = (...args) => {
      const api = open(...args);
      return {
        ...api,
        async observe(...params) {
          await api.observe(...params);
          return {
            nodes: [
              {
                id: "pane",
                name: "第" + f.observation + "页",
                role: "Pane",
                scrollable: true,
              },
            ],
          };
        },
      };
    };
    const infer = f.deps.infer;
    let lastPlan;
    f.deps.infer = async (scope, params) => {
      if (!params.verification) lastPlan = JSON.parse(params.text);
      return infer(scope, params);
    };
    f.onModel = () => t.mock.timers.tick(45000);
    for (let i = 0; i < 40; i++)
      f.outputs.push({ action: "scroll", node: 0, lines: -1 });
    f.outputs.push(
      { action: "done", status: "completed", message: "已到达" },
      { status: "verified", evidence: "第41页" },
    );
    assert.match(await f.run(), /已核对.*第41页/);
    assert.equal(f.execute.length, 40);
    assert.equal(lastPlan.steps.length, 32);
    assert.equal(lastPlan.progress.total, 40);
    assert.equal(lastPlan.progress.receipts.scroll, 40);
    assert.equal(lastPlan.progress.changes, 40);
    assert.equal(lastPlan.progress.stages[0].step, 1);
    assert.equal(f.connections, 1);
    assert.equal(f.reviews.length, 1);
  },
);

function toggleHarness(t, read) {
  const f = harness(t);
  f.options.text = "电脑操作，在当前窗口开启消息提醒";
  f.located = { kind: "found", target: example, foreground: true };
  const open = f.deps.window;
  f.deps.window = (...args) => {
    const view = open(...args);
    return {
      ...view,
      async observe(...params) {
        await view.observe(...params);
        assert.equal(params[2].preferredName, "消息提醒");
        const id = f.replace && f.execute.length ? "other" : "opt";
        if (f.ambiguous)
          return {
            nodes: ["opt", "other"].map((id) => ({
              id,
              role: "CheckBox",
              name: "消息提醒",
            })),
            states: [{ id, checked: false }],
          };
        return {
          nodes: [
            {
              id,
              role: "CheckBox",
              name: "消息提醒",
              focused: !!f.execute.length,
            },
          ],
          states: [{ id, checked: read(f) }],
        };
      },
    };
  };
  f.outputs.push(
    { action: "click", node: 0 },
    { action: "done", status: "completed", message: "已开启" },
    { status: "verified", evidence: "消息提醒已开启" },
  );
  return f;
}
test(
  "a satisfied explicit state request never toggles it off",
  windows,
  async (t) => {
    const f = toggleHarness(t, () => true);
    assert.match(await f.run(), /目标状态.*未操作/);
    assert.deepEqual(f.execute, []);
    assert.equal(f.submissions, undefined);
  },
);
test("an ambiguous named toggle never reaches a click", windows, async (t) => {
  const f = toggleHarness(t, () => false);
  f.ambiguous = true;
  assert.match(await f.run(), /同名/);
  assert.deepEqual(f.execute, []);
  assert.equal(f.submissions, undefined);
});
test(
  "a stale or replaced toggle vetoes a claimed success despite focus changing",
  windows,
  async (t) => {
    for (const replace of [false, true]) {
      const f = toggleHarness(t, () => replace);
      f.replace = replace;
      if (replace) f.options.text = "电脑操作，在当前窗口关闭消息提醒";
      assert.match(await f.run(), /尚未核实|无法核对/);
      assert.equal(f.execute.length, 1);
      assert.equal(f.submissions.length, 1);
      assert.ok(f.observation <= 5);
    }
  },
);
test(
  "a slow toggle settles through read-only checks without another click",
  windows,
  async (t) => {
    const f = toggleHarness(t, (f) => f.observation >= 4);
    assert.match(await f.run(), /已核对结果/);
    assert.equal(f.observation, 4);
    assert.equal(f.execute.length, 1);
  },
);
test(
  "checked status changes are visible to the planner and the independent verifier",
  windows,
  async (t) => {
    const f = toggleHarness(t, (f) => !!f.execute.length);
    const infer = f.deps.infer;
    f.deps.infer = async (scope, params) => {
      const input = JSON.parse(params.text);
      assert.ok(input.elements[0].includes("checked=" + !!f.execute.length));
      if (params.verification) assert.ok(!input.progress);
      return infer(scope, params);
    };
    assert.match(await f.run(), /已核对结果/);
    assert.equal(f.execute.length, 1);
    assert.equal(f.reviews.length, 2);
  },
);

test(
  "ordinary planning stops a repeated scroll when the view did not move",
  windows,
  async (t) => {
    const f = harness(t);
    f.options.text = "电脑操作，找到最新的页面";
    const open = f.deps.window;
    f.deps.window = (...args) => {
      const api = open(...args);
      return {
        ...api,
        async observe(...params) {
          await api.observe(...params);
          return {
            nodes: [
              { id: "pane", name: "最后一页", role: "Pane", scrollable: true },
            ],
          };
        },
      };
    };
    f.outputs.push(
      { action: "scroll", node: 0, lines: -1 },
      { action: "scroll", node: 0, lines: -3 },
    );
    assert.match(await f.run(), /已停止重复操作/);
    assert.equal(f.execute.length, 1);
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

// The production store also fingerprints the executable. This fake lets the
// tests change mode or revoke an app synchronously between two guard checks.
function controlGrants(mode = "auto") {
  const trusted = new Set();
  return {
    mode,
    controlMode() {
      return this.mode;
    },
    identify: (path) => ({ id: path, path }),
    allows: () => true,
    allowsControl(identity, requested) {
      return (
        this.mode === requested && mode !== "manual" && trusted.has(identity.id)
      );
    },
    rememberControl(identity, requested) {
      assert.notEqual(mode, "manual");
      assert.equal(this.mode, requested);
      trusted.add(identity.id);
    },
    revoke() {
      trusted.clear();
    },
  };
}
test(
  "application modes review gestures once, without waiting for each endpoint",
  windows,
  async (t) => {
    for (const mode of ["auto", "full", "manual"]) {
      const grants = controlGrants(mode);
      for (const [i, text] of [
        "双击项目",
        "右键点击「项目」",
        "把项目拖到第二组",
        "按下 PageDown",
      ].entries()) {
        const f = gestureHarness(t, text);
        f.options.appGrants = grants;
        assert.match(await f.run(), /已投递/);
        assert.equal(f.execute.length, 1);
        assert.equal(
          f.reviews.length,
          mode === "manual" ? (i === 2 ? 3 : 2) : i ? 0 : 1,
        );
        if (i === 0)
          assert.match(
            f.reviews[0],
            new RegExp(
              { auto: "自动审查", manual: "无授权", full: "全部权限" }[mode],
            ),
          );
        if (mode !== "manual") assert.equal(f.marks, undefined);
      }
    }
  },
);
test(
  "auto rejects unsafe gestures and never dispatches after grant revocation",
  windows,
  async (t) => {
    for (const text of [
      "双击「发送」",
      "双击确定",
      "长按允许",
      "右键点击发布",
      "把项目拖到回收站",
      "双击任务.ps1",
      "双击Ａｇｒｅｅ",
      "双击重置",
      "把归档拖到第二组",
    ]) {
      const hazard = gestureHarness(t, text);
      hazard.options.appGrants = controlGrants();
      await assert.rejects(hazard.run(), /自动审查/);
      assert.equal(hazard.execute.length, 0);
      assert.deepEqual(hazard.reviews, []);
    }
    for (const change of ["revoke", "mode", "move"]) {
      const f = gestureHarness(t, "双击项目");
      const grants = (f.options.appGrants = controlGrants("full"));
      const make = f.deps.gesture;
      f.deps.gesture = () => {
        const driver = make();
        const capture = driver.captureFocus;
        driver.captureFocus = (...args) => {
          capture(...args);
          if (change === "revoke") grants.revoke();
          if (change === "mode") grants.mode = "manual";
          if (change === "move") f.moved = true;
        };
        return driver;
      };
      await assert.rejects(f.run());
      assert.equal(f.execute.length, 0);
    }
  },
);
test(
  "a mode grant covers ordinary steps, full alone can skip a send review",
  windows,
  async (t) => {
    for (const mode of ["auto", "full", "manual"]) {
      const f = voiceWindow(t);
      f.options.appGrants = controlGrants(mode);
      await f.run();
      assert.equal(f.reviews.length, mode === "manual" ? 2 : 1);
      f.options.text = "点击发送";
      if (mode === "auto") {
        await assert.rejects(f.run(), /自动审查/);
        assert.equal(f.execute.length, 1);
        assert.equal(f.reviews.length, 1);
      } else {
        await f.run();
        assert.equal(f.execute.length, 2);
        assert.equal(f.reviews.length, mode === "manual" ? 4 : 1);
      }
    }
  },
);
test(
  "manual review covers every ordered click and foreground switch",
  windows,
  async (t) => {
    const f = crossApp(t);
    f.options.appGrants = controlGrants("manual");
    await f.run();
    assert.equal(f.execute.length, 3);
    assert.equal(f.reviews.filter((msg) => msg.includes("切换到")).length, 2);
    assert.equal(f.reviews.filter((msg) => msg.includes("仅这一步")).length, 3);
  },
);
test(
  "manual rejects the next action without dispatch or model retries",
  windows,
  async (t) => {
    const f = voiceWindow(t);
    f.options.appGrants = controlGrants("manual");
    f.options.confirm = async (msg, opts) => !!opts.appGrant;
    await assert.rejects(f.run(), /取消/);
    assert.deepEqual(f.execute, []);
  },
);
test(
  "an approved auto toggle uses a bound low-risk decision, not a synthetic approval",
  windows,
  async (t) => {
    const f = toggleHarness(t, (f) => !!f.execute.length);
    f.options.appGrants = controlGrants();
    const operations = [];
    const make = f.deps.backend;
    f.deps.backend = (opts) => {
      const rust = make(opts);
      return {
        ...rust,
        request: async (data) => {
          operations.push(data.op);
          return rust.request(data);
        },
      };
    };
    assert.match(await f.run(), /已核对结果/);
    assert.equal(f.execute.length, 1);
    assert.equal(f.reviews.length, 1);
    assert.equal(operations.includes("approve"), false);
    assert.equal(operations.includes("authorized"), true);
  },
);
test(
  "a denied destination grant prevents even the switch to that app",
  windows,
  async (t) => {
    for (const mode of ["full", "auto"]) {
      const f = crossApp(t);
      const grants = (f.options.appGrants = controlGrants(mode));
      grants.rememberControl(grants.identify(example.path), mode);
      f.options.confirm = async () => false;
      await assert.rejects(f.run());
      assert.equal(f.activated, undefined);
      assert.equal(f.execute.length, 1);
    }
  },
);
test(
  "full can reuse the declared visual grant, auto vetoes coordinates and manual marks them",
  windows,
  async (t) => {
    for (const mode of ["auto", "manual", "full"]) {
      const grants = controlGrants(mode);
      for (const first of [true, false]) {
        const f = harness(t);
        f.vision = true;
        f.options.appGrants = grants;
        f.options.text = "找出圆形图标并打开";
        f.options.confirm = async (msg, opts) => {
          f.reviews.push(msg);
          if (mode === "full") {
            assert.match(msg, /全部权限.*发送.*删除.*截图/);
            assert.equal(opts.offerVisual, false);
          }
          return opts.offerVisual ? "visual" : true;
        };
        f.outputs.push(
          { action: "point", x: 530, y: 500, label: "圆形图标" },
          done,
        );
        if (mode === "auto") await assert.rejects(f.run(), /自动审查/);
        else await f.run();
        assert.equal(f.execute.length, mode === "auto" ? 0 : 1);
        assert.equal(
          f.reviews.length,
          mode === "manual" ? 2 : mode === "auto" || first ? 1 : 0,
        );
        assert.equal(!!f.marks, mode === "manual");
      }
    }
  },
);
test(
  "an unavailable risk classifier or modified grant cannot fall back to a click",
  windows,
  async (t) => {
    for (const issue of ["startup", "review", "revoked"]) {
      const f = voiceWindow(t);
      const grants = (f.options.appGrants = controlGrants());
      const make = f.deps.backend;
      f.deps.backend = (opts) => {
        const rust = make(opts);
        return {
          ...rust,
          request: async (data) => {
            const result = await rust.request(data);
            if (data.op === "start" && issue === "startup")
              delete result.review;
            if (result.kind === "execute") {
              if (issue === "review") delete result.review;
              if (issue === "revoked") grants.revoke();
            }
            return result;
          },
        };
      };
      await assert.rejects(f.run());
      assert.deepEqual(f.execute, []);
    }
  },
);
test(
  "autonomous wording cannot elevate access or permit ambiguous steps",
  windows,
  async (t) => {
    for (const mode of ["auto", "manual", "full"]) {
      const f = harness(t);
      f.options.text = "自主操控，在当前窗口检查情况";
      f.located = { kind: "found", target: example, foreground: true };
      f.options.appGrants = controlGrants(mode);
      f.outputs.push({ action: "click", node: 1 }, done);
      if (mode === "auto") await assert.rejects(f.run(), /自动审查/);
      else await f.run();
      assert.equal(f.execute.length, mode === "auto" ? 0 : 1);
      assert.equal(f.reviews.length, mode === "manual" ? 2 : 1);
    }
  },
);
function gestureHarness(t, text) {
  const f = harness(t);
  f.options.text = text;
  f.vision = true;
  f.deps.infer = () => assert.fail("a local gesture must not use a model");
  f.located = { kind: "found", target: example, foreground: true };
  f.reads = 0;
  let preflight;
  f.deps.gesture = () => {
    const driver = async (target, action, { check, recheckTargets }) => {
      await check();
      assert.equal(typeof recheckTargets, "function");
      if (action.kind === "doubleClick") {
        if (f.replacedBetweenClicks) f.moved = true;
        await recheckTargets();
      }
      assert.deepEqual({ target, action }, preflight);
      f.execute.push(action);
      return { dispatched: true };
    };
    driver.captureFocus = (target, action) => {
      preflight = { target, action };
    };
    return driver;
  };
  f.deps.window = (client) => ({
    async observe(signal, title, options) {
      await client.beforeRun();
      assert.equal(options.visual, false);
      f.postRead = true;
      return { nodes: [] };
    },
    async gestureTargets(names, signal, title) {
      assert.equal(title, example.title);
      await client.beforeRun();
      if (!f.reads) assert.ok(await client.elicit());
      f.reads++;
      return names.map((name, i) => ({
        name,
        id: f.moved && f.reads > 1 ? "other" : "opt" + i,
        role: "ListItem",
        rect: [100 + 100 * i, 120, 40, 20],
      }));
    },
  });
  return f;
}

function watchHarness(t, visual = true) {
  const f = harness(t);
  f.options.text = "持续观察，在当前窗口找到通知设置并打开";
  f.vision = true;
  const review = f.options.confirm;
  f.options.confirm = async (msg, opts) => {
    await review(msg, opts);
    return visual && opts.offerVisual ? "visual" : true;
  };
  f.located = { kind: "found", target: example, foreground: true };
  f.page = "旧设置";
  f.frames = [];
  f.plans = [];
  const open = f.deps.window;
  f.deps.window = (...args) => {
    const api = open(...args);
    return {
      ...api,
      async observe(...params) {
        const s = await api.observe(...params);
        assert.equal(params[2].monitor, true);
        if (f.exact && !f.execute.length)
          assert.equal(params[2].preferredName, f.exact);
        if (!f.missingLayout) s.layoutKey = (f.layout ?? "a").repeat(64);
        const name = f.execute.length ? "通知已启用" : f.page;
        if (params[2]?.visual) {
          f.frames.push(f.image ?? name);
          s.frame.data = f.image ?? name;
        }
        s.nodes = [{ role: "Button", id: name, name }];
        f.onRead?.();
        return s;
      },
    };
  };
  f.deps.infer = async (_, p) => {
    await p.beforeSubmit();
    const input = JSON.parse(p.text);
    f.plans.push(input);
    assert.equal(p.frames.length, visual ? 1 : 0);
    if (p.verification) {
      f.onVerdict?.();
      return JSON.stringify({ status: "verified", evidence: "通知已启用" });
    }
    if (!f.execute.length) await f.duringPlan?.(p);
    return JSON.stringify(
      f.execute.length
        ? { action: "done", status: "completed", message: "完成" }
        : { action: "click", node: 0 },
    );
  };
  return f;
}

test(
  "watch mode discards stale proposals and only operates on the new stable view",
  windows,
  async (t) => {
    for (const visual of [true, false]) {
      const f = watchHarness(t, visual);
      f.duringPlan = () => {
        f.page = "新设置";
      };
      assert.match(await f.run(), /已核对结果/);
      assert.deepEqual(
        f.plans.slice(0, 2).map((p) => p.elements[0][2]),
        ["旧设置", "新设置"],
      );
      assert.equal(f.plans[1].refreshes, 1);
      assert.deepEqual(f.plans[1].steps, []);
      assert.deepEqual(
        f.execute.map((a) => a.id),
        ["新设置"],
      );
      assert.equal(f.plans[2].progress.total, 1);
      assert.equal(f.reviews.length, 2);
      if (!visual) assert.equal(f.frames.length, 0);
    }
  },
);
test(
  "watch mode never replans after a refusal or invalid reply",
  windows,
  async (t) => {
    for (const reply of [
      '{"action":"done","status":"blocked","message":"停止"}',
      '{"action":"done","status":"uncertain","message":"未知"}',
      "{}",
      "bad",
    ]) {
      const f = watchHarness(t, false);
      const infer = f.deps.infer;
      f.duringPlan = () => {
        f.page = "新设置";
      };
      f.deps.infer = async (...args) => {
        await infer(...args);
        return reply;
      };
      assert.match(await f.run(), /尚未核实|受阻|丢弃/);
      assert.equal(f.plans.length, 1);
      assert.deepEqual(f.execute, []);
    }
  },
);
test(
  "watch mode samples during inference and never treats transient motion as permission",
  windows,
  async (t) => {
    const f = watchHarness(t);
    const sampled = Promise.withResolvers();
    f.duringPlan = async (p) => {
      if (f.plans.length !== 1) return;
      f.image = "moving";
      f.onRead = () => {
        f.onRead = undefined;
        sampled.resolve();
      };
      await sampled.promise;
      f.image = "旧设置";
      await p.beforeSubmit();
      f.sentStale = true;
    };
    assert.match(await f.run(), /尚未核实|变化|不稳定/);
    assert.ok(f.frames.includes("moving"));
    assert.equal(f.sentStale, undefined);
    assert.deepEqual(f.execute, []);
  },
);
test(
  "watch mode binds the exact name and private layout on every controls-only read",
  windows,
  async (t) => {
    const f = watchHarness(t, false);
    f.exact = "旧设置";
    f.options.text = "持续观察，在当前窗口，点击「旧设置」";
    const confirm = f.options.confirm;
    f.options.confirm = async (msg, opts) => {
      if (!opts.appGrant) f.layout = "b";
      return confirm(msg, opts);
    };
    assert.match(await f.run(), /变化/);
    assert.equal(f.execute.length, 0);
    assert.equal(f.plans.length, 1);
    assert.ok(!JSON.stringify(f.plans).includes("a".repeat(64)));
  },
);
test(
  "a third stable change stops the same watch task without sending an input",
  windows,
  async (t) => {
    const f = watchHarness(t, false);
    f.duringPlan = () => {
      f.page = "版本" + f.plans.length;
    };
    assert.match(await f.run(), /丢弃/);
    assert.equal(f.plans.length, 3);
    assert.equal(f.execute.length, 0);
  },
);
test(
  "monitoring refuses a response without a private layout binding",
  windows,
  async (t) => {
    const f = watchHarness(t, false);
    f.missingLayout = true;
    await assert.rejects(f.run(), /窗口布局/);
    assert.equal(f.plans.length, 0);
    assert.equal(f.execute.length, 0);
  },
);
test(
  "watch mode cannot reuse a reviewed target, a withdrawn grant or a stale verdict",
  windows,
  async (t) => {
    for (const mode of [
      "review",
      "denied",
      "verdict",
      "continuous",
      "cancel",
    ]) {
      const f = watchHarness(t);
      const confirm = f.options.confirm;
      f.options.confirm = async (msg, opts) => {
        if (opts.appGrant) return confirm(msg, opts);
        if (mode === "review") f.image = "replacement";
        return true;
      };
      f.duringPlan = () => {
        if (mode === "denied") f.denied = true;
        if (mode === "cancel") f.life.abort();
        if (mode === "continuous")
          f.onRead = () => {
            f.image = String(f.frames.length);
          };
      };
      if (mode === "verdict")
        f.onVerdict = () => {
          f.image = "replacement";
        };
      if (["denied", "cancel"].includes(mode)) await assert.rejects(f.run());
      else assert.match(await f.run(), /尚未核实|变化|不稳定/);
      assert.equal(f.execute.length, mode === "verdict" ? 1 : 0);
      assert.ok(f.frames.length < 15);
      assert.equal(f.closed, 1);
    }
  },
);

test(
  "only reviewed foreground gestures can use the local driver",
  windows,
  async (t) => {
    for (const [text, kind] of [
      ["右键点击「项目」", "rightClick"],
      ["双击项目", "doubleClick"],
      ["长按「项目」", "hold"],
      ["把「项目」拖到「归档栏」", "drag"],
      ["按下 PageDown", "key"],
      ["按下 Ctrl+A", "key"],
    ]) {
      const f = gestureHarness(t, "在当前窗口，" + text);
      assert.equal(voiceIntent(text).kind, "control");
      assert.equal(voiceIntent(f.options.text).kind, "control");
      assert.match(await f.run(), /已投递.*核对/);
      assert.equal(f.reviews.length, kind === "drag" ? 3 : 2);
      assert.match(f.reviews[0], /本机核对/);
      assert.doesNotMatch(f.reviews[0], /发给 DeepSeek|交给 DeepSeek/);
      assert.equal(f.execute.length, 1);
      assert.equal(f.execute[0].kind, kind);
      assert.equal(f.postRead, true);
      assert.ok(f.reads >= 2);
      if (kind === "key") assert.equal(f.execute[0].key, text.split(" ")[1]);
      else assert.deepEqual(f.execute[0].from, { x: 120, y: 130 });
      if (kind === "drag")
        assert.deepEqual(f.execute[0].to, { x: 220, y: 130 });
      assert.equal(f.closed, 1);
    }
  },
);
test(
  "gesture dispatch can reject a replaced item before the second click",
  windows,
  async (t) => {
    const f = gestureHarness(t, "双击项目");
    f.replacedBetweenClicks = true;
    await assert.rejects(f.run(), /目标发生变化/);
    assert.deepEqual(f.execute, []);
  },
);
test(
  "a changed gesture target, cancelled review or expired marker never sends input",
  windows,
  async (t) => {
    for (const mode of ["changed", "cancel", "hidden", "denied", "takeover"]) {
      const f = gestureHarness(t, "在当前窗口，右键点击「项目」");
      const review = f.options.confirm;
      f.options.confirm = async (msg, opts) => {
        if (opts.appGrant) return review(msg, opts);
        if (mode === "changed") f.moved = true;
        if (mode === "hidden") f.hide = true;
        if (mode === "cancel") return false;
        if (mode === "denied") f.denied = true;
        if (mode === "takeover") f.takeover();
        return review(msg, opts);
      };
      await assert.rejects(f.run());
      assert.equal(f.execute.length, 0);
      assert.equal(f.disposed, true);
    }
  },
);
test(
  "unsupported gestures and key combinations fail before any app access",
  windows,
  async (t) => {
    const { gestureCommand } = require("../plugins/dsh-sky/gestures.mjs");
    assert.throws(() => gestureCommand("把信息复制到拖动区"), /手势/);
    assert.equal(gestureCommand("输入「右键点击」"), undefined);
    assert.equal(
      voiceIntent("持续观察，在当前窗口找到设置并打开").kind,
      "control",
    );
    assert.equal(voiceIntent("持续观察，在当前窗口不要点击设置").kind, "ask");
    assert.equal(voiceIntent("持续观察，帮我解释这个按钮").kind, "ask");
    assert.throws(() => controlGoal("持续观察"), /持续观察/);
    for (const command of [
      "右键点击「项目」，再点击打开",
      "按下 Win+R",
      "按下 Ctrl+V",
      "把「条目」拖到「条目」",
      "长按密码",
      "在 Chrome 里双击项目",
      "右键点击 123,456",
      "双击项目再双击文件",
      "把项目拖到归档栏再拖到目标",
      "右键点击取消付款",
    ]) {
      const f = gestureHarness(t, command);
      await assert.rejects(f.run(), /手势|按键/);
      assert.equal(f.connections, 0);
    }
    for (const command of [
      "不要右键点击项目",
      "如何把项目拖到归档栏",
      "双击项目会怎样？",
      "按下 PageDown 吗？",
    ])
      assert.equal(voiceIntent(command).kind, "ask");
  },
);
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
      premature,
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
      f.outputs.push(scenario === "declined" ? { action: "stop" } : premature);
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
      foregroundHandle: () => f.selected.hwnd,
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
        elicit: () => confirm("本次允许？", f.elicitedApp ?? f.selected.app),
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

test("a search result position needs the visual route while a page movement stays local", () => {
  for (const goal of [
    "点击搜索结果里的第一个链接",
    "点击第2条搜索结果",
    "在 Chrome 中单击搜索结果中的第十项普通链接",
    "在当前窗口，点击第二个链接",
  ]) {
    assert.equal(controlGoal(goal).forced, true, goal);
  }
  for (const goal of [
    "点击「第一个链接」",
    "点击“第2条搜索结果”",
    "把当前网页往下滚动",
    "在 Edge 中向上翻一页",
  ]) {
    assert.equal(controlGoal(goal).forced, false, goal);
  }
  assert.equal(controlGoal("把当前网页往下滚动", true).forced, true);
});
function browserScenario(t, app, text, rows) {
  const f = harness(t);
  f.selected = {
    ...example,
    app,
    path: "C:\\Apps\\" + app,
    dpi: 96,
    klass: "Chrome_WidgetWin_1",
  };
  f.located = { kind: "found", target: f.selected, foreground: true };
  f.options.text = text;
  f.waits = [];
  f.deps.delay = async (ms) => {
    f.waits.push(ms);
    f.onDelay?.(ms);
  };
  const open = f.deps.window;
  f.deps.window = (client, target) => {
    const win = open(client, target);
    return {
      ...win,
      async act(action, signal, opts) {
        f.dispatchOptions = opts;
        return win.act(action, signal, opts);
      },
      async observe(...args) {
        const result = await win.observe(...args);
        result.nodes = rows(f, args[2]);
        return result;
      },
    };
  };
  return f;
}
test("only two matching result layouts allow a choice and persistent motion times out", async () => {
  const list = (y) => ({
    nodes: [
      { id: "a", name: "Calendar", role: "Hyperlink", box: [60, y, 35, 60] },
    ],
  });
  const busy = {
    nodes: [...list(120).nodes, { role: "Text", name: "Searching…" }],
  };
  const pending = [list(120), busy, list(220), list(220)];
  const waits = [];
  const result = await settleBrowserPage(
    list(60),
    { visual: true, results: true },
    async (ms) => {
      waits.push(ms);
      return pending.shift();
    },
  );
  assert.deepEqual(result, list(220));
  assert.deepEqual(waits, [180, 420, 750, 1100]);
  let reads = 0;
  await assert.rejects(
    settleBrowserPage(list(10), { visual: true, results: true }, async () =>
      list(100 + ++reads),
    ),
    { code: "DSH_SKY_PAGE_LOADING" },
  );
  assert.equal(reads, 4);
});
test(
  "a compound browser search checks permission before input and rechecks the ranked link only at dispatch",
  windows,
  async (t) => {
    for (const mode of [
      "controls",
      "visual",
      "renamed",
      "autonomous",
      "declined",
    ]) {
      const visual = mode !== "controls";
      const auto = mode === "autonomous";
      const term = auto ? "help built-in" : "calendar";
      const label = auto ? "help" : "Calendar guide";
      const goal =
        (auto || mode === "declined" ? "自主操控，" : "") +
        "在 Chrome 搜索「" +
        term +
        "」，然后点击搜索按钮，点击第一条搜索结果，再向下滚动一屏";
      const field = { id: "field", role: "Edit", name: "Search" };
      const button = {
        id: "btn",
        role: "Button",
        name: "Search",
        box: [115, 40, 60, 22],
      };
      const f = browserScenario(t, "chrome.exe", goal, ({ execute }, flags) => {
        const box = [30, 40, 60, 22];
        if (!execute.length) return [{ ...field, box }, button];
        if (execute.length === 1)
          return [
            {
              ...field,
              focused: true,
              typeable: !flags.visual,
              rect: [41, 55, 20, 20],
            },
            button,
          ];
        if (execute.length === 2) return [{ ...field, box }, button];
        if (execute.length === 3)
          return [{ id: "link", role: "Hyperlink", name: label, box }];
        return [
          {
            id: "body",
            role: "Document",
            name: label,
            scrollable: true,
            box,
          },
        ];
      });
      f.options.confirm = async (msg, opts) => {
        f.reviews.push(msg);
        if (mode === "declined" && !opts?.appGrant) return false;
        return visual && opts?.offerVisual ? "visual" : true;
      };
      f.vision = true;
      const make = f.deps.window,
        dispatch = [];
      f.deps.window = (...args) => {
        const win = make(...args);
        return {
          ...win,
          nativeCenter: () => ({ x: 51, y: 65 }),
          async act(a, s, options) {
            dispatch.push([
              a.id,
              !!options.requireUniqueLink,
              !!options.requireSearchButton,
            ]);
            return win.act(a, s, options);
          },
        };
      };
      const decide = f.deps.infer;
      f.onDelay = () => {
        if (mode === "renamed" && f.execute.length === 5)
          f.selected = { ...f.selected, title: "Unrelated document" };
      };
      f.deps.infer = async (scope, params) => {
        if (!params.verification) return decide(scope, params);
        assert.ok(auto || mode === "visual");
        assert.deepEqual(
          params.frames.map((s) => s.data),
          ["synthetic-4", "synthetic-5", "synthetic-6"],
        );
        return JSON.stringify({
          status: "verified",
          evidence: "首条链接正文向下移动",
        });
      };
      f.outputs.push(
        { action: "click", node: 0 },
        { action: "type", node: 0, text: term },
        { action: "click", node: 1 },
        { action: "click", node: 0 },
        { action: "scroll", node: 0, lines: -3 },
        { action: "done", status: "completed", message: "已浏览" },
      );
      if (!visual) {
        await assert.rejects(f.run(), /画面/);
        assert.deepEqual(dispatch, []);
        assert.equal(f.submissions, undefined);
      } else if (mode === "declined") {
        await assert.rejects(f.run(), /取消/);
        assert.equal(f.reviews.length, 2);
        assert.match(f.reviews[1], /Calendar guide/);
        assert.deepEqual(
          dispatch.map(([id]) => id),
          ["field", "field", "btn"],
        );
      } else {
        assert.match(
          await f.run(),
          mode === "renamed" ? /尚未核实/ : /向下移动/,
        );
        assert.deepEqual(dispatch, [
          ["field", false, false],
          ["field", false, false],
          ["btn", false, true],
          ["link", true, false],
          ["body", false, false],
        ]);
        assert.ok(f.waits.includes(120));
        if (auto) assert.equal(f.reviews.length, 1);
        else assert.ok(f.reviews.some((s) => s.includes("Calendar guide")));
      }
    }
  },
);
test(
  "a visual browser result uses the link label and rejects ambiguity or missing visual permission",
  windows,
  async (t) => {
    for (const mode of ["allowed", "duplicate", "controls"]) {
      const f = browserScenario(
        t,
        "msedge.exe",
        "点击搜索结果里的第一个链接",
        ({ execute }, opts) => {
          assert.equal(opts.preferredName, undefined);
          const link = {
            id: "result",
            role: "Hyperlink",
            name: "Rust Book",
            box: [30, 40, 60, 22],
          };
          if (execute.length)
            return [
              {
                id: "body",
                role: "Document",
                name: "第一章",
                box: [30, 40, 60, 22],
              },
            ];
          return mode === "duplicate"
            ? [link, { ...link, id: "other", box: [30, 90, 60, 22] }]
            : [link];
        },
      );
      f.vision = true;
      f.options.confirm = async (msg, opts) => {
        f.reviews.push(msg);
        return opts?.offerVisual && mode !== "controls" ? "visual" : true;
      };
      f.outputs.push({ action: "click", node: 0 }, done);
      if (mode === "allowed") {
        await f.run();
        assert.deepEqual(
          f.execute.map((a) => a.id),
          ["result"],
        );
        assert.equal(f.dispatchOptions.requireUniqueLink, true);
        assert.match(f.reviews.at(-1), /Rust Book/);
        assert.equal(f.submissions[0].visual, true);
      } else {
        if (mode === "controls") {
          await assert.rejects(f.run(), /画面/);
          assert.equal(f.captures, undefined);
          assert.equal(f.submissions, undefined);
        } else await assert.rejects(f.run(), /无法唯一确认/);
        assert.equal(f.execute.length, 0);
        assert.equal(f.reviews.length, 1);
      }
    }
  },
);
test(
  "browser loading after a click is observed before planning again without resending the click",
  windows,
  async (t) => {
    for (const app of ["chrome.exe", "msedge.exe"]) {
      const f = browserScenario(
        t,
        app,
        "电脑操作，点击下一页",
        ({ execute, observation }) =>
          !execute.length
            ? [{ id: "next", role: "Button", name: "下一页" }]
            : observation < 4
              ? [{ id: "busy", role: "Document", name: "正在加载…" }]
              : [{ id: "page", role: "Document", name: "第二页" }],
      );
      const submitted = [];
      f.deps.infer = async (_, params) => {
        const view = JSON.parse(params.text);
        submitted.push(view.elements[0][2]);
        return JSON.stringify(
          !f.execute.length
            ? { action: "click", node: 0 }
            : params.verification
              ? { status: "verified", evidence: "第二页可见" }
              : { action: "done", status: "completed", message: "已完成" },
        );
      };
      assert.match(await f.run(), /第二页可见/);
      assert.deepEqual(submitted, ["下一页", "第二页", "第二页"]);
      assert.equal(f.execute.length, 1);
      assert.equal(f.observation, 4);
      assert.ok(f.waits.reduce((a, b) => a + b, 0) < 1400);
    }
  },
);
test(
  "a slow results page can outlive the first second without another click",
  windows,
  async (t) => {
    for (const temporary of [
      [],
      [{ id: "busy", role: "StatusBar", name: "加载中..." }],
    ]) {
      const f = browserScenario(
        t,
        "chrome.exe",
        "电脑操作，点击下一页",
        ({ execute, waits }) =>
          !execute.length
            ? [{ id: "next", role: "Button", name: "下一页" }]
            : waits.reduce((a, b) => a + b, 0) < 1550
              ? temporary
              : [{ id: "ok", role: "Document", name: "搜索结果" }],
      );
      f.outputs.push(
        { action: "click", node: 0 },
        { action: "done", status: "completed", message: "已完成" },
        { status: "verified", evidence: "搜索结果可见" },
      );
      assert.match(await f.run(), /搜索结果可见/);
      assert.equal(f.execute.length, 1);
      assert.equal(f.submissions.length, 3);
      assert.ok(f.waits.reduce((a, b) => a + b, 0) < 3000);
    }
  },
);
test(
  "slow browser navigation has a hard limit and cannot outlive takeover, denial or cancellation",
  windows,
  async (t) => {
    for (const mode of ["busy", "aborted", "denied", "changed", "takeover"]) {
      const f = browserScenario(
        t,
        "msedge.exe",
        "电脑操作，点击下一页",
        ({ execute }) =>
          !execute.length
            ? [{ id: "next", role: "Button", name: "下一页" }]
            : [{ id: "status", role: "ProgressBar", name: "Loading..." }],
      );
      f.outputs.push({ action: "click", node: 0 });
      f.onDelay = () => {
        if (f.observation !== 2) return;
        if (mode === "aborted") f.life.abort();
        if (mode === "denied") f.denied = true;
        if (mode === "changed") f.selected = { ...f.selected, hwnd: 187n };
        if (mode === "takeover") f.takeover();
      };
      if (mode === "denied") {
        f.options.appGrants = {
          identify: (path) => ({ id: path }),
          allows: () => !f.denied,
        };
      }
      if (mode === "busy")
        await assert.rejects(f.run(), { code: "DSH_SKY_PAGE_LOADING" });
      else await assert.rejects(f.run());
      assert.equal(f.observation, mode === "busy" ? 6 : 2, mode);
      assert.ok(f.waits.reduce((a, b) => a + b, 0) < 3100);
      assert.equal(f.execute.length, 1);
      assert.equal(f.submissions.length, 1);
    }
  },
);
function pendingControls(t, rows) {
  const f = harness(t);
  f.options.text = "电脑操作，点击发送";
  f.outputs.push({ action: "click", node: 1 });
  const open = f.deps.window;
  f.deps.window = (...args) => {
    const win = open(...args);
    return {
      ...win,
      async observe(...params) {
        const screen = await win.observe(...params);
        if (!f.execute.length) return screen;
        const nodes = rows(f);
        if (!nodes.length && !params[2].allowEmpty)
          throw Error("此窗口没有可安全使用的辅助功能控件。");
        return { nodes };
      },
    };
  };
  return f;
}
test(
  "a temporary empty control tree after an approved click only rereads the same window",
  windows,
  async (t) => {
    const f = pendingControls(t, ({ observation }) =>
      observation < 4 ? [] : [{ id: "receipt", role: "Text", name: "已发送" }],
    );
    f.outputs.push(
      { action: "done", status: "completed", message: "已完成" },
      { status: "verified", evidence: "已显示发送回执" },
    );
    assert.match(await f.run(), /已显示发送回执/);
    assert.equal(f.observation, 4);
    assert.equal(f.execute.length, 1);
    assert.equal(f.reviews.length, 2);
    assert.equal(f.submissions.length, 3);
    assert.equal(f.captures, undefined);
  },
);
test(
  "post-action loading is bounded and cannot outlive the original grant or window",
  windows,
  async (t) => {
    for (const mode of [
      "busy",
      "cancel",
      "deny",
      "title",
      "takeover",
      "model",
    ]) {
      const f = pendingControls(t, () => [
        { id: "busy", role: "ProgressBar", name: "加载中…" },
      ]);
      f.deps.delay = async () => {
        if (f.observation !== 2) return;
        if (mode === "cancel") f.life.abort();
        if (mode === "deny") f.denied = true;
        if (mode === "title") f.selected = { ...example, title: "其他文档" };
        if (mode === "takeover") f.takeover();
        if (mode === "model") f.provider = "deepseek-official";
      };
      if (mode === "busy")
        await assert.rejects(f.run(), { code: "DSH_SKY_TASK_UNVERIFIED" });
      else await assert.rejects(f.run());
      assert.equal(f.observation, mode === "busy" ? 5 : 2, mode);
      assert.equal(f.execute.length, 1);
      assert.equal(f.reviews.length, 2);
      assert.equal(f.submissions.length, 1);
    }
  },
);
test(
  "a missing dispatch receipt cannot trigger even a read-only recovery",
  windows,
  async (t) => {
    const f = pendingControls(t, () => assert.fail("read after unknown input"));
    const open = f.deps.window;
    f.deps.window = (...args) => {
      const win = open(...args);
      return {
        ...win,
        async act(...params) {
          await win.act(...params);
          return {};
        },
      };
    };
    await assert.rejects(f.run(), /无法确认操作已投递/);
    assert.equal(f.observation, 1);
    assert.equal(f.execute.length, 1);
    assert.equal(f.reviews.length, 2);
    assert.equal(f.submissions.length, 1);
  },
);
test(
  "a browser scroll settles faster than navigation and keeps its only fresh dispatch",
  windows,
  async (t) => {
    for (const [app, goal, lines] of [
      ["chrome.exe", "向下滚动", -1],
      ["msedge.exe", "把当前网页往下滚动", -1],
      ["chrome.exe", "在 Chrome 中向上翻一页", 3],
      ["msedge.exe", "把 Edge 的网页往下翻一屏", -3],
    ]) {
      const f = browserScenario(t, app, goal, () => [
        { id: "doc", role: "Document", name: "结果", scrollable: true },
      ]);
      await f.run();
      assert.equal(f.execute.length, 1);
      assert.equal(f.execute[0].kind, "scroll");
      assert.equal(f.execute[0].lines, lines);
      assert.equal(f.observation, 2);
      assert.equal(f.submissions, undefined);
      assert.equal(f.waits.filter((ms) => ms >= 100).length, 1);
      assert.ok(f.waits.at(-1) < 200);
    }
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
    await assert.rejects(f.run(), { code: "DSH_SKY_TASK_UNVERIFIED" });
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
        else if (native)
          await assert.rejects(f.run(), { code: "DSH_SKY_TASK_UNVERIFIED" });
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
    f.outputs.push(done);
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
    f.outputs.push({
      action: "done",
      status: "completed",
      message: "已经全部完成",
    });
    assert.match(await f.run(), /尚未核实/);
    assert.equal(f.submissions.length, 1);
    assert.equal(f.submissions[0].navigation, undefined);
    assert.equal(f.submissions[0].visual, true);
    assert.equal(f.submissions[0].frames, 1);
  },
);
test(
  "completion requires a changed view and a strict read-only verdict, still bound to the window",
  windows,
  async (t) => {
    for (const mode of [
      "static",
      "blocked",
      "uncertain",
      "injected",
      "moved",
      "loading",
      "timeout",
    ]) {
      const f = harness(t);
      f.options.text = "电脑操作，点击搜索";
      const open = f.deps.window;
      let waits = 0;
      f.deps.delay = async (ms) => {
        if (ms >= 800) waits++;
      };
      f.located = { kind: "found", target: example, foreground: true };
      f.deps.window = (client, target) => {
        const view = open(client, target);
        return {
          ...view,
          async observe(...args) {
            const screen = await view.observe(...args);
            if (
              f.execute.length &&
              mode !== "static" &&
              (mode !== "loading" || waits)
            )
              screen.nodes[0].name = "搜索结果";
            return screen;
          },
        };
      };
      const stop = {
        action: "done",
        status: mode === "blocked" ? "blocked" : "completed",
        message: "模型声称成功",
      };
      const verdict = { status: "verified", evidence: "可见搜索结果" };
      f.outputs.push({ action: "click", node: 0 });
      if (mode === "loading") f.outputs.push({ action: "wait" });
      if (mode === "timeout")
        f.outputs.push(...Array(3).fill({ action: "wait" }));
      f.outputs.push(
        stop,
        mode === "injected"
          ? { ...verdict, action: "click", node: 1 }
          : mode === "uncertain"
            ? { status: "uncertain" }
            : verdict,
      );
      f.onModel = () => {
        if (mode === "moved" && f.submissions.length === 3)
          f.selected = { ...example, title: "unexpected" };
      };
      if (mode === "injected")
        await assert.rejects(f.run(), /核验回复格式无效/);
      else if (mode === "moved")
        await assert.rejects(f.run(), /前台应用或窗口已改变/);
      else if (mode === "blocked") assert.match(await f.run(), /受阻/);
      else if (mode === "loading") assert.match(await f.run(), /可见搜索结果/);
      else assert.match(await f.run(), /尚未核实/);
      assert.equal(f.execute.length, 1);
      if (mode === "static" || mode === "blocked")
        assert.equal(f.submissions.length, 2);
      if (mode === "timeout") assert.equal(waits, 2);
    }
  },
);
test(
  "an unchanged page cannot trigger duplicate autonomous clicks or typing after a wait",
  windows,
  async (t) => {
    for (const mode of ["click", "type"]) {
      const f = harness(t);
      f.options.text =
        mode === "type" ? "自主操控，搜索 Sky" : "自主操控，点击下一页";
      f.located = { kind: "found", target: example, foreground: true };
      const open = f.deps.window;
      f.deps.window = (client, target) => {
        const api = open(client, target);
        return {
          ...api,
          async observe(...args) {
            const snapshot = await api.observe(...args);
            if (mode !== "type")
              snapshot.nodes = [
                {
                  id: "fresh-" + f.observation,
                  role: "Button",
                  name: "下一页",
                },
                { id: "page", role: "Button", name: "第1页" },
              ];
            return snapshot;
          },
        };
      };
      const action =
        mode === "type"
          ? { action: "type", node: 0, text: "Sky" }
          : { action: "click", node: 0 };
      f.outputs.push(action, { action: "wait" }, action, {
        action: "done",
        status: "uncertain",
        message: "没有证据",
      });
      await assert.rejects(f.run(), /已阻止重复输入/);
      assert.equal(f.execute.length, 1);
      assert.equal(f.reviews.length, 1);
    }
  },
);
test(
  "autonomous planning detects a cycle at the same screen even when calls alternate or wait",
  windows,
  async (t) => {
    for (const progress of [false, true]) {
      const f = harness(t);
      f.options.text = "自主操控，点击下一页，再点击上一页，查看项目名";
      f.located = { kind: "found", target: example, foreground: true };
      const open = f.deps.window;
      f.deps.window = (client, target) => {
        const api = open(client, target);
        return {
          ...api,
          async observe(...args) {
            const snapshot = await api.observe(...args);
            snapshot.nodes = [
              "下一页",
              "上一页",
              progress && f.execute.length >= 2 ? "新项目" : "旧项目",
            ].map((name, i) => ({
              id: "fresh-" + f.observation + "-" + i,
              role: "Button",
              name,
            }));
            return snapshot;
          },
        };
      };
      f.outputs.push(
        { action: "click", node: 0 },
        { action: "click", node: 1 },
        { action: "wait" },
        { action: "click", node: 0 },
        { action: "done", status: "uncertain", message: "没有证据" },
      );
      const result = await f.run();
      assert.equal(f.execute.length, progress ? 3 : 2);
      if (!progress) assert.match(result, /重复操作/);
      assert.equal(f.reviews.length, 1);
    }
  },
);
function formPair(t, autonomous) {
  const f = crossApp(t);
  f.options.text =
    (autonomous ? "自主操控，" : "") +
    "把 Example.exe 里的项目名、项目编号分别填入记事本的同名字段";
  f.vision = true;
  f.reads = 0;
  f.values = ["", ""];
  const labels = ["项目名", "项目编号"];
  const open = f.deps.window;
  f.deps.infer = () => assert.fail("named form fields must stay local");
  f.deps.window = (client, target) => {
    const api = open(client, target);
    let focus = 0;
    const expected = () =>
      labels.map((name, i) => ({ name, text: f.values[i] }));
    return {
      async observe(signal, title, options) {
        await api.observe(signal, title, options);
        if (target === example) {
          assert.deepEqual(options.sourceFields, labels);
          f.reads++;
          return {
            nodes: [
              {
                id: "a",
                role: "Text",
                name: "项目编号: " + (f.code?.(f.reads) ?? "P-42"),
              },
              { id: "b", role: "Text", name: "项目名：Atlas" },
            ],
          };
        }
        assert.deepEqual(options.form, expected());
        return {
          nodes: labels.map((name, i) => ({
            id:
              f.replaced && focus === 1 && i === 1 ? "replacement" : String(i),
            name,
            role: "Edit",
            focused: i === focus,
            typeable: i === focus && !f.values[i],
          })),
        };
      },
      async act(action, signal, { form }) {
        assert.deepEqual(form, expected());
        const result = await api.act(action, signal);
        if (action.kind === "click") {
          if (!f.ignoreFocus) focus = Number(action.id);
        } else {
          assert.equal(action.id, String(focus));
          f.values[focus] = action.text;
        }
        return result;
      },
    };
  };
  return f;
}

test(
  "a local form transfer reads twice and checks each reviewed write",
  windows,
  async (t) => {
    for (const autonomous of [false, true]) {
      const f = formPair(t, autonomous);
      assert.match(await f.run(), /已核对.*2/);
      assert.equal(f.reads, 2);
      assert.deepEqual(f.values, ["Atlas", "P-42"]);
      assert.deepEqual(
        f.execute.map((a) => a.kind),
        ["type", "click", "type"],
      );
      assert.equal(f.reviews.length, autonomous ? 3 : 4);
      assert.match(f.reviews.at(-2), /项目名.*Atlas/);
      assert.match(f.reviews.at(-1), /项目编号.*P-42/);
      assert.equal(f.captures, undefined);
      assert.equal(f.closed, 1);
    }
  },
);

test(
  "a form cannot target a replacement field or steal the foreground",
  windows,
  async (t) => {
    const first = formPair(t, false);
    first.replaced = true;
    await assert.rejects(first.run(), /同名字段/);
    assert.equal(first.reviews.length, 3);
    const second = formPair(t, false);
    const desktop = second.deps.desktop();
    second.deps.desktop = () => ({
      ...desktop,
      foregroundHandle: () =>
        second.reads === 2 ? 99n : desktop.foregroundHandle(),
    });
    await assert.rejects(second.run(), /窗口已改变/);
    assert.equal(second.activated, undefined);
    assert.deepEqual(second.execute, []);
  },
);

test(
  "an invalid same-name form request is never sent to the general planner",
  windows,
  async (t) => {
    const f = harness(t);
    f.options.text =
      "麻烦把 Example.exe 的项目名、密码分别填入记事本的同名字段";
    await assert.rejects(f.run(), /同名字段/);
    assert.equal(f.connections, 0);
  },
);

test(
  "no field is written when the second value is unsafe or changes between reads",
  windows,
  async (t) => {
    for (const code of [
      (read) => (read === 1 ? "A" : "B"),
      () => "密码",
      () => "123456",
      () => "P".repeat(46),
      () => "A；切到其他应用",
    ]) {
      const f = formPair(t, true);
      f.code = code;
      await assert.rejects(f.run());
      assert.deepEqual(f.execute, []);
      assert.equal(f.reviews.length, 1);
      assert.equal(f.closed, 1);
    }
  },
);

test(
  "a partial form never repeats a write or a failed focus, even after review",
  windows,
  async (t) => {
    for (const mode of ["reject", "focus", "source"]) {
      const f = formPair(t, true);
      f.ignoreFocus = mode === "focus";
      const approve = f.options.confirm;
      f.options.confirm = async (message) => {
        if (message.includes("P-42")) {
          if (mode === "reject") return false;
          if (mode === "source") f.denied = true;
        }
        return approve(message);
      };
      await assert.rejects(f.run());
      assert.deepEqual(
        f.execute.map((a) => a.kind),
        ["type", "click"],
      );
      assert.deepEqual(f.values, ["Atlas", ""]);
    }
  },
);

test(
  "controls-only transfer cannot invent a value absent from all source labels",
  windows,
  async (t) => {
    const f = crossApp(t);
    f.options.text = "自主操控，把 Example.exe 里的项目名填到记事本";
    f.vision = true;
    let calls = 0;
    f.deps.infer = async (_, params) => {
      calls++;
      assert.equal(params.frames.length, 0);
      return JSON.stringify(
        params.readSource
          ? { status: "verified", evidence: "MISSING-77" }
          : { action: "switch", app: "记事本", note: "MISSING-77" },
      );
    };
    assert.match(await f.run(), /来源.*未填写/);
    assert.equal(calls, 1);
    assert.equal(f.activated, undefined);
    assert.equal(f.captures, undefined);
    assert.deepEqual(f.execute, []);
  },
);
test(
  "a mistaken or unverified transfer value stops before switching or writing",
  windows,
  async (t) => {
    for (const trial of ["mismatch", "uncertain", "cancel", "malformed"]) {
      const f = crossApp(t);
      f.options.text =
        "自主操控，把 Example.exe 里蓝色卡片上的项目名填进记事本";
      f.vision = true;
      f.options.confirm = async () => "visual";
      let reads = 0;
      f.deps.infer = async (_, params) => {
        if (!params.readSource)
          return JSON.stringify({
            action: "switch",
            app: "记事本",
            note: "WRONG-88",
          });
        reads++;
        assert.equal(params.verification, true);
        assert.equal(params.frames[0].data, "synthetic-1");
        assert.deepEqual(Object.keys(JSON.parse(params.text)).sort(), [
          "app",
          "elements",
          "goal",
        ]);
        assert.ok(!params.text.includes("WRONG-88"));
        if (trial === "cancel") f.life.abort();
        if (trial === "malformed") return '{"action":"click","node":0}';
        if (trial === "uncertain") return '{"status":"uncertain"}';
        return JSON.stringify({
          status: "verified",
          evidence: trial === "cancel" ? "WRONG-88" : "RIGHT-99",
        });
      };
      if (trial === "cancel" || trial === "malformed")
        await assert.rejects(f.run());
      else assert.match(await f.run(), /来源.*未填写/);
      assert.equal(reads, 1, trial);
      assert.equal(f.activated, undefined);
      assert.deepEqual(f.execute, []);
    }
  },
);
test(
  "a direct transfer cannot leave the destination or substitute a different value",
  windows,
  async (t) => {
    for (const proposal of [
      { action: "switch", app: "Example.exe" },
      { action: "type", node: 0, text: "WRONG-12" },
    ]) {
      const f = crossApp(t);
      f.options.text =
        "请你自主操控。先看看 Example.exe 蓝色卡片上的项目名，再把它填到记事本的项目名称框";
      f.vision = true;
      f.options.confirm = async (_, options) => {
        assert.equal(options.offerVisual, true);
        return "visual";
      };
      const open = f.deps.window;
      f.deps.window = (client, target) => {
        const view = open(client, target);
        return {
          ...view,
          async observe(...args) {
            const screen = await view.observe(...args);
            if (target.app === "Notepad.exe")
              screen.nodes = [
                {
                  id: "project",
                  name: "Project name",
                  role: "Edit",
                  focused: true,
                  typeable: true,
                },
              ];
            return screen;
          },
        };
      };
      f.deps.infer = async (_, params) => {
        if (params.readSource)
          return JSON.stringify({ status: "verified", evidence: "MINT-17" });
        if (!f.activated)
          return JSON.stringify({
            action: "switch",
            app: "记事本",
            note: "MINT-17",
          });
        assert.equal(params.transferStep, "fill");
        return JSON.stringify(proposal);
      };
      assert.match(await f.run(), /跨窗填写不符/);
      assert.equal(f.activated.app, "Notepad.exe");
      assert.deepEqual(f.execute, []);
    }
  },
);
test(
  "autonomous control shows the entire task and both executables once before accessing either app",
  windows,
  async (t) => {
    const f = crossApp(t);
    const goal = "把 Example.exe 里蓝色卡片上的项目名填进记事本";
    f.options.text = "自主操控，" + goal;
    f.vision = true;
    f.options.confirm = async (message, options) => {
      f.reviews.push(message);
      assert.equal(f.observation, 0);
      assert.equal(f.activated, undefined);
      assert.equal(options.offerVisual, true);
      assert.equal(options.rememberApp, undefined);
      assert.ok(message.includes(goal));
      assert.match(message, /Example.exe.*Notepad.exe/i);
      return "visual";
    };
    const open = f.deps.window;
    f.deps.window = (client, target, options) => {
      assert.equal(options.autonomous, true);
      const view = open(client, target);
      return {
        ...view,
        async observe(...args) {
          const result = await view.observe(...args);
          if (target.app === "Notepad.exe")
            result.nodes = [
              {
                id: "project",
                name: "Project name",
                role: "Edit",
                focused: true,
                typeable: !f.execute.length,
              },
            ];
          return result;
        },
      };
    };
    f.deps.infer = async (_, params) => {
      const data = JSON.parse(params.text);
      assert.equal(data.goal, goal);
      assert.equal(params.frames.length, 1);
      assert.equal(
        params.transferStep,
        params.verification || data.app === "Example.exe"
          ? undefined
          : f.execute.length
            ? "inspect"
            : "fill",
      );
      if (params.readSource) {
        assert.equal(f.activated, undefined);
        assert.equal(params.frames[0].data, "synthetic-1");
        return JSON.stringify({ status: "verified", evidence: "MAPLE-77" });
      }
      if (params.verification) {
        assert.equal(params.sourceFrame?.data, "synthetic-1");
        assert.equal(params.frames[0].data, "synthetic-3");
        assert.equal(data.note, undefined);
      } else assert.equal(params.sourceFrame, undefined);
      if (data.app === "Example.exe")
        return JSON.stringify({
          action: "switch",
          app: "记事本",
          note: "MAPLE-77",
        });
      if (!params.verification) assert.equal(data.note, "MAPLE-77");
      if (!f.execute.length)
        return JSON.stringify({ action: "type", node: 0, text: data.note });
      return JSON.stringify(
        params.verification
          ? { status: "verified", evidence: "表单显示项目名" }
          : { action: "done", status: "completed", message: "已完成" },
      );
    };
    assert.match(await f.run(), /表单显示项目名/);
    assert.equal(f.reviews.length, 1);
    assert.equal(f.execute.length, 1);
    assert.equal(f.execute[0].text, "MAPLE-77");
  },
);
test(
  "a revoked source blocks a pending write as well as subsequent verification",
  windows,
  async (t) => {
    for (const stage of ["beforeWrite", "beforeVerification"]) {
      const f = crossApp(t);
      f.options.text =
        "自主操控，把 Example.exe 里蓝色卡片上的项目名填进记事本";
      f.vision = true;
      let revoked = false;
      f.options.appGrants = {
        identify: (path) => ({ id: path }),
        allows: ({ id }) => !(revoked && id === example.path),
      };
      f.options.confirm = async (_, options) =>
        options.offerVisual ? "visual" : assert.fail("unexpected review");
      const open = f.deps.window;
      f.deps.window = (client, target) => {
        const view = open(client, target);
        return {
          ...view,
          async observe(...args) {
            const snapshot = await view.observe(...args);
            if (target.app === "Notepad.exe")
              snapshot.nodes = [
                {
                  id: "project",
                  name: "Project name",
                  role: "Edit",
                  focused: true,
                  typeable: !f.execute.length,
                },
              ];
            return snapshot;
          },
        };
      };
      f.deps.infer = async (_, params) => {
        if (params.readSource)
          return JSON.stringify({ status: "verified", evidence: "MAPLE-77" });
        if (params.verification) {
          assert.ok(params.sourceFrame);
          revoked = true;
          await params.beforeSubmit();
          assert.fail("source should not be sent");
        }
        if (f.execute.length)
          return JSON.stringify({
            action: "done",
            status: "completed",
            message: "ok",
          });
        if (f.activated && stage === "beforeWrite") revoked = true;
        return JSON.stringify(
          f.activated
            ? { action: "type", node: 0, text: "MAPLE-77" }
            : { action: "switch", app: "记事本", note: "MAPLE-77" },
        );
      };
      await assert.rejects(f.run(), /变化|改变|更改|不一致/);
      assert.equal(revoked, true);
      assert.equal(f.execute.length, stage === "beforeWrite" ? 0 : 1);
    }
  },
);
test(
  "autonomous tasks bind the reviewed windows and do not rely on permanent grants",
  windows,
  async (t) => {
    for (const mode of [
      "reject",
      "abort",
      "takeover",
      "swapped",
      "newTitle",
      "blocked",
      "changed",
      "long",
      "missing",
      "two",
    ]) {
      const f = crossApp(t);
      f.options.text =
        "自主操控，把 Example.exe 里蓝色卡片上的项目名填进记事本";
      if (mode === "long") f.options.text += "甲".repeat(130);
      let altered = false;
      const desktop = f.deps.desktop();
      f.deps.desktop = () => ({
        ...desktop,
        locate(text, name) {
          const found = desktop.locate(text, name);
          if (name === "记事本") {
            if (["missing", "two"].includes(mode))
              return {
                kind: "manual",
                reason: mode === "missing" ? "missing" : "ambiguous",
              };
            if (altered && mode === "swapped")
              found.target = { ...found.target, hwnd: 5n };
            if (altered && mode === "newTitle")
              found.target = { ...found.target, title: "another document" };
          }
          return found;
        },
      });
      f.options.appGrants = {
        identify: (path) => ({
          path,
          id: mode === "changed" && altered ? "new" : "old",
        }),
        allows: () => true,
        remember: () => assert.fail("must not store task consent"),
      };
      f.options.confirm = async (message) => {
        f.reviews.push(message);
        altered = true;
        if (mode === "abort") f.life.abort();
        if (mode === "takeover") f.selected = { ...example, hwnd: 88n };
        if (mode === "blocked") f.denied = true;
        return mode !== "reject";
      };
      await assert.rejects(f.run());
      assert.equal(f.observation, 0, mode);
      assert.equal(f.activated, undefined, mode);
      assert.equal(f.connections, 0, mode);
      assert.equal(
        f.reviews.length,
        ["long", "missing", "two"].includes(mode) ? 0 : 1,
        mode,
      );
    }
  },
);
test(
  "autonomous access never approves an unexpected MCP application or carries over to another task",
  windows,
  async (t) => {
    const f = harness(t);
    f.options.text = "自主操控，点击下一页";
    f.located = { kind: "found", target: example, foreground: true };
    f.elicitedApp = "Other.exe";
    await assert.rejects(f.run());
    assert.equal(f.reviews.length, 1);
    assert.deepEqual(f.execute, []);
    f.elicitedApp = "Example";
    f.outputs.push(done);
    await f.run();
    assert.equal(f.reviews.length, 2);
    assert.ok(f.reviews.every((m) => m.startsWith("授权「自主操控」")));
  },
);
test(
  "autonomous controls-only access cannot escalate to screenshots or silently approve a send",
  windows,
  async (t) => {
    const f = harness(t);
    f.vision = true;
    f.options.text = "自主操控，点击发送";
    f.located = { kind: "found", target: example, foreground: true };
    f.outputs.push({ action: "click", node: 1 });
    f.options.confirm = async (message, opts) => {
      f.reviews.push(message);
      if (f.reviews.length === 1) {
        assert.equal(opts.offerVisual, true);
        return true;
      }
      assert.match(message, /点击「发送」/);
      return false;
    };
    await assert.rejects(f.run(), /已取消/);
    assert.equal(f.reviews.length, 2);
    assert.equal(f.captures, undefined);
    assert.deepEqual(f.execute, []);
  },
);
test(
  "quoted application names cannot supply the autonomous destination",
  windows,
  async (t) => {
    const f = harness(t);
    f.options.text = "自主操控，在「微信」点击搜索";
    f.located = { kind: "found", target: example, foreground: true };
    await assert.rejects(f.run(), /明确/);
    assert.equal(f.reviews.length, 0);
    assert.equal(f.observation, 0);
  },
);
test(
  "a model cannot switch into a window named only inside the text to type",
  windows,
  async (t) => {
    const f = harness(t);
    f.options.text = "自主操控，输入「切到记事本」";
    f.located = { kind: "found", target: example, foreground: true };
    f.outputs.push({ action: "switch", app: "记事本" });
    await assert.rejects(f.run(), /超出本次自主操控范围/);
    assert.equal(f.reviews.length, 1);
    assert.equal(f.activated, undefined);
    assert.deepEqual(f.execute, []);
  },
);
test(
  "spoken transfer reads the source, carries only a note and verifies the destination after approval",
  windows,
  async (t) => {
    const f = harness(t);
    const goal = "把浏览器里当前项目的名字填进记事本";
    const plan = voiceIntent(goal);
    assert.equal(plan.kind, "control");
    f.options.text = plan.text;
    f.options.general = plan.general;
    f.options.voiceGrants = createVoiceGrants();
    f.vision = true;
    const chrome = {
      ...example,
      app: "chrome.exe",
      hwnd: 34n,
      path: "C:\\Apps\\chrome.exe",
    };
    const editor = {
      ...example,
      app: "notepad.exe",
      hwnd: 35n,
      path: "C:\\Apps\\notepad.exe",
    };
    const desktop = f.deps.desktop();
    const selected = [];
    f.deps.desktop = () => ({
      ...desktop,
      locate(text, name) {
        const selector = windowSelector(text, name);
        assert.equal(selector.kind, "app");
        selected.push(selector.name);
        const target = selector.name === "浏览器" ? chrome : editor;
        return { kind: "found", target, foreground: f.selected === target };
      },
    });
    f.options.confirm = async (msg, opts) => {
      f.reviews.push(msg);
      return opts?.offerVisual ? "visual" : true;
    };
    const open = f.deps.window;
    f.deps.window = (client, target) => {
      const view = open(client, target);
      return {
        ...view,
        async observe(...args) {
          const screen = await view.observe(...args);
          if (target === chrome) screen.nodes[0].name = "Sky sample";
          else
            screen.nodes = [
              {
                id: "doc",
                role: "Edit",
                name: "正文",
                focused: true,
                typeable: !f.execute.length,
              },
            ];
          return screen;
        },
      };
    };
    const calls = [];
    f.deps.infer = async (_, params) => {
      await params.beforeSubmit();
      const input = JSON.parse(params.text);
      assert.equal(input.goal, goal);
      assert.equal(params.frames.length, 1);
      calls.push([input.app, params.frames[0].data, !!params.verification]);
      if (calls.length === 1) {
        assert.equal(input.note, undefined);
        assert.equal(input.elements[0][2], "Sky sample");
        return JSON.stringify({
          action: "switch",
          app: "记事本",
          note: "Sky sample",
        });
      }
      assert.equal(input.note, "Sky sample");
      assert.equal(input.elements[0][2], "正文");
      if (calls.length === 2)
        return JSON.stringify({ action: "type", node: 0, text: input.note });
      assert.equal(input.changed, true);
      assert.equal(input.steps.length, 2);
      return params.verification
        ? JSON.stringify({
            status: "verified",
            evidence: "记事本正文中可见项目名",
          })
        : JSON.stringify({
            action: "done",
            status: "completed",
            message: "规划器的自述",
          });
    };
    const answer = await f.run();
    assert.match(answer, /记事本正文中可见项目名/);
    assert.doesNotMatch(answer, /规划器的自述/);
    assert.deepEqual(selected, ["浏览器", "记事本"]);
    assert.equal(f.manual, undefined);
    assert.equal(f.reviews.length, 3);
    assert.match(f.reviews[2], /正文.*Sky sample/);
    assert.deepEqual(f.execute, [
      { kind: "type", id: "doc", text: "Sky sample", app: "notepad.exe" },
    ]);
    assert.deepEqual(calls, [
      ["chrome.exe", "synthetic-1", false],
      ["notepad.exe", "synthetic-2", false],
      ["notepad.exe", "synthetic-3", false],
      ["notepad.exe", "synthetic-3", true],
    ]);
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
    f.outputs.push(done);
    assert.match(await f.run(), /尚未核实/);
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
        done,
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
  premature = { action: "done", message: "已完成" },
  done = { action: "done", status: "uncertain", message: "请核对结果" };
test(
  "a planned Chrome search uses a focused controls-only read, then resumes visual planning",
  windows,
  async (t) => {
    for (const change of [
      "none",
      "different text",
      "different field",
      "same view",
    ]) {
      const f = voiceWindow(t);
      f.selected = {
        ...f.selected,
        app: "chrome.exe",
        path: "C:\\Apps\\chrome.exe",
      };
      f.vision = true;
      f.options.text = "在 Chrome 搜索 DSH-Sky，然后切到记事本输入项目名";
      f.options.confirm = async (msg, opts) => {
        f.reviews.push(msg);
        return opts?.offerVisual ? "visual" : true;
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
          async observe(signal, title, flags) {
            const screen = await view.observe(signal, title, flags);
            if (flags.visual && change === "same view") {
              screen.nodes = [
                {
                  ...search,
                  focused: true,
                  typeable: false,
                  box: [30, 40, 60, 22],
                },
              ];
            } else if (!flags.visual && flags.useNative()) {
              screen.nodes = [{ ...search, focused: true, typeable: true }];
              if (change === "different field")
                screen.nodes.push({
                  id: "other",
                  name: "正文",
                  role: "Edit",
                  focused: true,
                  typeable: true,
                });
            }
            return screen;
          },
          nativeCenter: (a) =>
            a.id === search.id ? { x: 51, y: 65 } : undefined,
          async act(a, signal, opts) {
            assert.equal(a.kind, "type");
            await client.beforeRun();
            return opts.nativeAction(search);
          },
        };
      };
      f.outputs.push(
        {
          action: "type",
          node: change === "different field" ? 1 : 0,
          text: change === "different text" ? "other" : "DSH-Sky",
        },
        change === "same view"
          ? { action: "done", status: "completed", message: "已完成" }
          : done,
      );
      const allowed = change === "none" || change === "same view";
      if (allowed) {
        await assert.rejects(f.run(), { code: "DSH_SKY_TASK_UNVERIFIED" });
        assert.deepEqual(
          f.submissions.map((s) => s.frames),
          [0, 1],
        );
        assert.equal(writes[0].text, "DSH-Sky");
        assert.match(f.reviews[1], /搜索.*DSH-Sky/);
      } else await assert.rejects(f.run());
      assert.equal(writes.length, allowed ? 1 : 0);
      assert.deepEqual(f.execute, []);
    }
  },
);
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
