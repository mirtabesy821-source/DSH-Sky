const test = require("node:test");
const assert = require("node:assert/strict");
const { installPreferences } = require("../plugins/opensky/src/preferences");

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
        f.warning = warning;
      },
    ],
  };
  const navigation = [];
  let component;
  const ctx = {
    slots: {
      inject(name, run) {
        assert.equal(name, "settings.section");
        return run();
      },
      register(meta, render) {
        assert.equal(meta.name, "settings.section");
        assert.equal(meta.id, "opensky");
        assert.equal(meta.label(), "Opensky");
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
    target: null,
    load: () => installPreferences(ctx, React, "", () => f.target),
    find: (query) =>
      find(component({ close: () => navigation.push("close") }), query),
    input: (name) =>
      f.find((node) => node.type === "input" && node.props.name === name),
    toggle: (name, checked) => f.input(name).onChange({ target: { checked } }),
  };
  return f;
}

const defaults = {
  readOut: false,
  duplex: false,
  background: true,
  direct: false,
  quick: null,
  motion: true,
};
const provider = { id: "voice", cloud: true, language: "zh", maxSeconds: 30 };

test("automatic sending and quick capture need a confirmed session, stay in memory and reset together", (t) => {
  const f = setup(t);
  const store = f.load();
  assert.equal(f.input("direct").disabled, true);
  assert.equal(f.input("quick").disabled, true);
  f.toggle("direct", true);
  assert.deepEqual(store.getSnapshot(), defaults);
  f.target = { sessionId: "one", provider };
  f.toggle("direct", true);
  f.toggle("quick", true);
  assert.deepEqual(store.getSnapshot(), {
    ...defaults,
    direct: true,
    directId: "one",
    quick: { sessionId: "one", id: "voice", language: "zh", cloud: true },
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

test("a stale session or changed transcription provider cannot inherit consent", (t) => {
  const f = setup(t);
  const store = f.load();
  for (const changed of [
    null,
    { sessionId: "two", provider },
    { sessionId: "one", provider: { ...provider, cloud: false } },
    { sessionId: "one", provider: { ...provider, language: "en" } },
    { sessionId: "one", provider: { ...provider, id: "another" } },
  ]) {
    f.target = { sessionId: "one", provider };
    f.toggle("quick", true);
    const direct = f.input("direct");
    f.target = changed;
    direct.onChange({ target: { checked: true } });
    assert.deepEqual(store.getSnapshot(), defaults);
    assert.match(f.warning, /改变/);
  }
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
    f.target = { sessionId: "one", provider: { ...provider, ...invalid } };
    assert.equal(f.input("quick").disabled, true);
    f.toggle("quick", true);
    assert.equal(store.getSnapshot().quick, null);
  }
});

test("disabled local storage shows an explicit notice without breaking in-memory changes", (t) => {
  const f = setup(t);
  f.storage.setItem = f.storage.getItem = () => {
    throw Error("access denied");
  };
  const store = f.load();
  assert.deepEqual(store.getSnapshot(), defaults);
  f.toggle("readOut", true);
  assert.equal(store.getSnapshot().readOut, true);
  assert.ok(f.find((node) => node.props?.role === "alert"));
  assert.equal(f.saved.size, 0);
});
