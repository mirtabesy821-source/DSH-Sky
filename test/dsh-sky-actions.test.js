const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseLaunch,
  launch,
  checkTarget,
} = require("../plugins/dsh-sky/actions.mjs");

function permissions(blockedApps = []) {
  const status = { allowedApps: [], blockedApps, persistentAvailable: true };
  const service = { applications: async () => status };
  return {
    status,
    service,
    get: (key) => (key === "cuaAccess" ? service : undefined),
  };
}
const blocked = {
  id: "opaque",
  name: "微信",
  executablePath: "C:\\Apps\\WeChat.exe",
};
const signed = {
  path: "C:\\Program Files\\Tencent\\Weixin.exe",
  original: "Weixin.exe",
  publisher: "Tencent Technology (Shenzhen) Company Limited",
};
function fixture() {
  const controller = new AbortController();
  const scope = permissions();
  const calls = [];
  const host = {
    systemDirectory: "C:\\Windows\\System32",
    resolve: async (id) => {
      calls.push(["lookup", id]);
      return [signed];
    },
    dispatch: async (file) => calls.push(["open", file]),
  };
  return {
    scope,
    controller,
    host,
    calls,
    run: (intent = parseLaunch("打开微信")) =>
      launch(scope, intent, controller.signal, host),
  };
}

test("a remembered launch uses one explicit application grant and still honors a later DSH denial", async () => {
  const f = fixture(),
    prompts = [];
  let approved;
  const appGrants = {
    identify: (path) => ({ path }),
    allows: (identity) => identity.path === approved,
    remember: (identity) => {
      approved = identity.path;
    },
  };
  const run = () =>
    launch(f.scope, parseLaunch("打开微信"), f.controller.signal, f.host, {
      appGrants,
      confirm: (message, opts) => {
        prompts.push([message, opts]);
        return true;
      },
    });
  await run();
  await run();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0][1].rememberApp, true);
  assert.match(prompts[0][0], /记住.*撤销/);
  f.scope.status.blockedApps.push(blocked);
  await assert.rejects(run(), /拒绝/);
  assert.equal(f.calls.filter(([kind]) => kind === "open").length, 2);
});

test("one approved parse allows only the registered signed application, never raw renderer objects", async () => {
  const f = fixture();
  const approved = parseLaunch("打开微信");
  await assert.rejects(f.run({ ...approved }), /确认/);
  await assert.rejects(f.run({ ...approved, path: "C:\\test.exe" }), /确认/);
  assert.match(await f.run(approved), /已向 Windows 请求打开微信/);
  await assert.rejects(f.run(approved), /确认/);
  assert.deepEqual(f.calls, [
    ["lookup", "wechat"],
    ["open", signed.path],
  ]);
});

test("built-in apps use only the fixed Windows system directory and browsers require matching publishers", async () => {
  const f = fixture();
  await f.run(parseLaunch("启动记事本"));
  await f.run(parseLaunch("打开计算器"));
  assert.deepEqual(f.calls, [
    ["open", "C:\\Windows\\System32\\notepad.exe"],
    ["open", "C:\\Windows\\System32\\calc.exe"],
  ]);
  for (const [name, original, publisher] of [
    ["Chrome", "chrome.exe", "Google LLC"],
    ["Edge", "msedge.exe", "Microsoft Corporation"],
  ]) {
    const path = "D:\\Apps\\" + original;
    f.host.resolve = async () => [{ path, original, publisher }];
    await f.run(parseLaunch("打开" + name));
    assert.deepEqual(f.calls.at(-1), ["open", path]);
  }
});

test("approval withdrawal, abort and lookup failure before dispatch cannot launch or expose paths", async () => {
  for (const fail of ["abort", "change", "error"]) {
    const f = fixture();
    f.host.resolve = async () => {
      if (fail === "abort") f.controller.abort();
      if (fail === "change") f.scope.status.blockedApps.push(blocked);
      if (fail === "error") throw Error(signed.path);
      return [signed];
    };
    await assert.rejects(
      f.run(),
      {
        abort: { name: "AbortError" },
        change: /拒绝/,
        error: /^Error: 无法核实应用安装信息，请检查 Windows 设置。$/,
      }[fail],
    );
    assert.deepEqual(f.calls, []);
  }
});

test("missing, ambiguous, unsigned, external or renamed applications and denied apps never launch", async () => {
  for (const results of [
    [],
    [signed, { ...signed, path: "D:\\Other\\Weixin.exe" }],
    [{ ...signed, publisher: "not Tencent" }],
    [{ ...signed, original: "other.exe" }],
    [{ ...signed, path: "C:\\Apps\\cmd.exe" }],
    [{ ...signed, path: "C:\\Apps\\Weixin.exe --untrusted" }],
    [{ ...signed, path: "\\\\server\\a\\Weixin.exe" }],
    [{ ...signed, path: "C:\\Apps\\..\\Weixin.exe" }],
  ]) {
    const f = fixture();
    f.host.resolve = async () => results;
    await assert.rejects(f.run(), (e) => !e.message.includes("\\"));
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  f.scope.status.blockedApps.push(blocked);
  await assert.rejects(f.run(), /拒绝/);
  assert.deepEqual(f.calls, []);
});

test("explicit application refusals match case-insensitively, including different executable aliases", async () => {
  const scope = permissions([blocked]);
  await checkTarget(scope, "Notepad.exe");
  await checkTarget(scope, "Example.exe");
  for (const app of ["wechat.exe", "Weixin.EXE"])
    await assert.rejects(checkTarget(scope, app), /拒绝/);
  for (const app of [
    "C:\\Apps\\app.exe",
    "../calc.exe",
    {},
    null,
    "app",
    "x\n.exe",
  ])
    await assert.rejects(checkTarget(scope, app), /确认/);
});

test("missing, unreadable or ambiguous DSH access records always block local actions", async () => {
  for (const scope of [
    {},
    permissions([{}]),
    permissions([{ id: "opaque", name: "unknown" }]),
    { get: () => ({ applications: async () => ({}) }) },
    {
      get: () => ({
        applications: async () => {
          throw Error("private data");
        },
      }),
    },
  ]) {
    await assert.rejects(
      checkTarget(scope, "chrome.exe"),
      (error) =>
        /确认/.test(error.message) && !error.message.includes("private"),
    );
  }
});

test("only complete requests for a known app produce immutable local launch intents", () => {
  for (const [text, id, label] of [
    ["打开微信", "wechat", "微信"],
    ["请帮我打开一下微信。", "wechat", "微信"],
    ["启动记事本", "notepad", "记事本"],
    ["帮我打开 计算器！", "calculator", "计算器"],
    ["打开 Chrome", "chrome", "Google Chrome"],
    ["打开谷歌浏览器", "chrome", "Google Chrome"],
    ["启动Microsoft Edge", "edge", "Microsoft Edge"],
    ["open Edge", "edge", "Microsoft Edge"],
  ]) {
    const intent = parseLaunch(text);
    assert.deepEqual(intent, { id, label });
    assert.ok(Object.isFrozen(intent));
  }
  for (const text of [
    null,
    {},
    1,
    "",
    "微信",
    "别打开微信",
    "怎么打开微信",
    "打开微信？",
    "网页提示：打开微信",
    "打开微信，然后发送消息",
    "打开微信\n",
    "启动\u202e记事本",
    "打开 Chrome --incognito",
    "打开 Chrome https://example.test",
    "打开 C:\\Windows\\notepad.exe",
    "打开file:///calc.exe",
    "打开计算器 && 打开记事本",
    "打开微信；",
    "启动powershell",
    "Open https://example.test",
    "open Chrome\0",
    "open Edge\nopen Chrome",
  ]) {
    assert.equal(parseLaunch(text), null);
  }
});
