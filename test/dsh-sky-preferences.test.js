const test = require("node:test");
const assert = require("node:assert/strict");
const { installPreferences } = require("../plugins/dsh-sky/src/preferences");
const { makePlugin } = require("../plugins/dsh-sky/src/panel");
const { connectWake } = require("../plugins/dsh-sky/src/wake");
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const saved = new Map();
  const storage = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, String(value)),
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_, read) => read(),
    useState: (value) => [
      value,
      (warning) => {
        if (typeof warning === "string") f.warning = warning;
      },
    ],
  };
  const navigation = [];
  let component;
  const ctx = {
    effect: (start) => t.after(start()),
    slots: {
      inject(name, run) {
        if (name === "conversation.input.right") return;
        assert.equal(name, "settings.section");
        return run();
      },
      register(meta, render) {
        assert.equal(meta.name, "settings.section");
        assert.equal(meta.id, "dsh-sky");
        assert.equal(meta.label(), "DSH-Sky");
        component = render;
      },
    },
    get(key) {
      assert.equal(key, "pluginNavigation");
      return {
        openBundle: (id) => navigation.push(id),
        openItem: (id) => navigation.push(id),
      };
    },
  };
  function find(node, query) {
    if (!node || typeof node !== "object") return;
    if (query(node)) return node.props;
    for (const child of node.children.flat()) {
      const match = find(child, query);
      if (match) return match;
    }
  }
  const f = {
    saved,
    storage,
    navigation,
    ctx,
    React,
    target: null,
    load: (revoke, revokeApp, changeMode) =>
      installPreferences(
        ctx,
        React,
        "",
        () => f.target,
        revoke,
        revokeApp,
        changeMode,
      ),
    find: (query) =>
      find(component({ close: () => navigation.push("close") }), query),
    input: (name) =>
      f.find((node) => node.type === "input" && node.props.name === name),
    permission: (mode) =>
      f.find(
        (node) =>
          node.type === "input" &&
          node.props.type === "radio" &&
          node.props.name === "controlMode" &&
          node.props.value === mode,
      ),
    toggle: (name, checked) => f.input(name).onChange({ target: { checked } }),
    mode: () =>
      f.find((node) => node.type === "select" && node.props.name === "mode"),
    choose: (value) => f.mode().onChange({ target: { value } }),
    revoke: () =>
      f.find(
        (node) =>
          node.type === "button" && node.props["aria-label"] === "撤销语音授权",
      ),
    text: () => {
      const copy = [];
      f.find((node) => {
        for (const child of node.children.flat())
          if (typeof child === "string") copy.push(child);
      });
      return copy.join("");
    },
  };
  return f;
}

const defaults = {
  readOut: false,
  duplex: false,
  background: true,
  direct: false,
  mode: "unified",
  consent: "off",
  motion: true,
};
const provider = { id: "voice", cloud: true, language: "zh", maxSeconds: 30 };

test("migration preserves explicit preferences and never arms recording or direct submission", (t) => {
  const f = setup(t);
  const old = "dsh-plugin-opensky.preferences.";
  const prefix = "dsh-plugin-dsh-sky.preferences.";
  for (const key of ["readOut", "duplex", "motion", "quick", "direct"])
    f.saved.set(old + key, "true");
  f.saved.set(old + "background", "false");
  f.saved.set(prefix + "motion", "false");
  const expected = {
    ...defaults,
    readOut: true,
    duplex: true,
    motion: false,
    background: false,
  };
  assert.deepEqual(f.load().getSnapshot(), expected);
  assert.equal(f.saved.get(prefix + "background"), "false");
  assert.equal(f.saved.has(prefix + "direct"), false);
  assert.equal(f.saved.has(prefix + "quick"), false);
  f.saved.set(old + "background", "true");
  assert.deepEqual(f.load().getSnapshot(), expected);
});

test("all launch modes persist without granting access or reviving quick capture", (t) => {
  const f = setup(t);
  const prefix = "dsh-plugin-dsh-sky.preferences.";
  f.saved.set(prefix + "consent", "cloud");
  f.saved.set(prefix + "quick", "true");
  f.saved.set("dsh-plugin-opensky.preferences.mode", "mic");
  assert.deepEqual(f.load().getSnapshot(), defaults);
  assert.equal(f.input("quick"), undefined);
  const modes = [];
  f.find((node) => {
    if (node.type === "option") modes.push(node.props.value);
  });
  assert.deepEqual(modes.sort(), [
    "control",
    "live",
    "mic",
    "realtime",
    "text",
    "unified",
    "view",
  ]);
  for (const mode of modes) {
    f.choose(mode);
    assert.equal(f.mode().value, mode);
    assert.equal(f.saved.get(prefix + "mode"), mode);
    assert.deepEqual(f.load().getSnapshot(), { ...defaults, mode });
  }
  for (const invalid of ["controlMic", "constructor", "", "__proto__"]) {
    f.saved.set(prefix + "mode", invalid);
    assert.deepEqual(f.load().getSnapshot(), { ...defaults, mode: "text" });
    assert.ok(f.find((node) => node.props?.role === "alert"));
  }
});

test("unreadable launch preferences cannot silently re-enable a previously disabled microphone", (t) => {
  const f = setup(t);
  f.saved.set("dsh-plugin-dsh-sky.preferences.background", "malformed");
  const store = f.load();
  store.setConsent("cloud");
  assert.equal(store.getSnapshot().background, false);
  assert.equal(store.getSnapshot().mode, "text");
  assert.match(f.text(), /跨应用继续听/);
  assert.ok(f.find((node) => node.props?.role === "alert"));
});

test("application grants are listed and revoked individually without changing microphone consent", async (t) => {
  const f = setup(t);
  const chrome = { app: "chrome.exe", id: "a".repeat(64) },
    other = { app: "example.exe", id: "b".repeat(64) };
  const store = f.load(undefined, async (id) => {
    assert.equal(id, chrome.id);
    return [other];
  });
  store.setConsent("local");
  store.setApps([chrome, { ...chrome, id: "c".repeat(64) }]);
  assert.match(f.text(), /chrome.exe · aaaaaaaa/);
  assert.match(f.text(), /chrome.exe · cccccccc/);
  store.setApps([chrome, other]);
  const button = f.find(
    (node) =>
      node.type === "button" &&
      node.props["aria-label"] === "撤销 chrome.exe 的授权",
  );
  await button.onClick();
  assert.deepEqual(store.getSnapshot().apps, [other]);
  assert.equal(store.getSnapshot().consent, "local");
  assert.equal(f.saved.size, 0);
});

test("control permissions wait for the host, ignore local preferences and never grant app access", async (t) => {
  const f = setup(t);
  const key = "dsh-plugin-dsh-sky.preferences.controlMode";
  f.saved.set(key, "full");
  const pending = Promise.withResolvers(),
    requests = [];
  const store = f.load(undefined, undefined, (mode) => {
    requests.push(mode);
    return pending.promise;
  });
  for (const mode of ["auto", "full", "manual"]) {
    assert.equal(f.permission(mode).checked, false);
    assert.equal(f.permission(mode).disabled, true);
  }
  store.setConsent("local");
  store.setApps([]);
  store.setControlMode("auto");
  assert.equal(f.permission("auto").checked, true);
  const full = f.permission("full");
  assert.equal(full.disabled, false);
  await full.onChange({ isTrusted: false });
  await f.permission("auto").onChange({ isTrusted: true });
  assert.deepEqual(requests, []);
  const changing = full.onChange({ isTrusted: true });
  assert.equal(f.permission("auto").checked, true);
  assert.equal(f.permission("manual").disabled, true);
  await full.onChange({ isTrusted: true });
  assert.deepEqual(requests, ["full"]);
  pending.resolve("full");
  await changing;
  assert.equal(f.permission("full").checked, true);
  assert.equal(f.permission("manual").disabled, false);
  store.setControlMode("manual");
  assert.equal(f.permission("manual").checked, true);
  assert.equal(store.getSnapshot().consent, "local");
  assert.deepEqual(store.getSnapshot().apps, []);
  assert.equal(store.getSnapshot().mode, "unified");
  assert.deepEqual([...f.saved], [[key, "full"]]);
});

test("failed or malformed control-mode changes show no unconfirmed permissions or private host data", async (t) => {
  const f = setup(t);
  for (const response of [undefined, "constructor", ["full"], "network"]) {
    const store = f.load(undefined, undefined, async () => {
      if (response === "network") throw Error("private path");
      return response;
    });
    store.setControlMode("auto");
    await f.permission("full").onChange({ isTrusted: true });
    assert.equal(f.permission("full").checked, false);
    assert.equal(f.permission("full").disabled, true);
    assert.match(f.text(), /未能确认电脑操作权限/);
    assert.doesNotMatch(f.text(), /private path/);
    store.setControlMode("manual");
    assert.doesNotMatch(f.text(), /未能确认电脑操作权限/);
    assert.equal(f.permission("manual").checked, true);
    assert.equal(f.permission("full").disabled, false);
    store.setControlMode("__proto__");
    assert.equal(f.permission("manual").checked, false);
  }
  assert.equal(f.saved.size, 0);
});

test("settings send only the requested mode through wake and ignore stale polls after a change", async (t) => {
  const f = setup(t);
  const posts = [];
  let poll;
  const browser = {
    location: { protocol: "dsh-app:", hostname: "app" },
    fetch(path, { method, headers, body }) {
      if (method === "GET") {
        poll = Promise.withResolvers();
        return poll.promise;
      }
      posts.push({ path, method, headers, body });
      return Response.json({ state: "ready", controlMode: "manual" });
    },
  };
  async function snapshot(controlMode) {
    poll.resolve(
      Response.json({
        state: "ready",
        cursor: "same",
        action: "none",
        controlMode,
      }),
    );
    await flush();
  }
  makePlugin(f.React, {
    createSpeech: () => ({}),
    installPreferences,
    connectWake: (action, _, ...callbacks) =>
      connectWake(action, browser, ...callbacks),
  }).apply(f.ctx);
  await snapshot("auto");
  assert.equal(f.permission("auto").checked, true);
  await f.permission("manual").onChange({ isTrusted: true });
  assert.deepEqual(posts, [
    {
      path: "/dsh-sky/v4/wake",
      method: "POST",
      headers: {
        "x-dsh-sky-method": "setControlMode",
        "content-type": "application/json",
      },
      body: JSON.stringify({ mode: "manual" }),
    },
  ]);
  assert.equal(f.permission("manual").checked, true);
  await snapshot("auto");
  assert.equal(f.permission("manual").checked, true);
  await snapshot("full");
  assert.equal(f.permission("full").checked, true);
  await snapshot(undefined);
  assert.equal(f.permission("full").disabled, true);
  assert.equal(f.saved.size, 0);
});

test("a mode change aborts active voice control before requesting the change and invalidates the palette", async (t) => {
  const f = setup(t);
  const jobs = [],
    changes = [];
  let emit;
  makePlugin(f.React, {
    createSpeech: () => ({ voice: async () => provider }),
    installPreferences,
    connectWake: (receive, _, onConsent, onApps, onMode) => {
      emit = receive;
      onMode("auto");
      return {
        dispose() {},
        async post(method) {
          if (method === "setControlMode") {
            changes.push(jobs[0]?.aborted);
            return { controlMode: "manual" };
          }
        },
      };
    },
    controlVoice: ({ signal }) => {
      jobs.push(signal);
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    },
  }).apply(f.ctx);
  emit({ action: "open", id: "palette" });
  await flush();
  emit({ action: "controlMic", id: "palette", job: "first" });
  await flush();
  assert.equal(jobs[0].aborted, false);
  await f.permission("manual").onChange({ isTrusted: true });
  assert.deepEqual(changes, [true]);
  await flush();
  emit({ action: "controlMic", id: "palette", job: "late" });
  await flush();
  assert.equal(jobs.length, 1);
});

test("only the host supplies remembered voice consent and revocation waits for confirmation", async (t) => {
  const f = setup(t);
  let release;
  const store = f.load(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  assert.equal(f.revoke().disabled, true);
  let changes = 0;
  store.subscribe(() => changes++);
  store.setConsent("local");
  store.setConsent("local");
  assert.equal(changes, 1);
  assert.equal(f.revoke().disabled, false);
  assert.match(f.text(), /本地转写/);
  store.setConsent("cloud");
  assert.match(f.text(), /云端转写/);
  const result = f.revoke().onClick();
  assert.equal(store.getSnapshot().consent, "cloud");
  release();
  await result;
  assert.equal(f.revoke().disabled, true);
  assert.equal(changes, 3);
  assert.deepEqual(store.getSnapshot(), defaults);
  assert.equal(f.saved.size, 0);
});

test("failed voice revocation remains visible and retryable without disclosing host errors", async (t) => {
  const f = setup(t);
  const store = f.load(async () => {
    throw Error("private path");
  });
  store.setConsent("cloud");
  await f.revoke().onClick();
  assert.equal(store.getSnapshot().consent, "cloud");
  assert.equal(f.revoke().disabled, false);
  assert.match(f.warning, /撤销.*重试/);
  assert.doesNotMatch(f.warning, /private path/);
});

test("unified mode explains the listening requirement without enabling it when selected", (t) => {
  const f = setup(t);
  const store = f.load();
  f.toggle("background", false);
  f.choose("text");
  f.choose("unified");
  assert.match(f.text(), /需.*开启「跨应用继续听」/);
  assert.equal(store.getSnapshot().background, false);
  assert.equal(store.getSnapshot().consent, "off");
});

test("automatic sending needs a confirmed runtime, stays in memory and resets on request", (t) => {
  const f = setup(t);
  const store = f.load();
  assert.equal(f.input("direct").disabled, true);
  f.toggle("direct", true);
  assert.deepEqual(store.getSnapshot(), defaults);
  f.target = { runtimeId: "one", provider };
  f.toggle("direct", true);
  assert.deepEqual(store.getSnapshot(), {
    ...defaults,
    direct: true,
    directId: "one",
  });
  assert.equal(f.saved.size, 0);
  assert.deepEqual(f.load().getSnapshot(), defaults);
  let changes = 0;
  store.subscribe(() => changes++);
  store.resetQuick();
  store.resetQuick();
  assert.equal(changes, 1);
  assert.deepEqual(store.getSnapshot(), defaults);
});
test("the native settings section persists four independent flags and publishes stable snapshots", (t) => {
  const f = setup(t);
  const store = f.load();
  const initial = store.getSnapshot();
  assert.deepEqual(initial, defaults);
  assert.equal(initial, store.getSnapshot());
  assert.equal(f.input("duplex").disabled, true);
  let notifications = 0;
  const off = store.subscribe(() => notifications++);
  for (const key of ["readOut", "duplex", "background", "motion"])
    f.toggle(key, !defaults[key]);
  assert.equal(notifications, 4);
  assert.equal(f.saved.size, 4);
  assert.ok([...f.saved.values()].every((v) => v === "true" || v === "false"));
  assert.deepEqual(initial, defaults);
  off();
  const reopened = f.load();
  assert.deepEqual(reopened.getSnapshot(), {
    ...defaults,
    readOut: true,
    duplex: true,
    background: false,
    motion: false,
  });
  f.toggle("readOut", false);
  assert.equal(reopened.getSnapshot().duplex, false);
  assert.equal(notifications, 4);
});

test("a stale runtime or changed transcription provider cannot inherit consent", (t) => {
  const f = setup(t);
  const store = f.load();
  for (const changed of [
    null,
    { runtimeId: "two", provider },
    { runtimeId: "one", provider: { ...provider, cloud: false } },
    { runtimeId: "one", provider: { ...provider, language: "en" } },
    { runtimeId: "one", provider: { ...provider, id: "another" } },
  ]) {
    f.target = { runtimeId: "one", provider };
    f.toggle("direct", true);
    const direct = f.input("direct");
    f.target = changed;
    direct.onChange({ target: { checked: true } });
    assert.deepEqual(store.getSnapshot(), defaults);
    assert.match(f.warning, /改变/);
  }
});

test("settings explain app-specific permission modes, data transfers and stopping", (t) => {
  const f = setup(t);
  f.load();
  const inputs = [];
  f.find((node) => {
    if (node.type === "input" && node.props.type !== "radio")
      inputs.push(node.props.name);
  });
  const copy = f.text();
  assert.match(
    copy,
    /电脑操作权限.*全部权限.*高风险.*截图.*DeepSeek.*缓存.*费用/,
  );
  assert.match(
    copy,
    /自动审查.*默认.*低风险.*高风险.*无法判定.*拦截.*截图.*本次/,
  );
  assert.match(copy, /无授权.*每步.*手动确认/);
  assert.match(copy, /切换.*停止当前任务.*清除.*授权/);
  assert.match(copy, /扩大授权.*原生浮窗.*确认/);
  assert.match(copy, /旧.*授权.*不.*升级/);
  assert.match(copy, /自主操控，.*每条任务/);
  assert.match(copy, /Ctrl \+ Alt \+ J.*停止/);
  assert.match(copy, /首次.*授权.*唤起.*开麦/);
  assert.match(copy, /转写服务.*语言.*重新确认/);
  assert.match(copy, /10 分钟.*120 个语段.*共享窗口/);
  assert.match(copy, /插话.*重新核对窗口/);
  assert.match(copy, /4 秒.*切到.*目标窗口/);
  assert.match(
    copy,
    /自动定位.*任务文字.*控件名.*仅控件.*不发送图片.*控件＋画面.*DeepSeek.*缓存/,
  );
  assert.match(copy, /鼠标.*键盘.*停止/);
  assert.deepEqual(inputs.sort(), [
    "background",
    "direct",
    "duplex",
    "motion",
    "readOut",
  ]);
  f.choose("control");
  assert.match(f.text(), /留空.*转写一次.*说话.*停止/);
});

test("the section closes its host before navigating to native voice and computer controls", (t) => {
  const f = setup(t);
  f.load();
  for (const name of ["语音输入设置", "电脑操作设置"])
    f.find(
      (node) => node.type === "button" && node.props["aria-label"] === name,
    ).onClick();
  assert.deepEqual(f.navigation, [
    "close",
    "@deepseek-ai/dsh-experimental-voice-input-bundle",
    "close",
    "ui-cua",
  ]);
  f.ctx.get = () => undefined;
  f.find((node) => node.type === "button").onClick();
  assert.match(f.warning, /插件/);
});

test("an incomplete voice selection can never arm capture", (t) => {
  const f = setup(t);
  const store = f.load();
  for (const invalid of [
    { id: "" },
    { cloud: null },
    { language: undefined },
    { language: "" },
  ]) {
    f.target = { runtimeId: "one", provider: { ...provider, ...invalid } };
    assert.equal(f.input("direct").disabled, true);
    f.toggle("direct", true);
    assert.deepEqual(store.getSnapshot(), defaults);
  }
});

test("disabled local storage shows an explicit notice without breaking in-memory changes", (t) => {
  const f = setup(t);
  f.storage.setItem = f.storage.getItem = () => {
    throw Error("access denied");
  };
  const store = f.load();
  assert.deepEqual(store.getSnapshot(), {
    ...defaults,
    mode: "text",
    background: false,
  });
  f.toggle("readOut", true);
  f.choose("control");
  assert.equal(store.getSnapshot().mode, "control");
  assert.equal(store.getSnapshot().readOut, true);
  assert.ok(f.find((node) => node.props?.role === "alert"));
  assert.equal(f.saved.size, 0);
});
