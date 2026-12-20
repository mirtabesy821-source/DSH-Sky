const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { Worker } = require("node:worker_threads");
const { test } = require("node:test");
const { startNative } = require("../plugins/dsh-sky/native.mjs");

// Synthetic User32 queue. Tests never register a system shortcut.
function desktop(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  const port = new EventEmitter();
  const events = [];
  const calls = [];
  const messages = [];
  const bar = { visible: false, dpi: -2, drawn: [], windows: new Map() };
  let uid = 6;
  port.postMessage = (event) => events.push(event);
  port.close = () => calls.push("close");
  const windows = {
    RegisterHotKey(...args) {
      calls.push(args);
      return 1;
    },
    UnregisterHotKey: () => calls.push("unregister"),
    CreateWindowExW(style, kind, text) {
      const id = ++uid;
      if (id === 7) bar.style = style;
      else bar.windows.set(id, { kind, text, style });
      return id;
    },
    GetDpiForWindow: () => 96,
    SetThreadDpiAwarenessContext(value) {
      const previous = bar.dpi;
      bar.dpi = value;
      return previous;
    },
    CreateCompatibleDC: () => 12,
    CreateBitmap(w, h, planes, depth, pixels) {
      bar.pixels = pixels;
      return 13;
    },
    CreateFontW(height) {
      bar.font = -height;
      return 14;
    },
    SelectObject: () => 15,
    text: {
      measure(text, size, _bold, spacing, scale) {
        return (
          Array.from(text).reduce(
            (sum, c) =>
              sum + (c.charCodeAt(0) > 255 ? size : size * 0.52) + spacing,
            0,
          ) * scale
        );
      },
      draw(_image, labels, scale) {
        for (const { text, size } of labels) {
          bar.font = size * scale;
          bar.drawn.push(text);
        }
      },
      dispose() {
        bar.disposed = true;
      },
    },
    DeleteDC: () => 1,
    DeleteObject: () => 1,
    UpdateLayeredWindow: () => 1,
    SystemParametersInfoW(action, size, rect) {
      assert.equal(action, 0x30);
      rect.writeInt32LE(1200, 8);
      rect.writeInt32LE(800, 12);
      return 1;
    },
    SetWindowTextW(hwnd, text) {
      if (hwnd === 7) bar.text = text;
      else bar.windows.get(hwnd).text = text;
      return 1;
    },
    SendMessageW: () => 1,
    SetCue: () => 1,
    GetWindowTextW(hwnd, buffer) {
      return buffer.write(bar.windows.get(hwnd).text, "utf16le") / 2;
    },
    SetWindowPos(hwnd, after, x, y, width, height, flags) {
      Object.assign(hwnd === 7 ? bar : bar.windows.get(hwnd), {
        x,
        y,
        width,
        height,
        flags,
        visible: true,
      });
      return 1;
    },
    ShowWindow() {
      bar.visible = false;
    },
    IsWindowVisible: (hwnd) =>
      Number(hwnd === 7 ? bar.visible : bar.windows.get(hwnd)?.visible),
    WTSRegisterSessionNotification(hwnd, flags) {
      bar.monitoring = hwnd === 7 && flags === 0;
      return 1;
    },
    WTSUnRegisterSessionNotification() {
      bar.monitoring = false;
      return 1;
    },
    DestroyWindow: (hwnd) =>
      hwnd === 7 ? calls.push("destroy") : bar.windows.delete(hwnd),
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
  const id = "359be57a-7470-42ef-89dc-64cd16b99957";
  post({ type: "palette", id, value: "open", mode: "loading" });
  const labels = new Set();
  for (const value of [
    "choosing",
    "sharing",
    "seeing",
    "controlling",
    "operating",
    "duplex",
    "sharingDuplex",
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
    assert.ok(Math.abs(bar.x + bar.width / 2 - 600) <= 0.5);
    assert.ok(
      bar.y >= 0 && bar.y <= 16 && bar.width <= 300 && bar.height <= 42,
    );
    assert.ok(bar.style & 0x80000);
    assert.equal(bar.style & 0x20, 0);
    assert.equal(bar.pixels[0], 0);
    assert.equal(
      bar.pixels[Math.floor(bar.height / 2) * bar.width + 2] >>> 24,
      255,
    );
    assert.ok(!bar.drawn.at(-1).includes("Ctrl+Alt+J"));
    assert.ok(bar.text.includes(bar.drawn.at(-1)));
    const center = Math.floor(bar.height / 2) * bar.width;
    assert.equal(bar.pixels[center + 8], 0xffffffff);
    assert.equal(bar.pixels[Math.floor(bar.width / 2)], 0xffccd2dc);
    assert.equal(bar.pixels[center + bar.width - 21], 0xffffffff);
    assert.equal(bar.pixels[center + bar.width - 30], 0xff151a26);
    assert.equal(
      bar.pixels[center + 18],
      /shar|seeing/i.test(value) ? 0xff007d68 : 0xff3063ee,
    );
    assert.match(bar.text, /DSH-Sky.*Ctrl\+Alt\+J/);
    labels.add(bar.text);
    assert.deepEqual(events.at(-1), { type: "shown", value });
  }
  assert.equal(labels.size, 12);
  deliver([0x201, 0, 7]);
  assert.deepEqual(events.at(-1), { type: "action", action: "stop", id });
  post({ type: "status", value: "idle" });
  assert.equal(bar.visible, false);
  deliver([0x201, 0, 7]);
  assert.deepEqual(events.at(-1), { type: "shown", value: "idle" });
  post({ type: "dispose" });
  assert.equal(bar.dpi, -2);
});

test("the compact bar respects scaling and a work area offset", (t) => {
  const { bar, post } = desktop(t, {
    GetDpiForWindow: () => 144,
    SystemParametersInfoW(action, size, rect) {
      rect.writeInt32LE(120);
      rect.writeInt32LE(56, 4);
      rect.writeInt32LE(1260, 8);
      rect.writeInt32LE(756, 12);
      return 1;
    },
  });
  post({ type: "status", value: "sharingDuplex" });
  assert.ok(Math.abs(bar.x + bar.width / 2 - 690) <= 0.5);
  assert.ok(bar.y > 56 && bar.y <= 80);
  assert.ok(bar.height >= 54 && bar.height <= 63);
  assert.ok(bar.font >= 19);
  post({ type: "dispose" });
});

test("display changes recenter an active bar without waking or reopening an idle one", (t) => {
  let dpi = 96;
  const { bar, events, post, deliver } = desktop(t, {
    GetDpiForWindow: () => dpi,
  });
  post({ type: "status", value: "sharing" });
  const initial = bar.height;
  dpi = 144;
  deliver([0x02e0, 0, 7]);
  assert.equal(bar.height, initial * 1.5);
  assert.equal(events.length, 2);
  post({ type: "status", value: "idle" });
  deliver([0x7e, 0, 7]);
  assert.equal(bar.visible, false);
  post({ type: "dispose" });
});

test("failed glyph rendering never acknowledges an invisible microphone", (t) => {
  const { events, post, bar } = desktop(t, {
    text: {
      measure: () => 50,
      draw() {
        throw Error("failed to paint text");
      },
      dispose() {},
    },
  });
  post({ type: "status", value: "listening" });
  assert.equal(bar.visible, false);
  assert.deepEqual(events.at(-1), {
    type: "unavailable",
    reason: "unsupported",
  });
  assert.equal(bar.dpi, -2);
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
  assert.equal(bar.disposed, true);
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
  const worker = new Worker(require.resolve("../plugins/dsh-sky/native.mjs"), {
    workerData: { anchor: __filename },
  });
  const events = [];
  worker.on("message", (msg) => events.push(msg));
  const [code] = await once(worker, "exit");
  assert.equal(code, 0);
  assert.deepEqual(events, [{ type: "unavailable", reason: "unsupported" }]);
});

test("realtime captions preserve the window and microphone warning, click stop and shortcut at 150% DPI", (t) => {
  const { events, bar, post, deliver } = desktop(t, {
    GetDpiForWindow: () => 144,
  });
  const id = "ff72981d-0535-41bf-8ea8-536bb950f573";
  const palette = (value, text) =>
    post({ type: "palette", id, value, text, voice: "cloud" });
  palette("open");
  post({ type: "status", value: "realtime" });
  assert.deepEqual(events.at(-1), { type: "shown", value: "realtime" });
  assert.equal(bar.windows.size, 0);
  assert.ok(bar.visible);
  assert.ok(bar.flags & 0x10);
  assert.ok(bar.style & 0x08000000);
  const warning = bar.drawn.at(-1);
  assert.match(warning, /窗口共享.*正在听|Sharing.*Mic/);
  assert.match(bar.text, /Ctrl\+Alt\+J/);
  const small = bar.height;
  bar.drawn.length = 0;
  palette("caption", "联机字幕".repeat(80) + "结尾");
  assert.ok(bar.height > small);
  assert.ok(bar.drawn.includes(warning));
  assert.ok(!bar.drawn.includes("Ctrl+Alt+J"));
  assert.ok(bar.drawn.at(-1).endsWith("结尾"));
  assert.ok(Math.abs(bar.x + bar.width / 2 - 600) <= 0.5);
  deliver([0x201, 0, 7]);
  assert.deepEqual(events.at(-1), { type: "action", action: "stop", id });
  post({ type: "status", value: "idle" });
  palette("close");
  assert.equal(bar.visible, false);
  post({ type: "dispose" });
});

for (const dpi of [96, 120, 144, 192]) {
  test(`live levels repaint only the five bars and clear without ghosts at ${dpi} DPI`, (t) => {
    let frames = 0;
    const { events, bar, post } = desktop(t, {
      GetDpiForWindow: () => dpi,
      UpdateLayeredWindow() {
        frames++;
        return 1;
      },
    });
    const tick = (n) => {
      for (let i = 0; i < n; i++) t.mock.timers.tick(32);
    };
    const id = "ff72981d-0535-41bf-8ea8-536bb950f573";
    const level = (level) => post({ type: "level", id, level });
    post({ type: "palette", id, value: "open", mode: "loading" });
    post({ type: "status", value: "unified" });
    const pill = bar.width;
    post({
      type: "palette",
      id,
      value: "caption",
      text: "这是一个保持不动的测试字幕。",
    });
    const idle = bar.pixels.slice();
    const offset = Math.floor((bar.width - pill) / 2);
    const px = (n) => Math.round((n * dpi) / 96);
    const before = frames;
    const messages = events.length;
    const texts = bar.drawn.length;
    post({ type: "level", id: "stale", level: 31 });
    for (const invalid of [-1, 32, 1.2, "12", NaN, null]) level(invalid);
    tick(5);
    assert.equal(frames, before);
    level(31);
    tick(1);
    assert.equal(frames, before + 1);
    tick(5);
    const changed = new Set();
    for (let i = 0; i < idle.length; i++) {
      if (bar.pixels[i] === idle[i]) continue;
      const x = (i % bar.width) - offset;
      const y = Math.floor(i / bar.width);
      assert.ok(y >= px(6) && y < px(36));
      const index = [17, 22, 27, 32, 37].findIndex(
        (start) => x >= px(start) && x < px(start + 3),
      );
      assert.ok(index >= 0);
      changed.add(index);
    }
    assert.equal(changed.size, 5);
    level(0);
    tick(16);
    assert.deepEqual(bar.pixels, idle);
    const stopped = frames;
    tick(8);
    assert.equal(frames, stopped);
    level(9);
    tick(2);
    assert.ok(frames > stopped);
    tick(25); // No zero arrived. Stale readings must decay on their own.
    assert.deepEqual(bar.pixels, idle);
    assert.equal(events.length, messages);
    assert.equal(bar.drawn.length, texts);
    level(31);
    tick(1);
    post({ type: "status", value: "transcribing" });
    const quiet = frames;
    level(31);
    tick(10);
    assert.equal(frames, quiet);
    post({ type: "status", value: "idle" });
    level(31);
    tick(5);
    assert.equal(bar.visible, false);
    assert.equal(frames, quiet);
    post({ type: "dispose" });
  });
}

test("continuous voice keeps its microphone and stop indicator while a stale prompt is dismissed", (t) => {
  const { events, bar, post, deliver } = desktop(t, {
    GetDpiForWindow: () => 288,
  });
  const id = "ff72981d-0535-41bf-8ea8-536bb950f573";
  const approvalId = "2a8dd734-5b24-4253-b9d4-0a3ff156db41";
  const palette = (value, text) =>
    post({ type: "palette", id, value, text, approvalId, voice: "cloud" });
  palette("open");
  for (const [value, warning] of [
    ["unified", /正在听|Listening/],
    ["unifiedChoosing", /请选择窗口.*收音中|Choose window.*Mic/],
    ["unifiedSharing", /窗口共享.*正在听|Sharing.*Mic/],
  ]) {
    post({ type: "status", value });
    assert.deepEqual(events.at(-1), { type: "shown", value });
    assert.ok(bar.x >= 0 && bar.x + bar.width <= 1200);
    assert.match(bar.text, warning);
    assert.match(bar.text, /Ctrl\+Alt\+J/);
    palette("confirm", "确认本次动作？");
    assert.equal(bar.windows.size, 1);
    palette("cancelConfirm");
    assert.equal(bar.windows.size, 0);
    assert.ok(bar.visible);
    assert.match(bar.text, warning);
    palette("caption", "继续听取指令");
    assert.ok(bar.drawn.includes("继续听取指令"));
  }
  deliver([0x201, 0, 7]);
  assert.deepEqual(events.at(-1), { type: "action", action: "stop", id });
  post({ type: "dispose" });
});

test("on a narrow 300% DPI desktop, a control caption fits without disabling stop", (t) => {
  const { events, bar, post, deliver } = desktop(t, {
    GetDpiForWindow: () => 288,
  });
  const id = "ff72981d-0535-41bf-8ea8-536bb950f573";
  post({ type: "palette", id, value: "open", voice: "local" });
  post({ type: "status", value: "controlling" });
  post({ type: "palette", id, value: "caption", text: "请切到目标应用" });
  assert.deepEqual(events.at(-1), { type: "shown", value: "controlling" });
  assert.ok(bar.drawn.includes("请切到目标应用"));
  assert.ok(bar.x >= 0 && bar.x + bar.width <= 1200);
  deliver([0x201, 0, 7]);
  assert.deepEqual(events.at(-1), { type: "action", action: "stop", id });
  post({ type: "dispose" });
});

test("the hotkey toggles just the native palette, and captions share the single live status layer", (t) => {
  const { events, bar, post, deliver } = desktop(t);
  const id = "ff72981d-0535-41bf-8ea8-536bb950f573";
  const palette = (value, text) =>
    post({ type: "palette", value, text, id, voice: "local" });
  palette("open");
  assert.equal(bar.windows.size, 2);
  assert.equal(bar.visible, false);
  deliver([0x312, 1]);
  assert.deepEqual(events.at(-1), { type: "action", action: "close", id });
  palette("open");
  post({ type: "status", value: "listening" });
  assert.equal(bar.windows.size, 0);
  const short = bar.height;
  palette("caption", "这是一个简短答复");
  assert.ok(bar.height > short);
  assert.ok(bar.drawn.includes("这是一个简短答复"));
  assert.ok(!bar.text.includes("简短"));
  assert.equal(bar.windows.size, 0);
  post({ type: "status", value: "controlling" });
  palette("caption", "正在定位目标窗口");
  assert.match(bar.text, /电脑操作 · 正在听|Control \+ Mic/);
  assert.ok(bar.drawn.includes("正在定位目标窗口"));
  palette("confirm", "仅打开测试应用？");
  assert.match(bar.text, /电脑操作 · 正在听|Control \+ Mic/);
  assert.equal(bar.height, short);
  assert.equal(bar.windows.size, 1);
  deliver([0x201, 0, 7]);
  assert.deepEqual(events.at(-1), { type: "action", action: "stop", id });
  post({ type: "status", value: "idle" });
  palette("reply", "已取消");
  assert.equal(bar.windows.size, 0);
  palette("open");
  assert.equal(bar.windows.size, 2);
  deliver([0x2b1, 7, 7]);
  assert.equal(bar.windows.size, 0);
  assert.deepEqual(events.at(-1), { type: "suspend" });
  palette("reply", "已经过期");
  assert.equal(bar.windows.size, 0);
  post({ type: "dispose" });
});

test("a status stop wins over a pending approval and a simultaneous hotkey, then standby requires a new click", (t) => {
  const { events, bar, post, deliver } = desktop(t, {
    GetCurrentInputMessageSource(src) {
      src[0] = 2;
      src[1] = 1;
      return 1;
    },
  });
  const id = "359be57a-7470-42ef-89dc-64cd16b99957";
  const next = "b7736cbc-a743-49ae-809b-1cc5ec9160cc";
  post({ type: "palette", id, value: "open", mode: "loading" });
  post({ type: "status", value: "unified" });
  post({
    type: "palette",
    id,
    value: "confirm",
    text: "确认本次操作？",
    approvalId: next,
  });
  const [dialog] = bar.windows.keys();
  const point = (x, y) => (y << 16) | x;
  deliver(
    [0x201, 0, dialog, point(300, 82)],
    [0x202, 0, dialog, point(300, 82)],
    [0x201, 0, 7],
    [0x312, 1],
  );
  assert.deepEqual(events.at(-1), { type: "action", id, action: "stop" });
  post({ type: "status", value: "idle" });
  post({ type: "palette", id, value: "close" });
  post({
    type: "palette",
    id: next,
    value: "open",
    mode: "standby",
    voice: "off",
  });
  assert.equal(bar.visible, false);
  assert.equal(bar.windows.size, 1);
  const [target] = bar.windows.keys();
  const count = events.length;
  deliver([0x202, 0, target, point(65, 21)], [0x201, 0, 7]);
  assert.equal(events.length, count);
  deliver([0x201, 0, target, point(65, 21)], [0x202, 0, target, point(65, 21)]);
  assert.equal(events.length, count + 1);
  assert.deepEqual(events.at(-1), {
    type: "action",
    id: next,
    action: "restart",
  });
  assert.equal(bar.windows.size, 0);
  post({ type: "dispose" });
});

test("standby never survives lock or sleep, including with a queued restart", (t) => {
  const { events, bar, post, deliver } = desktop(t, {
    GetCurrentInputMessageSource(src) {
      src[0] = 2;
      src[1] = 1;
      return 1;
    },
  });
  const id = "359be57a-7470-42ef-89dc-64cd16b99957";
  for (const suspend of [
    [0x2b1, 7, 7],
    [0x218, 4, 7],
  ]) {
    post({ type: "palette", id, value: "open", mode: "standby" });
    const [target] = bar.windows.keys();
    const xy = (21 << 16) | 80;
    deliver([0x201, 0, target, xy], [0x202, 0, target, xy], suspend);
    assert.deepEqual(events.at(-1), { type: "suspend" });
    assert.equal(bar.windows.size, 0);
  }
  assert.ok(!events.some((e) => e.action === "restart"));
  post({ type: "dispose" });
});
