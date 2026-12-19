const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { createCuaWindow } = require("../plugins/dsh-sky/cua-window.mjs");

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

function fixture() {
  const state = {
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
      sessionLocked: false,
      permissions: { accessibility: true },
    },
    result: { dispatched: true },
  };
  const dispatch = (...args) => {
    state.calls.push(args);
    return state.result;
  };
  const window = {
    windowId: "123",
    async getAccessibilityTree(options) {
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
      return state.capabilities;
    },
    async findApps(path) {
      assert.equal(path, target.path);
      return state.apps;
    },
    async listApps() {
      return state.apps;
    },
    async getApp(id) {
      assert.equal(id, target.path);
      return {
        async getWindows() {
          return state.windows;
        },
        async getWindow(windowId) {
          assert.equal(windowId, "123");
          return window;
        },
      };
    },
  };
  const mcp = {
    async run(code, cancel) {
      cancel.throwIfAborted();
      state.commands.push(code);
      const blocks = [];
      const inspect = (text) =>
        blocks.push({ type: "text", text: text + "\n" });
      await vm.runInNewContext("(async () => {\n" + code + "\n})()", {
        cua,
        inspect,
      });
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
