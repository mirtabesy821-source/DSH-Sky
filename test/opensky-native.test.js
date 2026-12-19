const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { Worker } = require("node:worker_threads");
const { test } = require("node:test");
const { startNative } = require("../plugins/opensky/native.mjs");

// Synthetic User32 queue. Tests never register a system shortcut.
function desktop(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  const port = new EventEmitter();
  const events = [];
  const calls = [];
  const messages = [];
  const bar = { visible: false };
  port.postMessage = (event) => events.push(event);
  port.close = () => calls.push("close");
  const windows = {
    RegisterHotKey(...args) {
      calls.push(args);
      return 1;
    },
    UnregisterHotKey: () => calls.push("unregister"),
    CreateWindowExW(style) {
      bar.style = style;
      return 7;
    },
    GetDpiForWindow: () => 96,
    SystemParametersInfoW(action, size, rect) {
      assert.equal(action, 0x30);
      rect.writeInt32LE(1200, 8);
      rect.writeInt32LE(800, 12);
      return 1;
    },
    SetWindowTextW(hwnd, text) {
      bar.text = text;
      return 1;
    },
    SetWindowPos(hwnd, after, x, y, width, height, flags) {
      Object.assign(bar, { x, y, width, height, flags, visible: true });
      return 1;
    },
    ShowWindow() {
      bar.visible = false;
    },
    IsWindowVisible: () => Number(bar.visible),
    WTSRegisterSessionNotification(hwnd, flags) {
      bar.monitoring = hwnd === 7 && flags === 0;
      return 1;
    },
    WTSUnRegisterSessionNotification() {
      bar.monitoring = false;
      return 1;
    },
    DestroyWindow: () => calls.push("destroy"),
    PeekMessageW(msg) {
      if (!messages.length) return 0;
      const [type, id = 0, hwnd = 0, chord = 0x4a0003] = messages.shift();
      msg.writeBigUInt64LE(BigInt(hwnd));
      msg.writeUInt32LE(type, 8);
      msg.writeBigUInt64LE(BigInt(id), 16);
      msg.writeUInt32LE(chord, 24);
      return 1;
    },
    DispatchMessageW() {},
    ...overrides,
  };
  startNative(port, windows);
  return {
    events,
    calls,
    bar,
    post: (msg) => port.emit("message", msg),
    deliver(...items) {
      messages.push(...items);
      t.mock.timers.tick(100);
    },
  };
}

test("only Ctrl+Alt+J wakes the Host, once per press, until disposal", (t) => {
  const { events, calls, post, deliver } = desktop(t);
  assert.deepEqual(events, [{ type: "ready" }]);
  assert.deepEqual(calls[0], [null, 1, 0x4003, 0x4a]);
  deliver([0x312, 2], [0x312, 1, 7], [0x312, 1, 0, 0x4b0003], [0x312, 1]);
  post({ type: "dispose" });
  deliver([0x312, 1]);
  assert.deepEqual(events, [{ type: "ready" }, { type: "wake" }]);
  assert.deepEqual(calls.slice(1), ["unregister", "destroy", "close"]);
});

test("a session lock or sleep hides the indicator and discards stale wake-ups", (t) => {
  const { events, post, bar, deliver } = desktop(t);
  assert.equal(bar.monitoring, true);
  for (const msg of [
    [0x2b1, 7, 7],
    [0x218, 4, 7],
  ]) {
    post({ type: "status", value: "listening" });
    deliver(msg, [0x312, 1]);
    assert.equal(bar.visible, false);
    assert.deepEqual(events.at(-1), { type: "suspend" });
  }
  post({ type: "status", value: "speaking" });
  t.mock.timers.setTime(10000);
  deliver([0x312, 1]);
  assert.equal(bar.visible, false);
  assert.deepEqual(events.at(-1), { type: "suspend" });
  post({ type: "dispose" });
  assert.equal(bar.monitoring, false);
});

test("a failed message pump disables the worker and releases the hotkey", (t) => {
  const { deliver, events, calls } = desktop(t, {
    PeekMessageW() {
      throw Error("native failure");
    },
  });
  deliver();
  assert.deepEqual(events.at(-1), {
    type: "unavailable",
    reason: "unsupported",
  });
  assert.deepEqual(calls.slice(1), ["unregister", "destroy", "close"]);
});

test("a fixed non-activating status bar can stop a task and hides on idle", (t) => {
  const { events, bar, post, deliver } = desktop(t);
  assert.equal(bar.visible, false);
  const labels = new Set();
  for (const value of [
    "listening",
    "transcribing",
    "sending",
    "working",
    "speaking",
  ]) {
    post({ type: "status", value });
    assert.equal(bar.visible, true);
    assert.ok(bar.style & 0x08000000);
    assert.ok(bar.style & 8);
    assert.ok(bar.flags & 0x10);
    assert.ok(bar.x > 600 && bar.x + bar.width < 1200 && bar.y < 50);
    assert.match(bar.text, /Opensky.*Ctrl\+Alt\+J/);
    labels.add(bar.text);
    assert.deepEqual(events.at(-1), { type: "shown", value });
  }
  assert.equal(labels.size, 5);
  deliver([0x201, 0, 7]);
  assert.deepEqual(events.at(-1), { type: "wake" });
  post({ type: "status", value: "idle" });
  assert.equal(bar.visible, false);
  deliver([0x201, 0, 7]);
  assert.deepEqual(events.at(-1), { type: "shown", value: "idle" });
  post({ type: "dispose" });
});

test("a conflicting shortcut releases only our window", (t) => {
  const { events, calls } = desktop(t, { RegisterHotKey: () => 0 });
  assert.deepEqual(events, [{ type: "unavailable", reason: "conflict" }]);
  assert.deepEqual(calls, ["destroy", "close"]);
});

test("a missing window prevents hotkey activation", (t) => {
  const { events, calls } = desktop(t, { CreateWindowExW: () => 0 });
  assert.deepEqual(events, [{ type: "unavailable", reason: "unsupported" }]);
  assert.deepEqual(calls, ["close"]);
});

test("the indicator is destroyed even if unregistering the shortcut fails", (t) => {
  const { events, calls, post, bar } = desktop(t, {
    UnregisterHotKey() {
      throw Error("native failure");
    },
  });
  post({ type: "dispose" });
  assert.equal(bar.monitoring, false);
  assert.deepEqual(calls.slice(1), ["destroy", "close"]);
  assert.deepEqual(events.at(-1), {
    type: "unavailable",
    reason: "unsupported",
  });
});

test("failure to show a status releases the shortcut without acknowledging", (t) => {
  const { events, calls, post } = desktop(t, { SetWindowPos: () => 0 });
  post({ type: "status", value: "listening" });
  post({ type: "dispose" });
  assert.deepEqual(events, [
    { type: "ready" },
    { type: "unavailable", reason: "unsupported" },
  ]);
  assert.deepEqual(calls.slice(1), ["unregister", "destroy", "close"]);
});

test("arbitrary strings never reach the window", (t) => {
  const { events, post, bar } = desktop(t);
  post({ type: "status", value: "private transcript" });
  assert.equal(bar.text, undefined);
  assert.deepEqual(events.at(-1), {
    type: "unavailable",
    reason: "unsupported",
  });
});

test("a worker refuses an untrusted Host anchor before loading native code", async () => {
  const worker = new Worker(require.resolve("../plugins/opensky/native.mjs"), {
    workerData: { anchor: __filename },
  });
  const events = [];
  worker.on("message", (msg) => events.push(msg));
  const [code] = await once(worker, "exit");
  assert.equal(code, 0);
  assert.deepEqual(events, [{ type: "unavailable", reason: "unsupported" }]);
});
