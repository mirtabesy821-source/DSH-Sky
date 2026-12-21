const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const {
  createCuaWindow,
  validateControlFrame,
} = require("../plugins/dsh-sky/cua-window.mjs");
const { crc32, deflateSync } = require("node:zlib");

// Generate grayscale pixels in memory. No real window or capture API.
function png(width = 300, height = 180, shade = 0) {
  const chunk = (name, bytes) => {
    const out = Buffer.alloc(12 + bytes.length);
    out.writeUInt32BE(bytes.length);
    out.write(name, 4);
    bytes.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const pixels = Buffer.alloc((width + 1) * height);
  for (let row = 0; row < height; row++) {
    const start = row * (width + 1) + 1;
    pixels.fill(shade, start, start + width);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}
const screenshot = {
  attachmentId: "sha256:" + "a".repeat(64),
  width: 300,
  height: 180,
  path: "private",
};
const frame = {
  width: 300,
  height: 180,
  at: 0,
  mediaType: "image/png",
  data: png(),
};
const point = { kind: "point", x: 123, y: 405 };
const visual = { visual: true };

const target = {
  app: "Example.exe",
  path: "C:\\Program Files\\Example\\Example.exe",
  title: "示例窗口",
  pid: 501,
};

// Synthetic controls rendered like CuaProtocol.AccessibilityText.Format on
// Windows 0.3.0-rc.4. No windows, input or user data are involved.
const button =
  '- [1/2/-3] Button "选项" patterns=["Invoke"] bounds=[2,3,12,14]';
const edit =
  '- [2/1] Edit focused valueWritable=true "搜索" = "" patterns=["Text", "Value"] bounds=[2,7,100,40]';
const list = '- [2/2] List "结果" patterns=["Scroll"] bounds=[0,60,120,80]';
const signal = new AbortController().signal;

function fixture(targetApp = target) {
  const target = targetApp;
  const state = {
    reads: { capabilities: 0, find: 0, list: 0, open: 0, windows: 0, tree: 0 },
    captures: 0,
    shot: { ...screenshot },
    image: { type: "image", mimeType: frame.mediaType, data: frame.data },
    calls: [],
    commands: [],
    rows: [button, edit, list],
    apps: [{ id: target.path, identity: null, isRunning: true }],
    windows: [
      {
        windowId: "123",
        title: target.title,
        bounds: { x: 0, y: 0, width: 300, height: 180 },
        isOnScreen: true,
        onCurrentSpace: null,
      },
    ],
    capabilities: {
      platform: "windows",
      sessionLocked: false,
      coordinateSpace: "screenshot-pixels",
      permissions: { accessibility: true, screenRecording: true },
    },
    result: { dispatched: true },
  };
  const dispatch = (...args) => {
    state.calls.push(args);
    return state.result;
  };
  const window = {
    windowId: "123",
    async getScreenshot() {
      state.captures++;
      return state.shot;
    },
    async getAccessibilityTree(options) {
      state.reads.tree++;
      assert.equal(options.details, true);
      assert.equal(options.showDiff, false);
      return state.rows.join("\n");
    },
    async click(...args) {
      return dispatch("click", ...args);
    },
    async performAction(...args) {
      return dispatch("performAction", ...args);
    },
    async listActions(id) {
      return id === "2/2" ? ["Scroll.ScrollVertical"] : ["Value.SetValue"];
    },
  };
  const cua = {
    async getCapabilities() {
      state.reads.capabilities++;
      return state.capabilities;
    },
    async findApps(path) {
      state.reads.find++;
      assert.equal(path, target.path);
      return state.apps;
    },
    async listApps() {
      state.reads.list++;
      return state.apps;
    },
    async getApp(id) {
      state.reads.open++;
      assert.equal(id, target.path);
      return (state.bound = {
        appHandle: "test-process-" + state.reads.open,
        async getWindows() {
          state.reads.windows++;
          if (state.revoked) throw Error("APP_ACCESS_REVOKED");
          // A native app handle cannot enumerate the windows of an exited
          // or replaced process. This is separate from the discovery API.
          if (
            !state.apps.some(
              (a) =>
                a.id === id &&
                a.isRunning &&
                (a.pid === undefined || a.pid === target.pid),
            )
          )
            return [];
          return state.windows;
        },
        async getWindow(windowId) {
          assert.equal(windowId, "123");
          return window;
        },
      });
    },
  };
  let realm = vm.createContext({ cua });
  const mcp = {
    reset() {
      realm = vm.createContext({ cua });
    },
    async run(code, cancel) {
      cancel.throwIfAborted();
      state.commands.push(code);
      const blocks = [];
      const inspect = (value) =>
        blocks.push(
          value === state.shot
            ? state.image
            : { type: "text", text: value + "\n" },
        );
      realm.inspect = inspect;
      await vm.runInContext("(async () => {\n" + code + "\n})()", realm);
      blocks.push({
        type: "text",
        text: "File sandbox enforcement is partial on this host.",
      });
      state.blocks = blocks;
      return blocks;
    },
  };
  return { state, window, cua, mcp, client: createCuaWindow(mcp, target) };
}

test(
  "a pixel-only change reaches planning and read-only verification through the CUA and model adapters",
  { skip: process.platform !== "win32" },
  async () => {
    const { runControl } = require("../plugins/dsh-sky/control.mjs");
    const { createBackend } = require("../plugins/dsh-sky/backend.mjs");
    const { infer, resolveModel } = require("../plugins/dsh-sky/inference.mjs");
    const selected = {
      ...target,
      hwnd: 42n,
      started: 1n,
      tid: 2,
      x: 0,
      y: 0,
      width: 300,
      height: 180,
    };
    const { state, mcp } = fixture(selected);
    state.rows = [button];
    const light = png(300, 180, 255);
    const images = [];
    const services = {
      agentDefaultModel: {
        currentSelection: () => ({
          provider: "deepseek-account",
          model: "fixture",
        }),
      },
      cuaAccess: {
        applications: async () => ({
          persistentAvailable: true,
          allowedApps: [],
          blockedApps: [],
        }),
      },
      deepseekAuth: { candidates: () => [{ configured: async () => true }] },
      attachments: {
        async admitPromptContent(content) {
          const [image] = content.filter((c) => c.type === "image");
          images.push(image.data);
          return content;
        },
      },
      llm: {
        resolveModelInfo: async () => ({ inputModalities: ["text", "image"] }),
        prepareCall: async (config) => ({
          config,
          inputModalities: ["text", "image"],
          async *stream({ messages, system }) {
            const content = messages.at(-1).content;
            const context = JSON.parse(
              content.find((c) => c.type === "text").text,
            );
            assert.equal(context.elements[0][2], "选项");
            assert.equal(
              context.changed,
              images.length === 1 ? undefined : true,
            );
            assert.equal(content.filter((c) => c.type === "image").length, 1);
            const verify = system.includes("只读核验员");
            assert.equal(verify, images.length === 3);
            const reply = verify
              ? { status: "verified", evidence: "背景变亮" }
              : images.length === 1
                ? { action: "click", node: 0 }
                : { action: "done", status: "completed", message: "规划完成" };
            yield { type: "text-delta", index: 1, text: JSON.stringify(reply) };
            yield { type: "finish", reason: { kind: "stop" } };
          },
        }),
      },
    };
    const result = await runControl(
      { get: (key) => services[key] },
      {
        text: "点击左上角的选项按钮让背景变亮",
        signal,
        caption: () => {},
        confirm: async (_, opts) => (opts.offerVisual ? "visual" : true),
      },
      {
        resolve: resolveModel,
        infer,
        window: createCuaWindow,
        desktop: () => ({
          current: () => selected,
          locate: () => ({ kind: "found", target: selected, foreground: true }),
        }),
        backend(options) {
          const rust = createBackend(options);
          return {
            ...rust,
            request: async (data) =>
              ["arm", "pause", "check"].includes(data.op)
                ? { kind: "guarding" }
                : rust.request(data),
          };
        },
        mcp({ confirm, beforeRun }) {
          let granted = false;
          return {
            ready: async () => {},
            close: async () => {},
            async run(code, signal) {
              await beforeRun();
              if (!granted) granted = await confirm("Example", target.app);
              const result = await mcp.run(code, signal);
              if (state.calls.length) {
                state.shot.attachmentId = "sha256:" + "b".repeat(64);
                state.image.data = light;
              }
              return result;
            },
          };
        },
        delay: async () => {},
      },
    );
    assert.match(result, /背景变亮/);
    assert.deepEqual(images, [frame.data, light, light]);
    assert.equal(state.calls.length, 1);
  },
);

test("an autonomous task rejects a same-title replacement before reading UIA or pixels", async () => {
  for (const options of [{}, visual]) {
    const selected = { ...target, hwnd: 42n };
    const { state, mcp } = fixture(selected);
    const client = createCuaWindow(mcp, selected, { autonomous: true });
    await assert.rejects(client.observe(signal, target.title, options), /变化/);
    assert.equal(state.reads.tree, 0);
    assert.equal(state.captures, 0);
    assert.deepEqual(state.calls, []);
  }
});

test("autonomous windows require a valid native handle before any MCP request", () => {
  const { state, mcp } = fixture();
  for (const hwnd of [undefined, null, 0n, -1n, 123, "123"])
    assert.throws(() =>
      createCuaWindow(mcp, { ...target, hwnd }, { autonomous: true }),
    );
  assert.throws(() => createCuaWindow(mcp, target, { autonomous: 0 }));
  assert.deepEqual(state.commands, []);
});

test("autonomous observations and dispatch retain the approved non-browser HWND", async () => {
  const selected = { ...target, hwnd: 123n };
  const { state, mcp } = fixture(selected);
  const client = createCuaWindow(mcp, selected, { autonomous: true });
  const result = await client.observe(signal, target.title, visual);
  assert.equal(result.frame.data, frame.data);
  state.windows[0].windowId = "456";
  await assert.rejects(
    client.act({ kind: "click", id: "1/2/-3" }, signal),
    /变化/,
  );
  assert.equal(state.reads.tree, 1);
  assert.deepEqual(state.calls, []);
});

test("a conflicting HWND in a returned observation never reaches the autonomous planner", async () => {
  const selected = { ...target, hwnd: 123n };
  const { mcp } = fixture(selected);
  const run = mcp.run;
  mcp.run = async (...args) => {
    const blocks = await run(...args);
    blocks[0].text = blocks[0].text.replace('"123"', '"456"');
    return blocks;
  };
  const client = createCuaWindow(mcp, selected, { autonomous: true });
  await assert.rejects(client.observe(signal), /变化/);
});

test("monitored observations pin the native HWND before reading controls or pixels", async () => {
  for (const options of [{ monitor: true }, { monitor: true, ...visual }]) {
    for (const hwnd of [undefined, 42n]) {
      const { client, state } = fixture({ ...target, hwnd });
      await assert.rejects(client.observe(signal, target.title, options));
      assert.equal(state.reads.tree, 0);
      assert.equal(state.captures, 0);
      if (!hwnd) assert.equal(state.commands.length, 0);
    }
    const { client, state, mcp } = fixture({ ...target, hwnd: 123n });
    const run = mcp.run;
    mcp.run = async (...args) => {
      const blocks = await run(...args);
      blocks[0].text = blocks[0].text.replace('"123"', '"456"');
      return blocks;
    };
    await assert.rejects(client.observe(signal, target.title, options), /变化/);
    await assert.rejects(client.act({ kind: "click", id: "1/2/-3" }, signal));
    assert.deepEqual(state.calls, []);
  }
});

test("monitor keys detect exact movement even when model boxes and pixels agree", async () => {
  for (const options of [{}, visual]) {
    const { client, state } = fixture({ ...target, hwnd: 123n });
    state.windows[0].bounds = { x: 0, y: 0, width: 3000, height: 1800 };
    const normal = await client.observe(signal, target.title, options);
    assert.ok(!("layoutKey" in normal));
    const read = () =>
      client.observe(signal, target.title, { ...options, monitor: true });
    const first = await read();
    assert.match(first.layoutKey, /^[a-f0-9]{64}$/);
    assert.equal((await read()).layoutKey, first.layoutKey);
    assert.deepEqual(first.nodes, normal.nodes);
    state.rows[0] = button.replace("[2,3,", "[3,3,");
    const moved = await read();
    assert.deepEqual(moved.nodes, first.nodes);
    assert.deepEqual(moved.frame, first.frame);
    assert.notEqual(moved.layoutKey, first.layoutKey);
    assert.equal(state.captures, options.visual ? 4 : 0);
    assert.deepEqual(state.calls, []);
  }
});

test("monitor keys include the window binding even for an empty tree", async () => {
  async function read(x) {
    const { client, state } = fixture({ ...target, hwnd: 123n });
    state.windows[0].bounds.x = x;
    state.rows = [];
    return client.observe(signal, target.title, {
      monitor: true,
      allowEmpty: true,
    });
  }
  assert.notEqual((await read(0)).layoutKey, (await read(1)).layoutKey);
  const { client, state } = fixture({ ...target, hwnd: 123n });
  await assert.rejects(
    client.observe(signal, target.title, { monitor: "true" }),
  );
  assert.equal(state.commands.length, 0);
});

test("explicit control states are separate from nodes and never inferred from values or labels", async () => {
  const { client, state } = fixture();
  state.rows = [
    '- [1/1] CheckBox toggleState=Off "通知" patterns=["Toggle"] bounds=[2,3,12,14]',
    '- [1/2] ListItem selected=true "深色" bounds=[2,20,12,14]',
    '- [1/3] ComboBox expanded=false "主题" bounds=[2,40,12,14]',
    '- [1/4] RadioButton checked=true "自动" bounds=[2,60,12,14]',
    '- [1/5] CheckBox toggleState=Indeterminate "未知" bounds=[2,80,12,14]',
    '- [1/6] CheckBox "checked=true" = "toggleState=On" bounds=[2,100,12,14]',
    '- [1/7] CheckBox checked=true "密码" bounds=[2,120,12,14]',
    '- [1/8] CheckBox disabled checked=true "停用" bounds=[2,140,12,14]',
    '- [1/9] Edit "备注" = "selected=true private-value" bounds=[2,160,12,14]',
    '- [1/10] CheckBox checked=true "密 码" bounds=[2,160,12,14]',
    '- [1/11] CheckBox checked=true "删 除" bounds=[2,160,12,14]',
  ];
  for (const options of [{}, visual]) {
    const screen = await client.observe(signal, target.title, options);
    assert.deepEqual(screen.states, [
      { id: "1/1", checked: false },
      { id: "1/2", selected: true },
      { id: "1/3", expanded: false },
      { id: "1/4", checked: true },
    ]);
    assert.ok(screen.nodes.every((n) => !("state" in n) && !("checked" in n)));
    assert.doesNotMatch(
      JSON.stringify(state.blocks),
      /private-value|密码|停用/,
    );
  }
});

test("state-dependent clicks reject conflicting or changed evidence even during the capability check", async () => {
  const { client, state, window } = fixture();
  const toggle = button.replace("Button ", "Button toggleState=Off ");
  state.rows = [toggle.replace("Off ", "Off checked=true ")];
  await assert.rejects(client.observe(signal), /变化/);
  state.rows = [toggle.replace("Off ", "Indeterminate checked=true ")];
  await assert.rejects(client.observe(signal), /变化/);
  state.rows = [toggle];
  const view = await client.observe(signal);
  view.states[0].checked = true;
  const action = { kind: "click", id: "1/2/-3" };
  assert.equal(client.nativeCenter(action), undefined);
  window.listActions = async () => {
    state.rows = [toggle.replace("Off", "On")];
    return ["Invoke.Invoke"];
  };
  await assert.rejects(
    client.act(action, signal, { nativeAction: assert.fail }),
    /变化/,
  );
  assert.deepEqual(state.calls, []);
  const { states } = await client.observe(signal);
  assert.deepEqual(states, [{ id: "1/2/-3", checked: true }]);
  await client.act(action, signal);
  assert.deepEqual(state.calls, [["performAction", "1/2/-3", "Invoke.Invoke"]]);
});

test("a gesture resolves only explicit targets in request order on two fresh, complete reads without arming an action", async () => {
  const { client, state, window } = fixture({ ...target, hwnd: 123n });
  state.windows[0].bounds.x = -500;
  state.rows = [
    '- [3/1] ListItem "资料" bounds=[-420,10,30,20]',
    '- [3/2] Text "无关内容" bounds=[-440,40,20,20]',
    '- [3/3] Button "选项" patterns=["Invoke"] bounds=[-490,60,20,30]',
  ];
  const observed = await client.observe(signal);
  assert.equal(observed.nodes.length, 3);
  const read = window.getAccessibilityTree;
  window.getAccessibilityTree = async (options) => {
    assert.equal(options.maxElements, 10000);
    assert.equal(options.maxDepth, 100);
    return read(options);
  };
  const get = () =>
    client.gestureTargets(["选项", "资料"], signal, target.title);
  const expected = [
    { id: "3/3", role: "Button", name: "选项", rect: [-490, 60, 20, 30] },
    { id: "3/1", role: "ListItem", name: "资料", rect: [-420, 10, 30, 20] },
  ];
  assert.deepEqual(await get(), expected);
  assert.doesNotMatch(JSON.stringify(state.blocks), /无关内容/);
  await assert.rejects(client.act({ kind: "click", id: "3/3" }, signal));
  assert.deepEqual(await get(), expected);
  assert.equal(state.reads.tree, 3);
  assert.equal(state.reads.open, 1);
  assert.equal(state.captures, 0);
  assert.deepEqual(state.calls, []);
});

test("gestures cannot resolve a clipped, covered, sensitive, ambiguous or partial target", async () => {
  const other = button.replace("1/2/-3", "2/3").replace("选项", "其他");
  const duplicate = button.replace("1/2/-3", "2/3");
  for (const [name, ...rows] of [
    ["选项", '- [1/2] Menu "菜单" bounds=[0,0,280,160]', "  " + button],
    ["选项", button, other],
    ["选项", button, other.replace("其他", "删除")],
    ["选项", button, duplicate.replace("Button", "Button disabled")],
    ["选项", button, duplicate.replace("选项", "选 项")],
    ["选项", button, duplicate.replace("Button", "Button unknown=true")],
    ["选项", button, "[Child list incomplete.]"],
    ["选项", button, "[Tree truncated.]"],
    ["选项", " ".repeat(198) + button],
    ["选项", button.replace("Button", "Button disabled")],
    ["选项", button.replace("Button", "MenuItem")],
    ["选项", button.replace("Button", "Text")],
    ["密码", button.replace("选项", "密码")],
    ["删除", button.replace("选项", "删除")],
    ["删 除", button.replace("选项", "删 除")],
    ["密 码", button.replace("选项", "密 码")],
    ["选项", button.replace(" patterns=", " isOffscreen=true patterns=")],
    ["选项", button.replace(" patterns=", " enabled=false patterns=")],
    ["选项", button.replace("[2,3", "[-2,3")],
    ["选项", button.replace("[2,3", "[2.5,3")],
    ["选项", '- [5/6] Document "网页" bounds=[0,10,300,100]', "  " + button],
  ]) {
    const { client, state } = fixture({ ...target, hwnd: 123n });
    state.rows = rows;
    await assert.rejects(
      client.gestureTargets([name], signal),
      rows.join("\n"),
    );
    assert.deepEqual(state.calls, []);
    assert.equal(state.captures, 0);
  }
});

test("empty gestures revalidate only the live application and window, never the control tree", async () => {
  for (const revoke of ["access", "window", "grant", "position"]) {
    const { client, state } = fixture({ ...target, hwnd: 123n });
    assert.deepEqual(await client.gestureTargets([], signal), []);
    assert.equal(state.reads.tree, 0);
    assert.doesNotMatch(JSON.stringify(state.blocks), /选项|搜索|结果/);
    if (revoke === "access")
      state.capabilities.permissions.accessibility = false;
    if (revoke === "window") state.windows[0].windowId = "99";
    if (revoke === "grant") state.revoked = true;
    if (revoke === "position") state.windows[0].bounds.x++;
    await assert.rejects(client.gestureTargets([], signal));
    assert.equal(state.reads.open, 1);
    assert.equal(state.reads.capabilities, 2);
    assert.equal(state.reads.tree, 0);
    assert.equal(state.captures, 0);
    assert.deepEqual(state.calls, []);
  }
});

test("gestures require a valid request, a matching HWND and integer bounds inside the native window", async () => {
  const unbound = fixture();
  await assert.rejects(unbound.client.gestureTargets([], signal));
  assert.equal(unbound.state.commands.length, 0);
  const h = fixture({ ...target, hwnd: 123n });
  for (const names of [
    null,
    new Array(1),
    [" "],
    ["x\n"],
    ["a", "A"],
    ["a", "b", "c"],
  ])
    await assert.rejects(h.client.gestureTargets(names, signal));
  assert.equal(h.state.commands.length, 0);
  h.state.windows[0].windowId = "456";
  await assert.rejects(h.client.gestureTargets(["选项"], signal));
  assert.equal(h.state.reads.tree, 0);
  const off = fixture({
    ...target,
    hwnd: 123n,
    x: 30,
    y: 0,
    width: 300,
    height: 180,
  });
  off.state.rows = [button];
  await assert.rejects(off.client.gestureTargets(["选项"], signal));
});

test("reuse one authorized PTC application object while refreshing windows, capabilities and UIA before every action", async () => {
  const { state, client } = fixture();
  await client.observe(signal);
  await client.act({ kind: "click", id: "1/2/-3" }, signal);
  state.rows[0] = button.replace("选项", "下一页");
  const second = await client.observe(signal);
  assert.equal(second.nodes[0].name, "下一页");
  state.rows[0] = button;
  await assert.rejects(client.act({ kind: "click", id: "1/2/-3" }, signal));
  assert.deepEqual(state.reads, {
    capabilities: 4,
    find: 1,
    list: 1,
    open: 1,
    windows: 9, // Two per tree and one after the button capability lookup.
    tree: 4,
  });
  assert.equal(state.calls.length, 1);
});
test("a lost PTC environment, revoked authority or replaced app handle stops without reacquiring a target", async () => {
  for (const mutate of [
    ({ mcp }) => mcp.reset(),
    ({ state }) => {
      state.revoked = true;
    },
    ({ state }) => {
      state.bound.appHandle = "replacement";
    },
  ]) {
    const h = fixture();
    await h.client.observe(signal);
    mutate(h);
    await assert.rejects(h.client.act({ kind: "click", id: "1/2/-3" }, signal));
    assert.equal(h.state.reads.open, 1);
    assert.deepEqual(h.state.calls, []);
  }
});
test("providers exposing a PID must keep proving it on every use of the original handle", async () => {
  for (const pid of [target.pid + 1, undefined]) {
    const { client, state } = fixture();
    state.apps[0].pid = target.pid;
    await client.observe(signal);
    state.apps[0].pid = pid;
    await assert.rejects(client.act({ kind: "click", id: "1/2/-3" }, signal));
    assert.equal(state.reads.open, 1);
    assert.equal(state.reads.find, 2);
    assert.equal(state.calls.length, 0);
  }
});
test("two adapters sharing one task keep independent native handles", async () => {
  const { state, client, mcp } = fixture();
  const other = createCuaWindow(mcp, target);
  await client.observe(signal);
  await other.observe(signal);
  await client.observe(signal);
  await other.observe(signal);
  assert.equal(state.reads.open, 2);
  assert.equal(state.reads.tree, 4);
});
const background = { invokeOnly: true },
  nextButton = { kind: "click", id: "1/2/-3" };
const ribbon = { ribbon: true };
function office(app = "EXCEL.EXE") {
  const h = fixture({
    ...target,
    app,
    path: "C:\\Office\\" + app,
  });
  h.state.rows = [
    '- [8/2] Tab "功能区" bounds=[0,0,300,30]',
    '  - [1/2/-3] TabItem selected=false "数据" patterns=["SelectionItem"] bounds=[2,3,12,14]',
    '  - [1/3/-3] TabItem selected=true "开始" patterns=["SelectionItem"] bounds=[18,3,12,14]',
    ...Array.from(
      { length: 80 },
      (_, i) => "- [8/" + (10 + i) + '] Text "内容" bounds=[8,55,12,14]',
    ),
  ];
  h.limits = [];
  h.window.getAccessibilityTree = async ({ maxElements }) => {
    h.limits.push(maxElements);
    return (
      h.state.rows.slice(0, maxElements).join("\n") +
      (h.state.rows.length > maxElements
        ? "\n[truncated: maxElements=" + maxElements + ", maxDepth=28]"
        : "")
    );
  };
  h.window.listActions = async () => ["SelectionItem.Select"];
  return h;
}
const tabs = [
  { id: "1/2/-3", name: "数据", rect: [2, 3, 12, 14] },
  { id: "1/3/-3", name: "开始", rect: [18, 3, 12, 14] },
];
function nativeOffice(app) {
  const h = office(app);
  h.reads = [];
  h.selections = [];
  h.observe = (
    nativeRead = async (snapshot) => {
      h.reads.push(snapshot);
      return { selected: "数据", focused: "数据" };
    },
  ) => h.client.observe(signal, target.title, { ribbon: true, nativeRead });
  h.select = (
    nativeSelect = async (snapshot, id) => {
      h.selections.push([snapshot, id]);
      return { dispatched: true };
    },
    cancel = signal,
  ) => h.client.act(nextButton, cancel, { invokeOnly: true, nativeSelect });
  return h;
}
test("Office seeds native tabs with one full CUA tree and rechecks app access on every read and Select", async () => {
  for (const app of ["EXCEL.EXE", "WINWORD.EXE", "POWERPNT.EXE"]) {
    const h = nativeOffice(app);
    const first = await h.observe();
    assert.deepEqual(first.nativeTabs, tabs);
    assert.equal(first.selectedTab, "开始");
    assert.deepEqual(first.unselectedTabs, ["数据"]);
    assert.equal(first.conflictingSelection, false);
    assert.equal(h.reads.length, 0);
    assert.equal(Object.hasOwn(first.nodes[0], "rect"), false);
    assert.ok(Object.isFrozen(first.nativeTabs));
    assert.ok(Object.isFrozen(first.nativeTabs[0]));
    assert.ok(Object.isFrozen(first.nativeTabs[0].rect));
    first.nodes[0].name = "文件";
    assert.deepEqual(await h.select(), { dispatched: true });
    assert.deepEqual(h.selections, [[tabs, nextButton.id]]);
    await assert.rejects(h.select());
    const second = await h.observe();
    assert.deepEqual(second.nativeTabs, tabs);
    assert.deepEqual(h.reads, [tabs]);
    assert.equal(second.selectedTab, "数据");
    assert.deepEqual(second.unselectedTabs, ["开始"]);
    assert.equal(second.nodes[0].focused, true);
    assert.deepEqual(h.client.buttonCenter(nextButton), { x: 8, y: 10 });
    const unknown = await h.observe(async () => ({ selected: "" }));
    assert.equal(unknown.selectedTab, undefined);
    assert.deepEqual(unknown.unselectedTabs, []);
    assert.ok(unknown.nodes.every((n) => !n.focused));
    assert.deepEqual(h.limits, [10000]);
    assert.equal(h.state.reads.capabilities, 4);
    assert.equal(h.state.reads.open, 1);
    assert.equal(h.state.reads.windows, 5);
    assert.equal(h.state.captures, 0);
    assert.deepEqual(h.state.calls, []);
  }
});
test("native access stays bound to the exact window title, action and callback", async () => {
  for (const act of [
    (h) => h.client.observe(signal, target.title, ribbon),
    (h) => {
      h.state.windows[0].title = "不同的工作簿";
      return h.client.observe(signal, h.state.windows[0].title, {
        ribbon: true,
        nativeRead: assert.fail,
      });
    },
    (h) => h.client.act(nextButton, signal, background),
    ...[
      point,
      { kind: "click", id: "8/2" },
      { ...nextButton, x: 5 },
      { kind: "type", id: nextButton.id, text: "text" },
    ].map(
      (action) => (h) =>
        h.client.act(action, signal, { nativeSelect: assert.fail }),
    ),
  ]) {
    const h = nativeOffice();
    await h.observe();
    await assert.rejects(act(h));
    await assert.rejects(h.select());
    assert.deepEqual(h.limits, [10000]);
    assert.equal(h.state.commands.length, 1);
    assert.deepEqual(h.state.calls, []);
  }
});
test("native selection checks cancellation at the MCP boundary and blocks reentrant observation and replay", async () => {
  for (const during of ["mcp", "select"]) {
    const h = nativeOffice();
    const cancel = new AbortController();
    await h.observe();
    const { run } = h.mcp;
    h.mcp.run = async (...args) => {
      const blocks = await run(...args);
      if (during === "mcp") cancel.abort();
      return blocks;
    };
    let attempts = 0;
    await assert.rejects(
      h.client.act(nextButton, cancel.signal, {
        nativeSelect: async (snapshot, id) => {
          attempts++;
          assert.deepEqual(snapshot, tabs);
          assert.equal(id, nextButton.id);
          await assert.rejects(h.observe(), /等待/);
          await assert.rejects(h.select());
          cancel.abort();
          return { dispatched: true };
        },
      }),
      { name: "AbortError" },
    );
    assert.equal(attempts, during === "mcp" ? 0 : 1);
    await assert.rejects(h.select());
    assert.deepEqual(h.limits, [10000]);
    assert.deepEqual(h.state.calls, []);
  }
});
test("native callbacks never bypass a lost session, revoked app, changed handle, ambiguous or moved window", async () => {
  for (const mutate of [
    (h) => h.mcp.reset(),
    ({ state }) => {
      state.revoked = true;
    },
    ({ state }) => {
      state.capabilities.sessionLocked = true;
    },
    ({ state }) => {
      state.capabilities.permissions.accessibility = false;
    },
    ({ state }) => {
      state.bound.appHandle = "changed";
    },
    ({ state }) => {
      state.windows[0].windowId = "999";
    },
    ({ state }) => {
      state.windows[0].isOnScreen = false;
    },
    ({ state }) => {
      state.windows[0].onCurrentSpace = false;
    },
    ({ state }) => {
      state.windows[0].bounds.width++;
    },
    ({ state }) => {
      state.windows.push(state.windows[0]);
    },
    ({ mcp }) => {
      mcp.run = async () => [
        { type: "text", text: 'DSHSKY:{"dispatched":true}:END' },
      ];
    },
  ]) {
    for (const action of ["observe", "select"]) {
      const h = nativeOffice();
      await h.observe();
      mutate(h);
      await assert.rejects(h[action]());
      await assert.rejects(h.select());
      assert.deepEqual(h.reads, []);
      assert.deepEqual(h.selections, []);
      assert.deepEqual(h.limits, [10000]);
      assert.equal(h.state.reads.open, 1);
      assert.deepEqual(h.state.calls, []);
    }
  }
});
test("incomplete or ambiguous tabs cannot seed a native capability", async () => {
  for (const mutate of [
    (rows) => rows.push("[truncated: maxElements=10000, maxDepth=100]"),
    (rows) => rows.push("[Child list incomplete.]"),
    (rows) => rows.push(rows[1].replace("1/2/-3", "3/4")),
    (rows) => {
      rows[1] = rows[1].replace("SelectionItem", "Invoke");
    },
    (rows) => {
      rows[1] = rows[1].replace("[2,3,", "[2.5,3,");
    },
    (rows) => {
      rows[1] = rows[1].replace("selected=false", "selected=true");
    },
  ]) {
    const h = nativeOffice();
    mutate(h.state.rows);
    assert.equal((await h.observe()).nativeTabs, undefined);
    assert.deepEqual(h.reads, []);
  }
});
test("the original authorized application must survive the entire initial tree read", async () => {
  const h = nativeOffice();
  const read = h.window.getAccessibilityTree;
  h.window.getAccessibilityTree = async (options) => {
    h.state.bound.appHandle = "replacement";
    return read(options);
  };
  await assert.rejects(h.observe());
  await assert.rejects(h.select());
  assert.deepEqual(h.selections, []);
  assert.equal(h.state.reads.open, 1);
});
test("a permission change during MCP revalidation prevents either native dispatch", async () => {
  for (const ribbon of [true, false]) {
    const h = ribbon ? nativeOffice() : fixture();
    let allowed = true,
      attempts = 0;
    await h.client.observe(signal, target.title, {
      ribbon,
      nativeRead: assert.fail,
      useNative: () => allowed,
    });
    const { run } = h.mcp;
    h.mcp.run = async (...args) => {
      const result = await run(...args);
      allowed = false;
      return result;
    };
    const dispatch = async () => {
      attempts++;
      return { dispatched: true };
    };
    await assert.rejects(
      h.client.act(nextButton, signal, {
        nativeAction: dispatch,
        nativeSelect: dispatch,
      }),
    );
    assert.equal(attempts, 0);
    assert.deepEqual(h.state.calls, []);
  }
});
test("non-ribbon, visual grants and non-native observations retain the original MCP action path", async () => {
  for (const mode of ["visualGrant", "ordinary", "mcp"]) {
    const h = nativeOffice();
    const result = await h.client.observe(signal, target.title, {
      ribbon: mode !== "ordinary",
      nativeRead: mode === "mcp" ? undefined : assert.fail,
      useNative: () => {
        assert.ok(h.state.reads.open);
        return mode !== "visualGrant";
      },
    });
    assert.equal(result.nativeTabs, undefined);
    if (mode === "ordinary") await assert.rejects(h.select());
    else {
      await h.select();
      assert.deepEqual(h.state.calls, [
        ["performAction", "1/2/-3", "SelectionItem.Select"],
      ]);
    }
    assert.deepEqual(h.selections, []);
  }
});
const genericTab =
  '- [1/2/-3] TabItem "一般" patterns=["SelectionItem"] bounds=[2,3,12,14]';
test("any application can use one verified foreground Invoke or Select without granting background authority", async () => {
  for (const row of [button, genericTab]) {
    const h = fixture();
    h.state.rows = [row];
    const view = await h.client.observe(signal);
    assert.equal(Object.hasOwn(view, "nativeTabs"), false);
    assert.equal(h.client.buttonCenter(nextButton), undefined);
    assert.deepEqual(h.client.nativeCenter(nextButton), { x: 8, y: 10 });
    await assert.rejects(
      h.client.act(nextButton, signal, {
        invokeOnly: true,
        nativeAction: assert.fail,
      }),
    );
    await h.client.observe(signal);
    let calls = 0;
    const result = await h.client.act(nextButton, signal, {
      nativeAction: async (control) => {
        calls++;
        const { role, id, name } = view.nodes[0];
        assert.deepEqual(control, { role, id, name, rect: [2, 3, 12, 14] });
        return { dispatched: true };
      },
    });
    assert.deepEqual(result, { dispatched: true });
    assert.equal(calls, 1);
    assert.equal(h.client.nativeCenter(nextButton), undefined);
    assert.equal(h.state.reads.tree, 2);
    assert.equal(h.state.reads.windows, 5);
    assert.deepEqual(h.state.calls, []);
  }
});
test("generic native controls require an unambiguous complete tree, controls-only grant and whole visible integer bounds", async () => {
  for (const [rows, options] of [
    [[button, button.replace("1/2/-3", "1/4/-3")]],
    [[button, "[Child list incomplete.]"]],
    [[button, "[truncated: maxElements=600, maxDepth=28]"]],
    [[button.replace("Invoke", "Toggle")]],
    [[genericTab.replace("SelectionItem", "Invoke")]],
    [[button.replace("[2,3,", "[2.5,3,")]],
    [[button.replace("[2,3,", "[-1,3,")]],
    [[button.replace("选项", "支付")]],
    [[button], visual],
    [[button], { useNative: () => false }],
  ]) {
    const h = fixture();
    h.state.rows = rows;
    await h.client.observe(signal, target.title, options);
    assert.equal(h.client.nativeCenter(nextButton), undefined);
    await h.client.act(nextButton, signal, { nativeAction: assert.fail });
    assert.equal(h.state.reads.tree, 2);
    assert.equal(h.state.calls.length, 1);
  }
});
test("background navigation can use native Invoke exactly once after revalidation and never fall back on failure", async () => {
  for (const mode of ["ok", "failed", "revoked", "cancelled"]) {
    const h = navigationFixture();
    await h.client.observe(signal);
    assert.deepEqual(h.client.nativeCenter(nextButton), { x: 8, y: 10 });
    let calls = 0;
    const opts = {
      invokeOnly: true,
      nativeAction: async () => {
        calls++;
        return { dispatched: mode === "ok" };
      },
    };
    if (mode === "revoked") h.state.revoked = true;
    const task = h.client.act(
      nextButton,
      mode === "cancelled" ? AbortSignal.abort() : signal,
      opts,
    );
    if (mode === "ok") assert.deepEqual(await task, { dispatched: true });
    else await assert.rejects(task);
    await assert.rejects(h.client.act(nextButton, signal, opts));
    assert.equal(calls, ["ok", "failed"].includes(mode) ? 1 : 0);
    assert.equal(h.state.reads.tree, 1);
    assert.deepEqual(h.state.calls, []);
  }
});
test("invalid native state or uncertain Select consumes the observation without a retry or MCP fallback", async () => {
  for (const result of [
    undefined,
    {},
    { selected: "文件" },
    { selected: "1/2/-3" },
    { selected: "数据", focused: true },
  ]) {
    const h = nativeOffice();
    await h.observe();
    await assert.rejects(h.observe(async () => result));
    await assert.rejects(h.select());
    assert.deepEqual(h.selections, []);
    assert.deepEqual(h.limits, [10000]);
  }
  for (const select of [
    async () => ({ dispatched: false }),
    async () => undefined,
    async () => {
      throw Error("uncertain");
    },
  ]) {
    const h = nativeOffice();
    await h.observe();
    await assert.rejects(h.select(select));
    await assert.rejects(h.select());
    assert.deepEqual(h.limits, [10000]);
    assert.deepEqual(h.state.calls, []);
  }
});
test("a scoped Office route refreshes the ribbon prefix but authorizes Select only on a new complete tree", async () => {
  const h = office();
  const a = await h.client.observe(signal, target.title, ribbon);
  assert.deepEqual(
    a.nodes.map((n) => n.name),
    ["数据", "开始"],
  );
  assert.deepEqual(h.client.buttonCenter(nextButton), { x: 8, y: 10 });
  await h.client.act(nextButton, signal, background);
  const b = await h.client.observe(signal, target.title, ribbon);
  assert.deepEqual(a.nodes, b.nodes);
  assert.ok(h.limits[2] < h.limits[0]);
  assert.equal(h.limits[1], 10000);
  h.state.rows.push(h.state.rows[1].replace("1/2/-3", "2/5/-3"));
  await assert.rejects(h.client.act(nextButton, signal, background));
  assert.equal(h.limits.at(-1), 10000);
  assert.deepEqual(h.state.calls, [
    ["performAction", "1/2/-3", "SelectionItem.Select"],
  ]);
});
test("a moved Office tab invalidates the read hint, a later visual observation never uses the hint", async () => {
  const h = office();
  await h.client.observe(signal, target.title, ribbon);
  h.state.rows[1] = h.state.rows[1].replace("[2,3,", "[4,3,");
  await h.client.observe(signal, target.title, ribbon);
  assert.ok(h.limits[1] < h.limits[0]);
  assert.equal(h.limits[2], h.limits[0]);
  await h.client.observe(signal, target.title, visual);
  assert.equal(h.limits.at(-1), 600);
  assert.equal(h.state.captures, 1);
});
test("background ribbon actions never click on a missing pattern, duplicate, sensitive label or truncated proof", async () => {
  for (const change of [
    "action",
    "stale",
    "unsafe",
    "incomplete",
    "ordinary",
  ]) {
    const h = office();
    if (change === "unsafe")
      h.state.rows[1] = h.state.rows[1].replace("数据", "文件");
    await h.client.observe(
      signal,
      target.title,
      change === "ordinary" ? {} : ribbon,
    );
    if (change === "action") h.window.listActions = async () => [];
    if (change === "stale")
      h.state.rows[1] = h.state.rows[1].replace("数据", "视图");
    if (change === "incomplete") h.state.rows.push("[Child list incomplete.]");
    await assert.rejects(h.client.act(nextButton, signal, background));
    assert.deepEqual(h.state.calls, []);
  }
});
function navigationFixture(label = "Next") {
  const h = fixture();
  h.state.rows = [button.replace("选项", label)];
  h.window.listActions = async () => ["Invoke.Invoke"];
  return h;
}
test("Invoke reports an owner focus transfer to the native guard for verification", async () => {
  const h = navigationFixture();
  h.state.result = { dispatched: true, foregroundChanged: true };
  await h.client.observe(signal);
  const status = await h.client.act(nextButton, signal, background);
  assert.equal(status.foregroundChanged, true);
  assert.equal(h.state.calls.length, 1);
});
test("background actions dispatch a single named UIA navigation Invoke and never store a stale center", async () => {
  for (const label of [
    "Next",
    "Back",
    "展开",
    "Home",
    "上一页",
    "查找",
    "Zoom In",
  ]) {
    const { client, state, window } = navigationFixture(label);
    state.windows[0].bounds.x = -300;
    state.rows[0] = state.rows[0].replace("[2,3,", "[-298,3,");
    const read = window.getAccessibilityTree;
    window.getAccessibilityTree = async (options) => {
      if (state.reads.tree === 1) {
        assert.equal(options.maxElements, 10000);
        assert.equal(options.maxDepth, 100);
      }
      return read(options);
    };
    const view = await client.observe(signal);
    assert.deepEqual(client.buttonCenter(nextButton), { x: -292, y: 10 });
    assert.equal(
      client.buttonCenter({ ...nextButton, kind: "type" }),
      undefined,
    );
    assert.equal(view.nodes[0].rect, undefined);
    await client.act(nextButton, signal, background);
    assert.equal(client.buttonCenter(nextButton), undefined);
    await assert.rejects(client.act(nextButton, signal, background));
    assert.deepEqual(state.calls, [
      ["performAction", "1/2/-3", "Invoke.Invoke"],
    ]);
    assert.equal(state.captures, 0);
  }
});
test("background buttons reject non-navigation, deceptive controls, duplicate names outside the plan and incomplete UIA", async () => {
  for (const patch of [
    (h) => {
      h.state.rows = [button];
    },
    (h) => {
      h.state.rows[0] = h.state.rows[0].replace("Next", "Next: Pay");
    },
    (h) => {
      h.state.rows[0] = h.state.rows[0].replace("Next", "下一页并提交");
    },
    (h) => {
      h.state.rows[0] = h.state.rows[0].replace("Button", "Hyperlink");
    },
    (h) => {
      h.state.rows[0] = h.state.rows[0].replace("Invoke", "Toggle");
    },
    (h) => {
      h.state.rows[0] = h.state.rows[0].replace(
        "patterns=",
        'automationId="SubmitPayment" patterns=',
      );
    },
    (h) => {
      h.state.rows[0] = h.state.rows[0].replace("2,3", "-99,3");
    },
    (h) => {
      h.state.rows.push("[Child list incomplete.]");
    },
    (h) => {
      h.state.rows.push("[One child could not be read.]");
    },
    (h) => {
      h.state.rows.push("[Tree truncated.]");
    },
    (h) => {
      h.state.rows.push(
        ...Array.from(
          { length: 110 },
          (_, i) => "- [3/" + i + '] Text "info" bounds=[1,2,3,4]',
        ),
        '- [2/3] Button disabled "next" bounds=[2,3,12,14]',
      );
    },
  ]) {
    const h = navigationFixture();
    patch(h);
    await h.client.observe(signal);
    assert.equal(h.client.buttonCenter(nextButton), undefined);
    await assert.rejects(h.client.act(nextButton, signal, background));
    assert.deepEqual(h.state.calls, []);
  }
});
test("Invoke-only rechecks the entire refreshed tree, native capability and binding and never falls back to a click", async () => {
  for (const patch of [
    (h) => {
      h.window.listActions = async () => [];
    },
    (h) => {
      h.window.listActions = async () => {
        h.state.windows[0].bounds.width++;
        return ["Invoke.Invoke"];
      };
    },
    (h) => {
      h.state.rows.push('- [2/44] Button "Next" bounds=[10,10,10,10]');
    },
    (h) => {
      h.state.rows.push("[Child list incomplete.]");
    },
    (h) => {
      h.state.rows[0] = h.state.rows[0].replace("Invoke", "Toggle");
    },
    (h) => {
      h.state.rows[0] = h.state.rows[0].replace("Next", "Back");
    },
    (h) => {
      h.state.rows[0] = h.state.rows[0].replace("2,3", "3,4");
    },
  ]) {
    const h = navigationFixture();
    await h.client.observe(signal);
    patch(h);
    await assert.rejects(h.client.act(nextButton, signal, background));
    assert.deepEqual(h.state.calls, []);
  }
  const h = navigationFixture();
  h.state.result = { dispatched: false };
  await h.client.observe(signal);
  await assert.rejects(h.client.act(nextButton, signal, background));
  assert.deepEqual(h.state.calls, [
    ["performAction", "1/2/-3", "Invoke.Invoke"],
  ]);
});
test("Invoke-only rejects visual observations, points, typing and scrolling before making a new call", async () => {
  for (const [action, options] of [
    [point, visual],
    [nextButton, visual],
    [{ kind: "type", id: "2/1", text: "hello" }],
    [{ kind: "scroll", id: "2/2", lines: 1 }],
    [{ ...nextButton, key: "Enter" }],
  ]) {
    const h = navigationFixture();
    h.state.rows.push(edit, list);
    await h.client.observe(signal, target.title, options);
    await assert.rejects(h.client.act(action, signal, background));
    assert.equal(h.state.commands.length, 1);
    assert.deepEqual(h.state.calls, []);
  }
});
test("no screenshots or point actions before explicit visual consent, including an empty UIA tree", async () => {
  const { client, state } = fixture();
  await client.observe(signal);
  await assert.rejects(client.act(point, signal));
  state.rows = [];
  assert.deepEqual(
    await client.observe(signal, target.title, { allowEmpty: true }),
    { nodes: [] },
  );
  await assert.rejects(client.observe(signal));
  await assert.rejects(client.observe(signal, target.title, { visual: "yes" }));
  assert.equal(state.captures, 0);
  assert.deepEqual(state.calls, []);
});

test("one MCP observation combines a screenshot with controls in global native bounds", async () => {
  const { client, state } = fixture();
  state.windows[0].bounds = { x: -300, y: 100, width: 600, height: 360 };
  state.rows = [
    '- [3/7] Button "查找" bounds=[-270,136,60,72]',
    '- [3/8] Button "不可见" bounds=[303,136,60,72]',
  ];
  const out = await client.observe(signal, target.title, visual);
  assert.deepEqual(out.frame, frame);
  assert.deepEqual(out.bounds, state.windows[0].bounds);
  assert.deepEqual(out.nodes[0].box, [50, 100, 100, 200]);
  assert.equal(out.nodes.find((n) => n.id === "3/8")?.box, undefined);
  assert.equal(state.commands.length, 1);
  assert.equal(state.captures, 1);
  assert.doesNotMatch(JSON.stringify(out), /private|attachmentId|sha256/);
  await client.act({ kind: "click", id: "3/7" }, signal);
  assert.deepEqual(state.calls, [["click", "3/7"]]);
  assert.equal(state.captures, 1);
});

test("visual-only windows require an identical fresh content address before one relative click", async () => {
  const { client, state } = fixture();
  state.rows = [];
  const out = await client.observe(signal, target.title, visual);
  assert.deepEqual(out.nodes, []);
  assert.deepEqual(out.frame, frame);
  assert.deepEqual(await client.act(point, signal), { dispatched: true });
  assert.equal(state.captures, 2);
  assert.deepEqual(structuredClone(state.calls), [
    ["click", [123, 405], { relative: true }],
  ]);
  assert.ok(state.blocks.every((block) => block.type === "text"));
  await assert.rejects(client.act(point, signal));
  assert.equal(state.calls.length, 1);
});

test("point shortcuts cannot bypass a newly interactive or sensitive control, including clipped UIA rows", async () => {
  for (const row of [
    'Button "发送"',
    'Edit "输入"',
    'Button disabled "删除"',
    'Hyperlink "跳转"',
    'MenuItem "设置"',
    'Text "Password"',
    'Custom "操作" patterns=["Invoke"]',
    'Button "' + "x".repeat(140) + '"',
  ]) {
    const { client, state } = fixture();
    state.windows[0].bounds.x = -700;
    state.windows[0].bounds.y = 300;
    state.rows = [];
    await client.observe(signal, target.title, visual);
    state.rows.push("- [8/2] " + row + " bounds=[-670,360,40,60]");
    await assert.rejects(client.act(point, signal));
    assert.equal(state.calls.length, 0);
    assert.equal(state.captures, 1);
  }
});

test("visual point action never retries a rejected or interrupted dispatch", async () => {
  for (const result of [
    { dispatched: false },
    { dispatched: true, foregroundChanged: true },
  ]) {
    const { client, state } = fixture();
    state.rows = [];
    await client.observe(signal, target.title, visual);
    state.result = result;
    await assert.rejects(client.act(point, signal));
    await assert.rejects(client.act(point, signal));
    assert.equal(state.calls.length, 1);
  }
});

test("point dispatch rejects stale frames, permissions, changed geometry and invalid coordinates", async () => {
  for (const patch of [
    ({ state }) => {
      state.shot.attachmentId = "sha256:" + "b".repeat(64);
    },
    ({ state }) => {
      state.shot.attachmentId = "random";
    },
    ({ state }) => {
      state.shot.width++;
    },
    ({ state }) => {
      state.capabilities.permissions.screenRecording = false;
    },
    ({ state }) => {
      state.capabilities.sessionLocked = true;
    },
    ({ state }) => {
      state.capabilities.coordinateSpace = "desktop";
    },
    ({ window, state }) => {
      window.getScreenshot = () => {
        state.windows[0].bounds.x += 1;
        return state.shot;
      };
    },
    ({ state }) => {
      state.windows[0].windowId = "replaced";
    },
    ({ state }) => {
      state.rows.push(edit.replace("2/1", "3/4").replace("搜索", "密码"));
    },
    () => ({ x: -1 }),
    () => ({ x: 5.4 }),
    () => ({ y: 1000 }),
    () => ({ x: "25" }),
    () => ({ useSystemInput: true }),
  ]) {
    const h = fixture();
    await h.client.observe(signal, target.title, visual);
    const action = { ...point, ...patch(h) };
    await assert.rejects(h.client.act(action, signal));
    await assert.rejects(h.client.act(point, signal));
    assert.deepEqual(h.state.calls, []);
  }
});

test("visual observations refuse sensitive edits and missing screen privileges before capture", async () => {
  const { client, state } = fixture();
  state.rows = [edit.replace("搜索", "密码")];
  await assert.rejects(client.observe(signal, target.title, visual));
  state.rows = [button];
  state.capabilities.permissions.screenRecording = false;
  await assert.rejects(client.observe(signal, target.title, visual));
  assert.equal(state.captures, 0);
});

test("only a single valid image block is accepted and malformed data never authorizes a later action", async () => {
  const { client, mcp, state } = fixture();
  const run = mcp.run;
  const observed = () => client.observe(signal, target.title, visual);
  for (const change of [
    (blocks) => blocks.filter((b) => b.type !== "image"),
    (blocks) => [...blocks, state.image],
    (blocks) => [...blocks, blocks[0]],
    (blocks) =>
      blocks.map((b) =>
        b.type === "image" ? { ...b, mimeType: "image/jpeg" } : b,
      ),
    (blocks) =>
      blocks.map((b) => (b.type === "image" ? { ...b, data: png(60, 40) } : b)),
    (blocks) =>
      blocks.map((b) =>
        b.type === "image" ? { ...b, data: b.data + " " } : b,
      ),
    (blocks) =>
      blocks.map((b) => (b.type === "image" ? { ...b, data: "/9j/" } : b)),
    (blocks) =>
      blocks.map((b) =>
        b.type === "image" ? { ...b, data: "A".repeat(2796208) } : b,
      ),
  ]) {
    mcp.run = run;
    await observed();
    mcp.run = async (...args) => change(await run(...args));
    await assert.rejects(observed());
    await assert.rejects(client.act(point, signal));
  }
  mcp.run = async (...args) => [...(await run(...args)), state.image];
  await assert.rejects(client.observe(signal));
  assert.deepEqual(state.calls, []);
});

test("frame guard accepts DSH JPEG and all single-frame WebP headers", () => {
  // Synthetic 4 x 2 black samples with and without alpha.
  for (const [mediaType, data] of [
    [
      "image/jpeg",
      "/9j/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAACAEBAAAAAAAAAAAAAAAAAAAAARABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAIABAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ/AAf/Z",
    ],
    [
      "image/webp",
      "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoEAAIAAgA0JaQAA3AA/vv9UAA=",
    ],
    [
      "image/webp",
      "UklGRkgAAABXRUJQVlA4WAoAAAAQAAAAAwAAAQAAQUxQSAkAAAAAfX19fX19fX0AVlA4IBgAAAAwAQCdASoEAAIAAgA0JaQAA3AA/vv9UAA=",
    ],
    ["image/webp", "UklGRhoAAABXRUJQVlA4TA4AAAAvA0AAEAcQEe0LRET/Aw=="],
  ]) {
    const value = { at: 0, width: 4, height: 2, mediaType, data };
    assert.ok(validateControlFrame(value));
    assert.ok(!validateControlFrame({ ...value, height: 3 }));
    assert.ok(!validateControlFrame({ ...value, data: data.slice(0, -4) }));
  }
});

test("frame guard validates dimensions, codec, Base64 and byte size", () => {
  assert.equal(validateControlFrame(frame), true);
  for (const change of [
    { width: 1 },
    { at: 12 },
    { height: 2049 },
    { data: "_" },
    { mediaType: "image/svg+xml" },
    { mediaType: "image/webp" },
    { data: frame.data.slice(8) },
    { data: frame.data.slice(0, -8) },
  ]) {
    assert.equal(validateControlFrame({ ...frame, ...change }), false);
  }
  assert.equal(validateControlFrame(null), false);
});

test("observes an exact window, reducing UIA details to genuine control names without field values", async () => {
  const { client, state } = fixture();
  state.rows.push(
    '- [3/2] Edit "标签" = "private value" bounds=[3,3,10,10]',
    '- [3/3] Edit focused valueWritable=true "Password" = "" patterns=["Value"] bounds=[1,1,20,20]',
    '- [3/5] Button disabled "不可用" bounds=[1,1,20,20]',
  );
  const { nodes } = await client.observe(signal);
  assert.deepEqual(
    nodes.map((n) => [n.id, n.role, n.name, n.focused]),
    [
      ["1/2/-3", "Button", "选项", false],
      ["2/1", "Edit", "搜索", true],
      ["2/2", "List", "结果", false],
      ["3/2", "Edit", "标签", false],
    ],
  );
  assert.equal(nodes[1].typeable, true);
  assert.equal(nodes[2].scrollable, true);
  assert.doesNotMatch(
    JSON.stringify(state.blocks),
    /private value|Password|不可用/,
  );
  assert.deepEqual(state.calls, []);
});

test("uses advertised UIA Invoke once without retrying a failed dispatch as a click", async () => {
  const { client, state, window } = fixture();
  window.listActions = async () => ["Invoke.Invoke"];
  await client.observe(signal);
  state.result = { dispatched: false };
  await assert.rejects(client.act({ kind: "click", id: "1/2/-3" }, signal));
  assert.deepEqual(state.calls, [["performAction", "1/2/-3", "Invoke.Invoke"]]);
});
test("an exact running executable may have a separate shell identity", async () => {
  const { client, cua } = fixture();
  cua.listApps = async () => [{ id: "app!aumid", isRunning: true }];
  const { nodes } = await client.observe(signal);
  assert.equal(nodes.length, 3);
});
test("one click consumes one fresh observation of the native control", async () => {
  const { client, state } = fixture();
  const action = { kind: "click", id: "1/2/-3" };
  await client.observe(signal);
  assert.deepEqual(await client.act(action, signal), { dispatched: true });
  await assert.rejects(client.act(action, signal));
  assert.deepEqual(state.calls, [["click", "1/2/-3"]]);
  for (const change of [
    () => {
      state.rows[0] = button.replace("选项", "确认付款");
    },
    () => {
      state.rows[0] = button.replace("2,3", "3,4");
    },
    () => {
      state.rows[0] = button.replace("Button", "Button disabled");
    },
    () => {
      state.rows.push(button);
    },
    () => {
      state.windows[0].title = "另一个窗口";
    },
    () => {
      state.windows[0].windowId = "234";
    },
    () => {
      state.windows[0].bounds.width = 333;
    },
    () => {
      state.windows.push({ ...state.windows[0], windowId: "456" });
    },
    () => {
      state.windows[0].isOnScreen = false;
    },
    () => {
      state.capabilities.sessionLocked = null;
    },
    () => {
      state.capabilities.permissions.accessibility = false;
    },
    () => {
      state.apps[0].isRunning = false;
    },
    () => {
      state.apps[0].pid = target.pid + 1;
    },
  ]) {
    Object.assign(state, fixture().state);
    await client.observe(signal);
    change();
    await assert.rejects(client.act(action, signal));
    assert.deepEqual(state.calls, []);
  }
});

test("a new window title may only be supplied on an explicit refresh of the same window", async () => {
  const { client, state } = fixture();
  await client.observe(signal);
  state.windows[0].title = "new title";
  await assert.rejects(client.observe(signal));
  await client.observe(signal, state.windows[0].title);
  await client.act({ kind: "click", id: "1/2/-3" }, signal);
  state.windows[0].windowId = "321";
  await assert.rejects(client.observe(signal, state.windows[0].title));
  assert.equal(state.calls.length, 1);
});

test("types literal data only into a focused, empty, writable Value field", async () => {
  const { client, state } = fixture();
  const text = '"; globalThis.injection=true; // \x60 $\x7bthis\x7d';
  const action = { kind: "type", id: "2/1", text };
  await client.observe(signal);
  await client.act(action, signal);
  assert.deepEqual(state.calls, [
    ["performAction", "2/1", "Value.SetValue", text],
  ]);
  for (const change of [
    edit.replace("focused ", ""),
    edit.replace("Writable=true", "Writable=false"),
    edit.replace(' = ""', ' = "已填写"'),
    edit.replace(' = ""', ""),
    edit.replace('"搜索"', '"一次性验证码"'),
    edit.replace('"搜索"', '"PIN"'),
    edit.replace("patterns=", 'automationId="PasswordBox" patterns='),
    edit.replace(', "Value"', ""),
    edit.replace("Edit", "Document"),
  ]) {
    await client.observe(signal);
    state.rows[1] = change;
    await assert.rejects(client.act(action, signal));
    await client.observe(signal);
    await assert.rejects(client.act(action, signal));
    state.rows[1] = edit;
  }
  for (const input of [
    "",
    "\n",
    "你好\t确认",
    "\u202e",
    " ".repeat(600),
    false,
  ]) {
    await client.observe(signal);
    await assert.rejects(client.act({ ...action, text: input }, signal));
  }
  assert.equal(state.calls.length, 1);
});

const formTarget = { ...target, hwnd: 123n };
const emptyForm = [
  { name: "项目名", text: "" },
  { name: "项目编号", text: "" },
];
const formRows = [
  edit.replace("搜索", "项目名"),
  '- [3/1] Edit valueWritable=true "项目编号" = "" patterns=["Value"] bounds=[2,60,100,40]',
];
const sourceRows = [
  '- [4/1] Text "项目名：Atlas" bounds=[1,2,60,15]',
  '- [4/2] Text "项目编号: AB-12" bounds=[2,22,60,15]',
];

test("ordinary form reads require the original native window, even for a matching title", async () => {
  for (const options of [
    { form: emptyForm },
    { sourceFields: ["项目名", "项目编号"] },
  ]) {
    for (const hwnd of [undefined, 0n, "123", 42n]) {
      const { client, state } = fixture({ ...target, hwnd });
      state.rows = options.form ? formRows : sourceRows;
      await assert.rejects(client.observe(signal, target.title, options));
      if (hwnd !== 42n) assert.equal(state.commands.length, 0);
      assert.equal(state.reads.tree, 0);
      assert.deepEqual(state.calls, []);
    }
  }
});

test("a form rejects competing focus even outside its named fields or during dispatch", async () => {
  const { client, state } = fixture(formTarget);
  const options = { form: emptyForm };
  const read = () => client.observe(signal, target.title, options);
  const type = { kind: "type", id: "2/1", text: "Atlas" };
  for (const rows of [
    [formRows[0], formRows[1].replace("Edit ", "Edit focused ")],
    [...formRows, button.replace("Button ", "Button focused ")],
  ]) {
    state.rows = rows;
    await assert.rejects(read());
    state.rows = formRows;
    await read();
    state.rows = rows;
    await assert.rejects(client.act(type, signal, options));
  }
  assert.deepEqual(state.calls, []);
});

test("a form checks every named editor and the exact prior write without exposing field values", async () => {
  const { client, state } = fixture(formTarget);
  const form = [{ name: "项目名", text: "Atlas" }, emptyForm[1]];
  state.rows = formRows;
  await assert.rejects(client.observe(signal, target.title, { form }));
  state.rows = [formRows[0].replace('= ""', '= "Atlas"'), formRows[1], button];
  const view = await client.observe(signal, target.title, { form });
  assert.deepEqual(
    view.nodes.map((n) => n.name),
    ["项目名", "项目编号"],
  );
  assert.doesNotMatch(JSON.stringify(state.blocks), /Atlas/);
  for (const changed of [
    formRows[1].replace('= ""', '= "draft"'),
    formRows[1].replace("Edit", "Edit disabled"),
    formRows[1].replace("Writable=true", "Writable=false"),
    formRows[1].replace("Value", "Text"),
    formRows[1].replace("2,60", "2,195"),
    formRows[1].replace("patterns=", 'automationId="PasswordBox" patterns='),
    formRows[1].replace(' = ""', ""),
    formRows[1] + '\n- [4/1] Edit disabled "项目编号" bounds=[1,1,1,1]',
    formRows[1] + "\n[Child list incomplete]",
  ]) {
    state.rows[1] = changed;
    await assert.rejects(client.observe(signal, target.title, { form }));
    assert.doesNotMatch(JSON.stringify(state.blocks), /Atlas|draft/);
  }
  assert.deepEqual(state.calls, []);
});

test("a form rechecks all fields at click and write, consumes the observation and never replays input", async () => {
  const { client, state, window } = fixture(formTarget);
  const options = { form: emptyForm };
  const click = { kind: "click", id: "3/1" };
  const type = { kind: "type", id: "3/1", text: "AB-12" };
  const read = () => client.observe(signal, target.title, options);
  state.rows = [...formRows];
  await read();
  state.rows[0] = formRows[0].replace('= ""', '= "draft"');
  await assert.rejects(client.act(click, signal, options));
  state.rows[0] = formRows[0];
  await assert.rejects(client.act(click, signal, options));
  await read();
  await client.act(click, signal, options);
  state.rows[0] = formRows[0].replace("focused ", "");
  state.rows[1] = formRows[1].replace("Edit ", "Edit focused ");
  await read();
  const list = window.listActions;
  window.listActions = async (id) => {
    state.rows[0] = formRows[0].replace('= ""', '= "draft"');
    return list(id);
  };
  await assert.rejects(client.act(type, signal, options));
  window.listActions = list;
  state.rows[0] = formRows[0].replace("focused ", "");
  await read();
  await client.act(type, signal, options);
  await assert.rejects(client.act(type, signal, options));
  const written = { form: [emptyForm[0], { name: "项目编号", text: "AB-12" }] };
  await assert.rejects(client.observe(signal, target.title, written));
  state.rows[1] = state.rows[1].replace('= ""', '= "AB-12"');
  await client.observe(signal, target.title, written);
  await assert.rejects(client.act(click, signal, written));
  assert.deepEqual(state.calls, [
    ["click", "3/1"],
    ["performAction", "3/1", "Value.SetValue", "AB-12"],
  ]);
  assert.equal(state.captures, 0);
});

test("a form cannot change its contract or use another action path", async () => {
  const { client, state, window } = fixture(formTarget);
  const sourceFields = ["项目名", "项目编号"];
  const form = emptyForm;
  const read = (options = { form }) =>
    client.observe(signal, target.title, options);
  state.rows = [...formRows, button];
  for (const options of [
    { form: [] },
    { form: [form[0]] },
    { form: Array(5).fill(form[0]) },
    { form: [form[0], form[0]] },
    { form: [form[0], { name: "项目编号", text: null }] },
    { form, preferredName: "项目名" },
    { form, visual: true },
    { form, nativeRead: () => assert.fail() },
  ])
    await assert.rejects(read(options));
  assert.equal(state.commands.length, 0);
  const tree = window.getAccessibilityTree;
  window.getAccessibilityTree = (options) => {
    assert.equal(options.maxElements, 10000);
    assert.equal(options.maxDepth, 100);
    return tree(options);
  };
  for (const options of [
    {},
    { form: [...form].reverse() },
    { form, invokeOnly: true },
    { form, nativeAction: () => assert.fail() },
    { form, requireSearchButton: true },
    { form, sourceFields },
  ]) {
    await read();
    await assert.rejects(
      client.act({ kind: "click", id: "2/1" }, signal, options),
    );
  }
  for (const action of [
    { kind: "type", id: "2/1", text: "x".repeat(49) },
    { kind: "click", id: "1/2/-3" },
    { kind: "scroll", id: "2/1", lines: 1 },
    point,
  ]) {
    await read();
    await assert.rejects(client.act(action, signal, { form }));
  }
  assert.deepEqual(state.calls, []);
});

test("a form source cannot take text from inside an interactive control", async () => {
  const { client, state } = fixture(formTarget);
  const options = { sourceFields: ["项目名", "项目编号"] };
  const read = () => client.observe(signal, target.title, options);
  const panel = '- [7/3] Group "详情" bounds=[0,0,180,80]';
  for (const parent of [
    button,
    edit,
    '- [1/1] Hyperlink "详情" bounds=[0,0,180,80]',
    button.replace("Button", "Custom"),
    button.replace("Button", "Custom").replace("Invoke", "Value"),
  ]) {
    state.rows = [parent, "  " + panel, "    " + sourceRows[0], sourceRows[1]];
    await assert.rejects(read());
    assert.doesNotMatch(JSON.stringify(state.blocks), /Atlas/);
  }
  state.rows = [button, panel, "  " + sourceRows[0], sourceRows[1]];
  assert.equal((await read()).nodes.length, 2);
  assert.deepEqual(state.calls, []);
});

test("source fields expose only unique visible static label-value pairs and cannot seed a click", async () => {
  const { client, state } = fixture(formTarget);
  const sourceFields = ["项目名", "项目编号"];
  const [first, second] = sourceRows;
  const read = (options) =>
    client.observe(signal, target.title, { sourceFields, ...options });
  state.rows = [button, first, edit, second];
  const { nodes } = await read();
  assert.deepEqual(
    nodes.map((n) => n.name),
    ["项目名：Atlas", "项目编号: AB-12"],
  );
  await assert.rejects(client.act({ kind: "click", id: "4/1" }, signal));
  for (const changed of [
    first.replace("项目名：", "项目名称："),
    first.replace("Atlas", ""),
    first.replace("Text", "Edit"),
    first.replace("Text", "Text disabled"),
    first.replace("bounds=", 'patterns=["Invoke"] bounds='),
    first.replace("1,2,60", "-60,2,60"),
    first + "\n" + first.replace("4/1", "4/9").replace("Atlas", "Other"),
    first + "\n[One child could not be read]",
  ]) {
    state.rows = [changed, second];
    await assert.rejects(read());
  }
  state.rows = [first, second];
  await assert.rejects(read(visual));
  await assert.rejects(read({ form: emptyForm }));
  assert.deepEqual(state.calls, []);
  assert.equal(state.captures, 0);
});

test("only advertised UIA scrolling is dispatched and never a system wheel event", async () => {
  const { client, state, window } = fixture();
  const action = { kind: "scroll", id: "2/2", lines: -3 };
  await client.observe(signal);
  await client.act(action, signal);
  await client.observe(signal);
  await client.act({ ...action, lines: 1 }, signal);
  assert.deepEqual(state.calls, [
    ["performAction", "2/2", "Scroll.ScrollVertical", "LargeIncrement"],
    ["performAction", "2/2", "Scroll.ScrollVertical", "SmallDecrement"],
  ]);
  for (const lines of [0, 2, -2, 11, -11, undefined, 1.1]) {
    await client.observe(signal);
    await assert.rejects(client.act({ ...action, lines }, signal));
  }
  window.listActions = async () => [];
  await client.observe(signal);
  await assert.rejects(client.act(action, signal));
  assert.equal(state.calls.length, 2);
});

test("rejects invalid or ambiguous identity without dispatching", async () => {
  const { mcp, client, cua, state } = fixture();
  for (const invalid of [
    { app: "Other.exe" },
    { pid: -1 },
    { title: " " },
    { path: "Example.exe" },
    { path: "C:\\Demo\\..\\Example.exe" },
  ]) {
    assert.throws(() => createCuaWindow(mcp, { ...target, ...invalid }));
  }
  await assert.rejects(client.observe(AbortSignal.abort()));
  assert.equal(state.commands.length, 0);
  cua.listApps = () => [{ ...state.apps[0], pid: target.pid + 1 }];
  await assert.rejects(client.observe(signal));
  cua.listApps = () => state.apps;
  state.apps.push({ ...state.apps[0] });
  await assert.rejects(client.observe(signal));
  assert.equal(state.calls.length, 0);
});

test("refuses corrupt results and consumes an uncertain dispatch even if aborted", async () => {
  const { state, client, mcp } = fixture();
  const action = { kind: "click", id: "1/2/-3" };
  const { nodes } = await client.observe(signal);
  nodes[0].typeable = true;
  await assert.rejects(
    client.act({ ...action, kind: "type", text: "no" }, signal),
  );
  assert.equal(state.calls.length, 0);
  await client.observe(signal);
  state.result = { dispatched: false };
  await assert.rejects(client.act(action, signal));
  await assert.rejects(client.act(action, signal));
  await client.observe(signal);
  await assert.rejects(client.act(action, AbortSignal.abort()));
  await assert.rejects(client.act(action, signal));
  assert.equal(state.calls.length, 1);
  for (const text of [
    "other message",
    "DSHSKY:{bad}:END",
    'DSHSKY:{"binding":[],"nodes":[{}]}:END',
  ]) {
    mcp.run = () => [{ type: "text", text }];
    await assert.rejects(client.observe(signal));
    await assert.rejects(client.act(action, signal));
  }
});

const chrome = {
  app: "chrome.exe",
  hwnd: 123n,
  path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  title: "浏览器测试 - Google Chrome",
  pid: 501,
};
const edge = {
  ...chrome,
  app: "msedge.exe",
  path: "C:\\Example\\msedge.exe",
  title: "浏览器测试 - Microsoft Edge",
};
const gitHub =
  '- [7/11] Hyperlink "GitHub" patterns=["Invoke"] bounds=[4,25,65,24]';
const preferred = { preferredName: "Github" };

// Chromium's TextPattern can echo the field label even when the underlying
// ValuePattern is empty. A zero-width selection also occurs in filled edits.
const chromeEdit =
  '- [2/1] Edit focused valueWritable=true selectionWritable=true "Search GitHub" = "" selection=[0,0] patterns=["ScrollItem", "Value", "Text"] bounds=[12,28,140,30]';
const searchField = { preferredName: "Search GitHub" };
const fillSearch = { kind: "type", id: "2/1", text: "rust" };

test("Chrome selectionWritable routes possible empty searches only to a single native value check", async () => {
  for (const browser of [
    chrome,
    { ...chrome, app: "msedge.exe", path: "C:\\Example\\msedge.exe" },
  ]) {
    const { client, state } = chromeWindow(browser);
    const rect = [12, 28, 140, 30];
    const control = { id: "2/1", name: "Search GitHub", role: "Edit", rect };
    for (const value of ['""', '"Search GitHub"', '"\ufffc"']) {
      state.rows = [chromeEdit.replace(' = ""', " = " + value)];
      const { nodes } = await client.observe(
        signal,
        browser.title,
        searchField,
      );
      assert.deepEqual(nodes, [
        { ...control, focused: true, typeable: true, scrollable: false },
      ]);
      nodes[0].rect[0] = 55;
      assert.deepEqual(client.nativeCenter(fillSearch), { x: 82, y: 43 });
      assert.equal(
        client.nativeCenter({ kind: "click", id: "2/1" }),
        undefined,
      );
      const calls = [];
      const nativeAction = async (c) => {
        assert.ok(Object.isFrozen(c) && Object.isFrozen(c.rect));
        calls.push(c);
        return { dispatched: true };
      };
      await client.act(fillSearch, signal, { nativeAction });
      await assert.rejects(client.act(fillSearch, signal, { nativeAction }));
      assert.deepEqual(calls, [control]);
      await client.observe(signal, browser.title, searchField);
      await assert.rejects(client.act(fillSearch, signal));
    }
    assert.deepEqual(state.calls, []);
    assert.doesNotMatch(JSON.stringify(state.commands), /"rust"/);
    assert.doesNotMatch(JSON.stringify(state.blocks), /\ufffc/);
  }
});

test("Chrome selectionWritable rejects filled, unknown, ambiguous, disabled and unsafe fields", async () => {
  const h = chromeWindow();
  let calls = 0;
  const nativeAction = async () => {
    calls++;
    return { dispatched: true };
  };
  for (const row of [
    ...[' = "rust"', " = unavailable", ""].map((v) =>
      chromeEdit.replace(' = ""', v),
    ),
    chromeEdit.replace("focused ", ""),
    chromeEdit.replace("focused", "disabled focused"),
    chromeEdit.replace("valueWritable=true", "valueWritable=false"),
    chromeEdit.replace('"Value", ', ""),
    chromeEdit.replace("Search GitHub", "Search GitHub password"),
    chromeEdit
      .replace("Search GitHub", "Search GitHub submit")
      .replace(' = ""', ' = "Search GitHub submit"'),
    chromeEdit
      .replace("Search GitHub", "Search a website")
      .replace(' = ""', ' = "Search a website"'),
    chromeEdit.replace("12,28", "201,28"),
    chromeEdit.replace(
      ' = "" selection=[0,0]',
      ' = "Search GitHub" selection=[3,3]',
    ),
    chromeEdit
      .replace(' = ""', ' = "Search GitHub"')
      .replace("selectionWritable=true", "selectionWritable=false"),
    [
      chromeEdit,
      chromeEdit.replace("2/1", "2/2").replace("Search GitHub", "搜索"),
    ],
    [chromeEdit, "[Child list incomplete]"],
  ]) {
    h.state.rows = [button, ...[row].flat()];
    const { nodes } = await h.client.observe(signal, chrome.title, searchField);
    assert.ok(
      nodes.every((n) => !n.typeable && !n.rect),
      String(row),
    );
    assert.equal(h.client.nativeCenter(fillSearch), undefined);
    await assert.rejects(h.client.act(fillSearch, signal, { nativeAction }));
  }
  assert.equal(calls, 0);
  assert.deepEqual(h.state.calls, []);
  assert.equal(h.state.captures, 0);
});

test("Chrome retains explicit, checked MCP writes to non-search fields without promoting echoed values", async () => {
  const { client, state } = chromeWindow();
  state.rows = [chromeEdit.replace("Search GitHub", "Document title")];
  const { nodes } = await client.observe(signal);
  assert.equal(nodes[0].typeable, true);
  assert.equal(nodes[0].rect, undefined);
  assert.equal(client.nativeCenter(fillSearch), undefined);
  await client.act(fillSearch, signal);
  assert.deepEqual(state.calls, [
    ["performAction", "2/1", "Value.SetValue", "rust"],
  ]);
  state.rows = [state.rows[0].replace(' = ""', ' = "Document title"')];
  const next = await client.observe(signal);
  assert.equal(next.nodes[0].typeable, false);
  await assert.rejects(client.act(fillSearch, signal));
  assert.equal(state.calls.length, 1);
});

test("Chrome selectionWritable forbids visual, untrusted or revoked edits and never retries native failures with MCP", async () => {
  const { client, state } = chromeWindow();
  state.rows = [chromeEdit];
  let calls = 0,
    eligible = true;
  const nativeAction = async () => {
    calls++;
    return { dispatched: false };
  };
  for (const options of [visual, { useNative: () => false }]) {
    const { nodes } = await client.observe(signal, chrome.title, options);
    assert.equal(nodes[0].typeable, false);
    assert.equal(nodes[0].rect, undefined);
    await assert.rejects(client.act(fillSearch, signal, { nativeAction }));
  }
  await client.observe(signal, chrome.title, { useNative: () => eligible });
  eligible = false;
  await assert.rejects(client.act(fillSearch, signal, { nativeAction }));
  for (const action of [
    { ...fillSearch, text: "rust\n" },
    { ...fillSearch, key: "Enter" },
    { ...fillSearch, text: "" },
  ]) {
    await client.observe(signal);
    await assert.rejects(client.act(action, signal, { nativeAction }));
  }
  assert.equal(calls, 0);
  await client.observe(signal);
  await assert.rejects(client.act(fillSearch, signal, { nativeAction }));
  await assert.rejects(client.act(fillSearch, signal, { nativeAction }));
  assert.equal(calls, 1);
  assert.deepEqual(state.calls, []);
});

function chromeWindow(app = chrome) {
  const appUserModelId = app === chrome ? "Chrome.DSHLab" : "MSEdge.DSHLab";
  const h = fixture({ ...app, appUserModelId, hwnd: 123n });
  const exposed = h.state.apps[0];
  h.found = [{ ...exposed, isRunning: false }];
  h.listed = [
    { ...exposed, id: "Chrome", displayName: "Google Chrome" },
    { ...exposed, id: appUserModelId, displayName: "Browser" },
  ];
  h.opened = [];
  h.cua.findApps = async (path) => {
    assert.equal(path, app.path);
    return h.found;
  };
  h.cua.listApps = async () => h.listed;
  const open = h.cua.getApp;
  h.cua.getApp = async (id) => {
    h.opened.push(id);
    return open(app.path);
  };
  return h;
}
test("Chrome without an AUMID requires a unique running executable ID shared by both lookups and the selected HWND", async () => {
  for (const change of [
    (h) => {
      h.cua.listApps = async () => [{ id: "Chrome", isRunning: true }];
    },
    (h) => {
      h.cua.listApps = async () => [
        h.state.apps[0],
        { ...h.state.apps[0], id: chrome.path.toUpperCase() },
      ];
    },
    (h) => {
      h.state.apps[0].id = "C:\\Other\\chrome.exe";
    },
    (h) => {
      h.state.apps[0].pid = 999;
    },
    (h) => {
      h.state.apps[0].isRunning = false;
    },
  ]) {
    const h = fixture(chrome);
    change(h);
    await assert.rejects(h.client.observe(signal, chrome.title, preferred));
    assert.equal(h.state.reads.open, 0);
  }
  const h = fixture(chrome);
  h.state.apps[0].pid = chrome.pid;
  h.state.rows = [gitHub];
  const { nodes } = await h.client.observe(signal, chrome.title, preferred);
  assert.equal(nodes[0].name, "GitHub");
  h.state.windows[0].windowId = "456";
  await assert.rejects(
    h.client.act({ kind: "click", id: nodes[0].id }, signal),
    /变化/,
  );
  assert.deepEqual(h.state.calls, []);
});

test("Chrome and Edge use the exact running shell ID from the selected HWND, never the stopped path or another profile", async () => {
  for (const app of [chrome, edge]) {
    const h = chromeWindow(app);
    h.state.rows = [gitHub];
    const { nodes } = await h.client.observe(signal, app.title, preferred);
    assert.equal(nodes[0].name, "GitHub");
    await h.client.act({ kind: "click", id: nodes[0].id }, signal);
    assert.deepEqual(h.opened, [h.listed[1].id]);
    assert.deepEqual(h.state.calls, [["click", "7/11"]]);
    assert.equal(h.state.captures, 0);
  }
});

test("a browser document and matching text cannot stand in for a late interactive target", async () => {
  for (const app of [chrome, edge]) {
    const { client, state, window } = chromeWindow(app);
    state.rows = [
      '- [7/10] Document "测试页" bounds=[0,20,300,150]',
      '  - [7/12] Text "GitHub" bounds=[4,25,65,24]',
    ];
    const read = window.getAccessibilityTree;
    window.getAccessibilityTree = async (opts) => {
      if (state.reads.tree === 1) state.rows.push("  " + gitHub);
      return read(opts);
    };
    const { nodes } = await client.observe(signal, app.title, preferred);
    assert.ok(nodes.some((n) => n.role === "Hyperlink" && n.id === "7/11"));
    assert.equal(state.reads.tree, 2);
    state.rows.pop();
    await client.observe(signal, app.title, preferred);
    assert.equal(state.reads.tree, 3);
    assert.equal(state.reads.open, 1);
    assert.equal(state.captures, 0);
    assert.deepEqual(state.calls, []);
  }
});

test("browser actions stop if a capability lookup crosses a window change", async () => {
  for (const app of [chrome, edge]) {
    for (const [method, action] of [
      ["Scroll.ScrollVertical", { kind: "scroll", id: "2/2", lines: -1 }],
      ["Value.SetValue", { kind: "type", id: "2/1", text: "title" }],
      ["Invoke.Invoke", { kind: "click", id: "1/2/-3" }],
      [null, { kind: "click", id: "1/2/-3" }],
    ]) {
      const { client, window, state } = chromeWindow(app);
      state.rows[1] = edit.replace("搜索", "项目名称");
      state.rows.unshift('- [7/10] Document "网页" bounds=[0,20,300,150]');
      await client.observe(signal);
      window.listActions = async () => {
        state.windows[0].windowId = "456";
        return method ? [method] : [];
      };
      await assert.rejects(client.act(action, signal), /变化/);
      await assert.rejects(client.act(action, signal));
      assert.deepEqual(state.calls, []);
      assert.equal(state.reads.tree, 2);
    }
  }
});

test("Chrome rereads the same window once if UIA initially exposes only the browser shell", async () => {
  const h = chromeWindow();
  const tree = h.window.getAccessibilityTree;
  h.window.getAccessibilityTree = async (opts) => {
    if (h.state.reads.tree === 1)
      h.state.rows.push(
        '- [7/10] Document "测试页" bounds=[2,22,240,90]',
        gitHub,
      );
    return tree(opts);
  };
  const { nodes } = await h.client.observe(signal, chrome.title, preferred);
  assert.ok(nodes.some((n) => n.role === "Hyperlink" && n.name === "GitHub"));
  assert.equal(h.state.reads.tree, 2);
  assert.equal(h.state.reads.open, 1);
  assert.equal(h.state.captures, 0);
  assert.deepEqual(h.state.calls, []);
});

test("Chrome rereads cannot survive a cancellation or a changed HWND", async () => {
  for (const cancel of [true, false]) {
    const h = chromeWindow();
    const stop = new AbortController();
    const run = h.mcp.run;
    h.mcp.run = async (...args) => {
      const result = await run(...args);
      if (cancel) setImmediate(() => stop.abort());
      else h.state.windows[0].windowId = "124";
      return result;
    };
    await assert.rejects(
      h.client.observe(stop.signal, chrome.title, preferred),
      cancel ? { name: "AbortError" } : /窗口或控件已变化/,
    );
    assert.equal(h.state.reads.tree, 1);
    assert.equal(h.state.reads.open, 1);
    assert.deepEqual(h.state.calls, []);
  }
});

test("Chrome refuses an ambiguous shell ID, conflicting PID or path and a different HWND before reading UIA", async () => {
  for (const change of [
    (h) => h.listed.push({ ...h.listed[1] }),
    (h) => {
      h.listed[1].id = "chrome.dshlab";
    },
    (h) => {
      h.listed[1].isRunning = false;
    },
    (h) => {
      h.listed[1].pid = chrome.pid + 1;
    },
    (h) => {
      h.listed[1].identity = "C:\\Other\\chrome.exe";
    },
    (h) => {
      h.found[0].pid = chrome.pid + 1;
    },
    (h) => {
      h.found[0].id = "C:\\other\\chrome.exe";
    },
    (h) => {
      h.found[0].isRunning = true;
      h.listed.pop();
    },
  ]) {
    const h = chromeWindow();
    change(h);
    await assert.rejects(h.client.observe(signal));
    assert.deepEqual(h.opened, []);
    assert.equal(h.state.reads.tree, 0);
  }
  const h = chromeWindow();
  h.state.windows[0].windowId = "124";
  await assert.rejects(
    h.client.observe(signal),
    (error) => error.code !== "DSH_SKY_WINDOW_UNAVAILABLE",
  );
  assert.equal(h.state.reads.tree, 0);
  assert.deepEqual(h.state.calls, []);
});

test("Chrome rejects untrusted app IDs, missing handles and invalid control hints before a call", async () => {
  const h = chromeWindow();
  for (const fields of [
    { hwnd: 123n, appUserModelId: "MSEdge.DSHLab" },
    { hwnd: 123n, appUserModelId: "Chrome.甲\n" },
    { hwnd: 123n, appUserModelId: "Chrome." + "a".repeat(122) },
    { hwnd: 0n, appUserModelId: "Chrome.DSHLab" },
    { hwnd: undefined, appUserModelId: "Chrome.DSHLab" },
    { hwnd: undefined },
  ])
    assert.throws(() => createCuaWindow(h.mcp, { ...chrome, ...fields }));
  for (const preferredName of [
    null,
    9,
    " ",
    "tab\n",
    "\ud800",
    "a".repeat(121),
  ])
    await assert.rejects(
      h.client.observe(signal, chrome.title, { preferredName }),
    );
  assert.equal(h.state.commands.length, 0);
});

test("Chrome collapses a link's repeated text without hiding unrelated or separately actionable names", async () => {
  const { client, state } = fixture(chrome);
  state.rows = [
    gitHub,
    '  - [7/12] Text "Github" bounds=[5,28,52,20]',
    '  - [7/13] Text "代码托管" bounds=[5,28,52,20]',
    '  - [7/14] Text "GitHub" patterns=["Invoke"] bounds=[5,28,52,20]',
    '- [7/15] Text "GitHub" bounds=[20,90,52,20]',
    '- [7/16] Hyperlink "GITHUB" bounds=[4,60,65,24]',
    '  - [7/17] Text "GitHub" bounds=[5,63,52,20]',
  ];
  const { nodes } = await client.observe(signal, chrome.title, preferred);
  assert.deepEqual(
    nodes.map((n) => n.id),
    ["7/11", "7/13", "7/14", "7/15", "7/16"],
  );
  assert.deepEqual(state.calls, []);
});

test("Chrome prioritizes named controls before the 100-node cut, preserving ambiguity and hiding values", async () => {
  for (const visual of [false, true]) {
    const { client, state } = fixture(chrome);
    state.rows.push(
      ...Array.from(
        { length: 130 },
        (_, i) => `- [9/${i}] Button "GitHub ${i}" bounds=[2,4,26,7]`,
      ),
      '- [7/7] Edit "地址栏" = "private value" patterns=["Value"] bounds=[4,10,30,16]',
      '- [7/8] Hyperlink disabled "GitHub" bounds=[4,10,30,16]',
      '- [7/9] Edit "GitHub" = "private token" patterns=["Value"] bounds=[4,10,30,16]',
      gitHub,
      '  - [7/12] Text "GitHub" bounds=[4,25,65,24]',
      '- [7/13] Button "GITHUB" bounds=[4,50,65,24]',
    );
    if (visual) {
      await assert.rejects(
        client.observe(signal, chrome.title, { ...preferred, visual }),
        /敏感/,
      );
      assert.equal(state.captures, 0);
      state.rows = state.rows.filter((line) => !line.includes("private token"));
    }
    const { nodes } = await client.observe(signal, chrome.title, {
      ...preferred,
      visual,
    });
    assert.equal(nodes.length, 100);
    assert.deepEqual(
      nodes
        .filter((n) => n.name.toLowerCase() === "github")
        .map((n) => [n.id, n.name]),
      [
        ["7/11", "GitHub"],
        ["7/13", "GITHUB"],
      ],
    );
    assert.ok(nodes.some((n) => n.id === "2/1" && n.typeable === !visual));
    assert.ok(nodes.some((n) => n.id === "2/2" && n.scrollable));
    assert.doesNotMatch(
      JSON.stringify(state.blocks),
      /private value|private token|7\/8"|7\/9"/,
    );
    await assert.rejects(client.act({ kind: "click", id: "7/11" }, signal), {
      code: "DSH_SKY_TARGET_AMBIGUOUS",
    });
    assert.deepEqual(state.calls, []);
    assert.equal(state.captures, Number(visual));
  }
});

test("visible page controls survive browser tabs and clipped rows while scrolling stays bound to the document", async () => {
  for (const app of [chrome, edge]) {
    const { client, state } = chromeWindow(app);
    state.rows = [
      edit,
      ...Array.from(
        { length: 105 },
        (_, i) => "- [8/" + i + '] TabItem "标签" bounds=[1,1,70,18]',
      ),
      '- [2/2] Document "项目" patterns=["Scroll"] bounds=[0,24,300,156]',
      ...Array.from(
        { length: 105 },
        (_, i) => "  - [9/" + i + '] Hyperlink "上方条目" bounds=[4,3,62,12]',
      ),
      "  " + gitHub,
      '  - [7/12] Text "项目名称" bounds=[4,50,65,24]',
      '  - [7/13] Button "详情" bounds=[4,80,65,24]',
    ];
    const { nodes } = await client.observe(signal, app.title, {
      visual: app === edge,
    });
    assert.equal(nodes.length, 100);
    for (const id of ["7/11", "7/12", "7/13"])
      assert.ok(
        nodes.some((n) => n.id === id),
        id,
      );
    assert.ok(nodes.some((n) => n.id === "2/1" && n.focused));
    assert.ok(nodes.some((n) => n.id === "2/2" && n.scrollable));
    assert.equal(state.reads.tree, 1);
    const action = { kind: "scroll", id: "2/2", lines: -1 };
    await client.act(action, signal);
    await assert.rejects(client.act(action, signal));
    assert.deepEqual(state.calls, [
      ["performAction", "2/2", "Scroll.ScrollVertical", "SmallIncrement"],
    ]);
  }
});

const resultClick = { kind: "click", id: "7/11" };
const linkCheck = { requireUniqueLink: true };
const submitCheck = { requireSearchButton: true };
const submitRow =
  '- [7/11] Button "search" patterns=["Invoke"] bounds=[95,40,70,24]';

test("a browser search submit distinguishes one visible button from the field and navigation links", async () => {
  for (const [app, label] of [
    [chrome, "sEaRcH"],
    [edge, "搜索"],
  ]) {
    const { client, state, window } = chromeWindow(app);
    state.rows = [
      '- [7/10] Document "Search" bounds=[0,20,300,140]',
      '  - [8/1] Hyperlink "' + label + '" bounds=[12,23,60,16]',
      '  - [8/2] Edit "' + label + '" = "calendar" bounds=[12,40,80,24]',
      "  " + submitRow.replace("search", label),
      '  - [8/3] Hyperlink "' + label + '" bounds=[12,134,60,16]',
    ];
    window.listActions = async () => ["Invoke.Invoke"];
    const options = { visual: true, preferredName: label };
    await client.observe(signal, app.title, options);
    await client.act(resultClick, signal, submitCheck);
    await assert.rejects(client.act(resultClick, signal, submitCheck));
    assert.deepEqual(state.calls, [["performAction", "7/11", "Invoke.Invoke"]]);
    assert.equal(state.captures, 1);
    await client.observe(signal, app.title, options);
    await assert.rejects(client.act(resultClick, signal), {
      code: "DSH_SKY_TARGET_AMBIGUOUS",
    });
    assert.equal(state.calls.length, 1);
  }
});

test("a search submit requires an unambiguous visible search button in the authorized browser image", async () => {
  for (const [
    app,
    rows,
    options,
    action = resultClick,
    check = submitCheck,
  ] of [
    [
      chrome,
      [submitRow, submitRow.replace("7/11", "7/13").replace("search", "搜索")],
      visual,
    ],
    [edge, [submitRow.replace("Button", "Hyperlink")], visual],
    [chrome, [submitRow.replace("search", "Search history")], visual],
    [edge, [submitRow.replace("search", "Search!")], visual],
    [edge, [submitRow.replace("search", "Ｓｅａｒｃｈ")], visual],
    [chrome, [submitRow.replace("[95,40", "[400,40")], visual],
    [edge, [submitRow], { preferredName: "Search" }],
    [chrome, [submitRow], visual, point],
    [target, [submitRow], visual],
    [edge, [submitRow], visual, resultClick, { requireSearchButton: 1 }],
    [
      chrome,
      [submitRow],
      visual,
      resultClick,
      { ...submitCheck, ...linkCheck },
    ],
  ]) {
    const { client, state } = fixture(app);
    state.rows = rows;
    await client.observe(signal, app.title, options);
    const reads = state.reads.tree;
    state.rows = rows.slice(0, 1);
    await assert.rejects(client.act(action, signal, check));
    await assert.rejects(client.act(action, signal));
    assert.equal(state.reads.tree, reads);
    assert.deepEqual(state.calls, []);
  }
});

test("a browser search button is rechecked against the complete raw tree before dispatch", async () => {
  const doc = '- [7/10] Document "Search" bounds=[0,20,300,140]';
  const base = [doc, "  " + submitRow];
  for (const [rows, code] of [
    [
      [...base, '  - [7/13] Button disabled "SEARCH"'],
      "DSH_SKY_TARGET_AMBIGUOUS",
    ],
    [
      [
        ...base,
        ...Array.from(
          { length: 620 },
          (_, i) => "  - [8/" + i + '] Text "Info" bounds=[0,80,20,22]',
        ),
        '  - [7/13] Button "搜索" bounds=[95,80,70,24]',
      ],
      "DSH_SKY_TARGET_AMBIGUOUS",
    ],
    [[...base, "[Child list incomplete.]"]],
    [[doc, "  " + submitRow.replace("[95,40", "[95,44")]],
    [[doc.replace("[0,20", "[0,110"), "  " + submitRow]],
  ]) {
    const { client, state, window } = chromeWindow(edge);
    window.getAccessibilityTree = async ({ maxElements }) =>
      state.rows.slice(0, maxElements).join("\n");
    state.rows = base;
    await client.observe(signal, edge.title, visual);
    state.rows = rows;
    await assert.rejects(
      client.act(resultClick, signal, submitCheck),
      code ? { code } : /变化|安全操作/,
    );
    await assert.rejects(client.act(resultClick, signal, submitCheck));
    assert.equal(state.captures, 1);
    assert.deepEqual(state.calls, []);
  }
});

test("a positional result needs a visible browser button or link in the last image", async () => {
  for (const [app, row, options, action = resultClick] of [
    [chrome, gitHub, preferred],
    [edge, gitHub.replace("Hyperlink", "ListItem"), visual],
    [chrome, gitHub.replace("[4,25", "[400,25"), visual],
    [edge, gitHub.replace("[4,25", "[4,-50"), visual],
    [chrome, gitHub, visual, point],
    [target, gitHub, visual],
  ]) {
    const { state, client } = fixture(app);
    state.rows = [row];
    await client.observe(signal, app.title, options);
    const reads = state.reads.tree;
    await assert.rejects(client.act(action, signal, linkCheck));
    await assert.rejects(client.act(action, signal));
    assert.equal(state.reads.tree, reads);
    assert.deepEqual(state.calls, []);
  }
});

test("a positional click checks same-named links and buttons beyond both browser cutoffs", async () => {
  for (const [app, initialCount, duplicate] of [
    [chrome, 120, '- [6/1] Hyperlink "Git Hub" bounds=[20,80,70,20]'],
    [edge, 620, '- [6/1] Button "ＧＩＴＨＵＢ" bounds=[20,80,70,20]'],
    [chrome, 0, '- [6/1] Button disabled "Git-Hub"'],
  ]) {
    const { client, state, window } = chromeWindow(app);
    state.rows = [
      gitHub,
      ...Array.from(
        { length: initialCount },
        (_, i) => "- [8/" + i + '] Button "标签" bounds=[1,1,70,18]',
      ),
    ];
    if (initialCount) state.rows.push(duplicate);
    window.getAccessibilityTree = async ({ maxElements }) =>
      state.rows.slice(0, maxElements).join("\n");
    const { nodes } = await client.observe(signal, app.title, visual);
    assert.ok(nodes.some((n) => n.id === "7/11" && n.box));
    assert.ok(!nodes.some((n) => n.id === "6/1"));
    if (!initialCount) state.rows.push(duplicate);
    await assert.rejects(client.act(resultClick, signal, linkCheck), {
      code: "DSH_SKY_TARGET_AMBIGUOUS",
    });
    await assert.rejects(client.act(resultClick, signal, linkCheck));
    assert.equal(state.captures, 1);
    assert.deepEqual(state.calls, []);
  }
});

test("a result cannot be clicked from an incomplete tree or after moving or clipping", async () => {
  const page = '- [7/10] Document "网页" bounds=[0,20,300,140]';
  for (const rows of [
    [page, "  " + gitHub, "[Child list incomplete.]"],
    [page, "  " + gitHub, "[One child could not be read.]"],
    [page, "  " + gitHub, "[truncated: maxElements=10000, maxDepth=100]"],
    [page, "  " + gitHub, '  - [bad] Hyperlink "GitHub"'],
    [page, "  ".repeat(99) + gitHub],
    [page, "  " + gitHub.replace("[4,25", "[4,32")],
    [page.replace("[0,20", "[0,80"), "  " + gitHub],
  ]) {
    const { client, state } = chromeWindow();
    state.rows = [page, "  " + gitHub];
    await client.observe(signal, chrome.title, visual);
    state.rows = rows;
    await assert.rejects(client.act(resultClick, signal, linkCheck));
    assert.deepEqual(state.calls, []);
    assert.equal(state.captures, 1);
  }
});

test("a unique result dispatches once and ordinary visual clicks keep their own policy", async () => {
  for (const role of ["Button", "Hyperlink"]) {
    const { client, state, window } = chromeWindow(edge);
    state.rows = [
      gitHub.replace("Hyperlink", role),
      '  - [7/12] Text "GitHub" bounds=[4,25,30,20]',
    ];
    window.listActions = async () => ["Invoke.Invoke"];
    await client.observe(signal, edge.title, visual);
    await client.act(resultClick, signal, linkCheck);
    await assert.rejects(client.act(resultClick, signal, linkCheck));
    assert.deepEqual(state.calls, [
      role === "Button"
        ? ["performAction", "7/11", "Invoke.Invoke"]
        : ["click", "7/11"],
    ]);
    state.rows.push("[Child list incomplete.]");
    await client.observe(signal, edge.title, visual);
    await client.act(resultClick, signal);
    assert.equal(state.calls.length, 2);
  }
});

test("Chrome never clicks when another named target appears after selection", async () => {
  const h = chromeWindow();
  h.state.rows = [gitHub];
  await h.client.observe(signal, chrome.title, preferred);
  h.state.rows.push(
    ...Array.from(
      { length: 112 },
      (_, i) => `- [9/${i}] Button "项目 ${i}" bounds=[2,4,26,7]`,
    ),
    '- [9/180] Button "ＧＩＴＨＵＢ" bounds=[2,25,60,16]',
  );
  const action = { kind: "click", id: "7/11" };
  await assert.rejects(h.client.act(action, signal), {
    code: "DSH_SKY_TARGET_AMBIGUOUS",
  });
  await assert.rejects(h.client.act(action, signal));
  assert.deepEqual(h.state.calls, []);
});

test("Chrome resolves identical titles by HWND, refusing a renamed, duplicated or missing HWND", async () => {
  for (const change of [
    (w) => {
      w[1].title = "renamed";
    },
    (w) => {
      w[1].windowId = "456";
    },
    (w) => {
      w.push({ ...w[1] });
    },
  ]) {
    const { state, client } = chromeWindow();
    state.windows.unshift({ ...state.windows[0], windowId: "456" });
    state.rows = [gitHub];
    const { nodes } = await client.observe(signal, chrome.title, preferred);
    change(state.windows);
    await assert.rejects(
      client.act({ kind: "click", id: nodes[0].id }, signal),
      /变化/,
    );
    assert.deepEqual(state.calls, []);
  }
});

test("Chrome lookup misses are recoverable only during initial, unambiguous discovery", async () => {
  const code = "DSH_SKY_WINDOW_UNAVAILABLE";
  for (const setup of [
    ({ state }) => state.apps.splice(0),
    ({ state }) => {
      state.apps[0].isRunning = false;
    },
    ({ state }) => state.windows.splice(0),
  ]) {
    const h = fixture(chrome);
    setup(h);
    await assert.rejects(h.client.observe(signal), { code });
    assert.equal(h.state.reads.tree, 0);
    assert.deepEqual(h.state.calls, []);
  }
  for (const change of [
    ({ state }) => {
      state.capabilities.sessionLocked = true;
    },
    ({ state }) => {
      state.capabilities.permissions.accessibility = false;
    },
    ({ state }) => {
      state.apps[0].pid = chrome.pid + 1;
    },
    ({ state }) => {
      state.apps.push({ ...state.apps[0] });
    },
    ({ state }) => {
      state.windows[0].title = "别的标签页";
    },
    ({ state }) => {
      state.windows.push({ ...state.windows[0] });
    },
    ({ mcp }) => {
      mcp.run = async () => [
        { type: "text", text: 'DSHSKY:{"error":"missing","nodes":[]}:END' },
      ];
    },
    ({ mcp }) => {
      mcp.run = async () =>
        Array(2).fill({ type: "text", text: 'DSHSKY:{"error":"missing"}:END' });
    },
  ]) {
    const h = fixture(chrome);
    change(h);
    await assert.rejects(
      h.client.observe(signal),
      (error) => error.code !== code,
    );
    assert.deepEqual(h.state.calls, []);
  }
  const { client, state } = fixture(chrome);
  await client.observe(signal);
  state.windows = [];
  await assert.rejects(client.observe(signal), (error) => error.code !== code);
  assert.deepEqual(state.calls, []);
});

test("keeps focused inputs and navigation controls in long documents", async () => {
  const { state, client } = fixture();
  state.rows.unshift(
    ...Array.from(
      { length: 130 },
      (_, i) => "- [4/" + i + '] Text "文档" bounds=[1,2,3,4]',
    ),
  );
  const { nodes } = await client.observe(signal);
  assert.ok(nodes.length <= 100);
  assert.ok(nodes.some((n) => n.id === "2/1" && n.typeable));
  assert.ok(nodes.some((n) => n.id === "1/2/-3"));
  assert.ok(nodes.some((n) => n.id === "2/2" && n.scrollable));
});

test("does not dispatch if a slow UIA read crosses a window change", async () => {
  const { client, state, window } = fixture();
  await client.observe(signal);
  window.getAccessibilityTree = () => {
    state.windows[0].title = "另一个页面";
    return state.rows.join("\n");
  };
  await assert.rejects(client.act({ kind: "click", id: "1/2/-3" }, signal));
  assert.equal(state.calls.length, 0);
});
