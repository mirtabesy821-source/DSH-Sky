const { test } = require("node:test");
const assert = require("node:assert/strict");
const { controlDesktop } = require("../plugins/dsh-sky/capture.mjs");
const {
  matchesApplication,
  parseLaunch,
} = require("../plugins/dsh-sky/actions.mjs");

test("a background button must stay inside the same visible window and be unobscured", () => {
  const d = desktop(note, wechat);
  const target = d.locate("在微信里搜索天气").target;
  d.win.WindowFromPoint = (p) => {
    assert.equal(p, 13n + (20n << 32n));
    return 101n;
  };
  assert.equal(d.inspect(target, { x: 13, y: 20 }).hwnd, 101n);
  assert.throws(() => d.inspect(target, { x: 0, y: 20 }));
  d.win.WindowFromPoint = () => 100n;
  assert.throws(() => d.inspect(target, { x: 13, y: 20 }), /遮挡/);
  d.state.items.get(101n).minimized = true;
  assert.throws(() => d.inspect(target));
  assert.deepEqual(d.state.activated, []);
});
function desktop(...windows) {
  const items = new Map(
    windows.map((item, i) => [
      BigInt(100 + i),
      {
        pid: 4000 + i,
        tid: 60 + i,
        klass: "Document",
        title: "示例 " + i,
        app: "Example.exe",
        ...item,
      },
    ]),
  );
  const state = {
    items,
    active: 100n,
    dpi: -2,
    opened: 0,
    closed: 0,
    enumerations: 0,
    activated: [],
  };
  const win = {
    inputActive: () => true,
    SetThreadDpiAwarenessContext(value) {
      const previous = state.dpi;
      state.dpi = value;
      return previous;
    },
    GetDesktopWindow: () => 1,
    GetShellWindow: () => 2,
    GetForegroundWindow: () => state.active,
    GetAncestor: (h) => items.get(h).parent ?? h,
    IsWindowVisible: (h) => !items.get(h).hidden,
    IsIconic: (h) => !!items.get(h).minimized,
    IsWindowEnabled: (h) => !items.get(h).disabled,
    GetWindow: (h, what) => {
      assert.equal(what, 4);
      return items.get(h).owner ?? 0;
    },
    GetWindowLongPtrW: (h, what) => {
      assert.equal(what, -20);
      return items.get(h).exStyle ?? 0;
    },
    GetWindowThreadProcessId(h, pid) {
      pid[0] = items.get(h).pid;
      return items.get(h).tid;
    },
    GetWindowDisplayAffinity(h, affinity) {
      affinity[0] = items.get(h).affinity ?? 0;
      return 1;
    },
    DwmGetWindowAttribute(h, n, cloaked) {
      cloaked[0] = items.get(h).cloaked ?? 0;
      return 0;
    },
    GetClassNameW: (h, b) => b.write(items.get(h).klass, "utf16le") / 2,
    GetWindowTextW: (h, b) => b.write(items.get(h).title, "utf16le") / 2,
    GetWindowRect(h, b) {
      [1, 2, 601, 802].forEach((n, i) => b.writeInt32LE(n, i * 4));
      return 1;
    },
    GetDpiForWindow: () => 96,
    appUserModelId: (h) => items.get(h).appUserModelId,
    OpenProcess(access, inherit, pid) {
      const item = [...items.values()].find((it) => it.pid === pid);
      if (!item || item.inaccessible) return 0;
      state.opened++;
      return item;
    },
    GetProcessTimes(item, created) {
      created.writeBigUInt64LE(item.start ?? 101n);
      return 1;
    },
    QueryFullProcessImageNameW(item, flags, b, n) {
      n[0] = b.write("C:\\Apps\\" + item.app, "utf16le") / 2;
      return 1;
    },
    CloseHandle() {
      state.closed++;
      return 1;
    },
    EnumWindows(callback, lParam) {
      state.enumerations++;
      for (const h of items.keys()) if (!callback(h, lParam)) return 0;
      return 1;
    },
    SetForegroundWindow(h) {
      state.activated.push(h);
      return 1;
    },
    PrintWindow() {
      assert.fail("discovery must not capture pixels");
    },
  };
  return { win, state, ...controlDesktop(null, win) };
}
const wechat = { app: "Weixin.exe", title: "微信" };
const note = { app: "Notepad.exe", title: "待办 - 记事本" };
const edge = {
  app: "msedge.exe",
  title: "资讯 - Microsoft Edge",
  appUserModelId: "MSEdge",
};
const chrome = {
  app: "chrome.exe",
  title: "测试 - Google Chrome",
  appUserModelId: "Chrome.Work.123",
};

test("bind Chrome and Edge by their selected HWND only and refuse a changed profile", () => {
  const d = desktop(note, chrome, edge);
  const read = [];
  d.win.appUserModelId = (hwnd) => {
    read.push(hwnd);
    return d.state.items.get(hwnd).appUserModelId;
  };
  assert.equal(d.locate("切换到记事本").target.appUserModelId, undefined);
  assert.equal(d.locate("在浏览器里搜索天气").reason, "ambiguous");
  assert.deepEqual(read, []);
  const target = d.locate("在 Chrome 里搜索天气").target;
  assert.equal(target.appUserModelId, chrome.appUserModelId);
  assert.deepEqual(read, [101n]);
  assert.equal(d.inspect(target).appUserModelId, chrome.appUserModelId);
  d.state.items.get(101n).appUserModelId = "Chrome.Other";
  assert.throws(() => d.activate(target), /变化/);
  assert.throws(() => d.inspect(target), /变化/);
  assert.deepEqual(d.state.activated, []);
  d.state.active = 102n;
  assert.equal(d.current().appUserModelId, "MSEdge");
  assert.equal(d.state.opened, d.state.closed);
});

test("an unset browser AppUserModelID keeps the exact process and HWND, while an unreadable property fails", () => {
  for (const app of [chrome, edge]) {
    const d = desktop({ ...app, appUserModelId: undefined });
    const target = d.current();
    assert.equal(target.appUserModelId, undefined);
    assert.equal(target.hwnd, 100n);
    assert.equal(target.pid, 4000);
    assert.equal(d.inspect(target).path, "C:\\Apps\\" + app.app);
    d.state.items.get(100n).appUserModelId = app.appUserModelId;
    assert.throws(() => d.inspect(target), /变化/);
    assert.throws(() => d.activate(target), /变化/);
    d.win.appUserModelId = () => {
      throw Error("无法读取属性");
    };
    assert.throws(() => d.current(), /无法读取属性/);
    assert.deepEqual(d.state.activated, []);
  }
});

test("ambiguous, malformed and mismatched browser identities never become selectors", () => {
  for (const appUserModelId of [
    null,
    "",
    "MSEdge",
    "Chrome\n",
    "Chrome.fake/1",
    "Chrome:login",
    "Chrome ",
    "Chrome." + "a".repeat(122),
  ]) {
    const d = desktop({ ...chrome, appUserModelId });
    assert.throws(() => d.current(), /浏览器/);
    assert.throws(() => d.locate("切换到 Chrome"), /浏览器/);
    assert.deepEqual(d.state.activated, []);
  }
});

test("PID or process replacement during shell identity reads aborts window selection", () => {
  for (const change of [
    { pid: 6000 },
    { start: 911n },
    { app: "msedge.exe" },
    { tid: 90 },
  ]) {
    const d = desktop(chrome);
    d.win.appUserModelId = (hwnd) => {
      Object.assign(d.state.items.get(hwnd), change);
      return chrome.appUserModelId;
    };
    assert.throws(() => d.current(), /变化/);
    assert.equal(d.state.closed, d.state.opened);
  }
});

test("an explicit target identifies one eligible window without activation or capture", () => {
  const d = desktop({ title: "微信" }, wechat, note, edge);
  for (const [goal, index] of [
    ["请帮我在微信里查找好友", 101n],
    ["在 WeChat 搜索联系人", 101n],
    ["切到记事本，填写文字", 102n],
    ["在浏览器里搜索天气", 103n],
    ["切换到 EDGE 浏览器", 103n],
    ["在 Example.exe 中点击更多", 100n],
    ["在标题为「待办 - 记事本」的窗口点击下一页", 102n],
    ["在「资讯 - Microsoft Edge」窗口点击下一页", 103n],
    ["go to Microsoft Edge", 103n],
  ]) {
    const result = d.locate(goal);
    assert.equal(result.kind, "found", goal);
    assert.equal(result.target.hwnd, index, goal);
    assert.equal(result.foreground, index === 100n);
    assert.equal(
      result.target.path,
      "C:\\Apps\\" + d.state.items.get(index).app,
    );
    assert.equal(result.target.started, 101n);
  }
  assert.equal(d.state.opened, d.state.closed);
  assert.equal(d.state.dpi, -2);
  assert.deepEqual(d.state.activated, []);
  assert.equal(parseLaunch("打开浏览器"), null);
  assert.equal(matchesApplication("浏览器", "msedge.exe"), true);
  assert.equal(matchesApplication("浏览器", "personalbrowser.exe"), false);
});
test("no explicit application uses the eligible foreground without reading other windows", () => {
  const d = desktop(note, wechat);
  for (const goal of [
    "滚动到下一页",
    "在当前窗口点击搜索",
    "输入「微信」",
    "点击微信图标",
    "搜索 edge",
  ]) {
    assert.deepEqual(
      d.locate(goal),
      { kind: "found", target: d.current(), foreground: true },
      goal,
    );
  }
  assert.equal(d.state.enumerations, 0);
  assert.equal(
    desktop({ app: "DeepSeek Harness.exe" }).locate("点击下一页").kind,
    "manual",
  );
});
test("ambiguous names or titles never pick the foreground as a tiebreaker", () => {
  const d = desktop(note, { ...note, title: "草稿" }, wechat, edge, {
    app: "Chrome.exe",
    title: "草稿",
  });
  for (const goal of [
    "在记事本搜索",
    "在浏览器搜索",
    "在「草稿」窗口输入",
    "在微信和 Edge 中查看",
  ]) {
    const result = d.locate(goal);
    assert.equal(result.kind, "manual", goal);
    assert.equal(result.reason, "ambiguous", goal);
    assert.ok(!("target" in result));
  }
  assert.equal(d.locate("在微信和 Edge 中查看", "微信").target.hwnd, 102n);
  assert.equal(d.locate("在微信和 Edge 中查看", "记事本").kind, "manual");
  assert.deepEqual(d.state.activated, []);
});
test("missing targets, unsupported app names, partial title matches and paths never default to another app", () => {
  const d = desktop(note, wechat);
  for (const goal of [
    "在 Edge 搜索",
    "在钉钉里查找微信",
    "切到另一应用",
    "在「待办」窗口输入",
    "在 Missing.exe 点击",
    "在 C:\\Tools\\Notepad.exe 操作",
    "打开知识库 knowledge",
    "在企业微信搜索",
    "在 QQ浏览器 搜索",
  ]) {
    assert.equal(d.locate(goal).kind, "manual", goal);
  }
  assert.deepEqual(
    d.locate("切换到微信并搜索", "微信").target,
    d.locate("微信").target,
  );
  assert.equal(d.locate("切换到 Edge").name, "Edge");
  assert.equal(d.locate("在「待办」窗口输入").title, "待办");
  assert.equal(d.locate("在 Edge 里打字").reason, "missing");
});
test("current-window commands and exact executable stems are recognized without prefix collisions", () => {
  const d = desktop(note, wechat, { app: "QQ.exe" }, edge);
  assert.equal(d.locate("在搜索框输入天气").target.hwnd, 100n);
  assert.equal(d.locate("在 QQ 里查看联系人").target.hwnd, 102n);
  assert.equal(d.locate("在 QQ浏览器 里查找").kind, "manual");
  assert.equal(d.locate("查看微信里的联系人").target.hwnd, 101n);
  assert.equal(d.locate("在微信读书搜索书名").kind, "manual");
  assert.equal(d.locate("查看企业微信里的联系人").kind, "manual");
  assert.equal(d.locate("在记事本里搜索 knowledge", "edge").kind, "manual");
  assert.equal(d.locate("在企业微信搜索", "微信").kind, "manual");
  assert.equal(d.locate("在 Edge 输入「微信」", "微信").kind, "manual");
  assert.equal(d.locate("在 Edge 搜索 微信", "微信").kind, "manual");
  assert.equal(
    d.locate("从记事本切换到 Edge", "Edge").target.app,
    "msedge.exe",
  );
  assert.equal(
    d.locate("go to Edge then switch to QQ", "QQ").target.app,
    "QQ.exe",
  );
  assert.equal(matchesApplication("foo.exe", "ｆｏｏ.exe"), false);
  assert.equal(d.locate("在 Notepad++ 点击更多").kind, "manual");
  assert.equal(d.locate("打开 Edge 在微信窗口中查找").kind, "manual");
});
test("semicolon boundaries can identify a named target without promoting quoted instructions", () => {
  const d = desktop(note, wechat, edge);
  for (const sep of ["；", ";"]) {
    const goal = "在微信" + sep + "Edge" + sep + "查看";
    assert.equal(d.locate(goal, "微信").target.app, wechat.app);
    assert.equal(d.locate(goal, "Edge").target.app, edge.app);
    assert.equal(d.locate(goal).kind, "manual");
    assert.equal(
      d.locate("在微信输入「文本" + sep + "Edge" + sep + "查看」", "Edge").kind,
      "manual",
    );
  }
});
test("selection excludes unavailable, protected and non-normal top-level windows", () => {
  for (const patch of [
    { hidden: true },
    { minimized: true },
    { affinity: 17 },
    { cloaked: 1 },
    { disabled: true },
    { inaccessible: true },
    { pid: process.pid },
    { parent: 999n },
    { owner: 300n },
    { exStyle: 0x80 },
    { exStyle: 0x8000000 },
    { klass: "#32770" },
    { title: "" },
    { title: "A\u202eB" },
    { title: "甲".repeat(250) },
  ]) {
    const d = desktop({ ...wechat, ...patch }, note);
    assert.equal(
      d.locate("微信").kind,
      "manual",
      JSON.stringify(patch, (_, v) => (typeof v === "bigint" ? String(v) : v)),
    );
    assert.equal(d.state.closed, d.state.opened);
  }
});
test("stale or incomplete discovery never selects a new target", () => {
  const d = desktop(note, wechat);
  d.win.EnumWindows = (fn) => {
    fn(101n);
    return 0;
  };
  assert.throws(() => d.locate("微信"));
  d.win.EnumWindows = (fn) => {
    fn(101n);
    d.state.active = 101n;
    return 1;
  };
  assert.throws(() => d.locate("微信"));
  d.win.inputActive = () => false;
  assert.throws(() => d.locate("微信"), /锁/);
  assert.equal(d.state.dpi, -2);
  assert.deepEqual(d.state.activated, []);
});
test("the foreground result leaves focus untouched even if activation was requested", () => {
  const d = desktop(note, wechat);
  const { target, foreground } = d.locate("记事本");
  assert.equal(foreground, true);
  assert.equal(d.activate(target), true);
  assert.deepEqual(d.state.activated, []);
  const other = d.locate("在微信搜索");
  assert.equal(other.foreground, false);
  assert.equal(d.activate(other.target), true);
  assert.deepEqual(d.state.activated, [101n]);
});
test("a selected identity cannot be reused after a title change or process restart", () => {
  const d = desktop(note, wechat);
  const t = d.locate("微信").target;
  d.state.items.get(101n).title = "另一个窗口";
  assert.throws(() => d.activate(t));
  d.state.items.get(101n).title = "微信";
  d.state.items.get(101n).start = 102n;
  assert.throws(() => d.activate(t));
  assert.deepEqual(d.state.activated, []);
});
