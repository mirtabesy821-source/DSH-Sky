const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createOverlay } = require("../plugins/opensky/overlay.mjs");

// No real desktop. The target lives left of the primary display at 150% scale.
const target = { hwnd: 41n, pid: 5, x: -1040, y: 60, width: 1000, height: 500 };
const marks = [{ x: 200, y: 300, w: 100, h: 200 }];

function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const state = { ...target, dpi: -2, disposed: [], visible: false };
  const win = {
    SetThreadDpiAwarenessContext(value) {
      const previous = state.dpi;
      state.dpi = value;
      return previous;
    },
    GetForegroundWindow: () => state.hwnd,
    IsWindowVisible: (hwnd) => hwnd === target.hwnd || state.visible,
    IsIconic: () => false,
    PeekMessageW: () => 0,
    DispatchMessageW() {},
    GetWindowThreadProcessId(hwnd, pid) {
      pid.writeUInt32LE(state.pid);
      return 1;
    },
    GetWindowRect(hwnd, rect) {
      assert.equal(state.dpi, -4);
      rect.writeInt32LE(state.x);
      rect.writeInt32LE(state.y, 4);
      rect.writeInt32LE(state.x + state.width, 8);
      rect.writeInt32LE(state.y + state.height, 12);
      return true;
    },
    GetDpiForWindow: () => 144,
    CreateWindowExW(style) {
      state.style = style;
      return 70;
    },
    CreateCompatibleDC: () => 71,
    CreateBitmap(width, height, planes, bits, pixels) {
      assert.equal(bits, 32);
      Object.assign(state, { rows: height, stride: width, pixels });
      return 72;
    },
    SelectObject: () => 73,
    UpdateLayeredWindow(
      hwnd,
      screen,
      point,
      size,
      dc,
      origin,
      key,
      blend,
      flags,
    ) {
      state.left = point[0];
      state.top = point[1];
      assert.equal(flags, 2);
      assert.deepEqual([...blend], [0, 0, 255, 1]);
      return 1;
    },
    SetWindowPos(hwnd, order, x, y, w, h, flags) {
      assert.equal(order, -1);
      assert.ok(flags & 0x10);
      state.visible = true;
      return 1;
    },
    ShowWindow() {
      state.visible = false;
    },
    DestroyWindow: (h) => state.disposed.push(h),
    DeleteDC: (h) => state.disposed.push(h),
    DeleteObject: (h) => state.disposed.push(h),
    ...overrides,
  };
  const overlay = createOverlay(null, win);
  function pixel(x, y) {
    const column = x + target.x - state.left;
    const row = y + target.y - state.top;
    if (column < 0 || column >= state.stride || row < 0 || row >= state.rows)
      return 0;
    return state.pixels[row * state.stride + column];
  }
  return { overlay, state, pixel };
}

test("a physical-pixel outline and arrow leave the marked content visible and clickable", (t) => {
  const { overlay, state, pixel } = setup(t);
  assert.equal(overlay.show(target, marks, 2000), true);
  assert.equal(state.dpi, -2);
  assert.ok(state.visible);
  for (const flag of [0x80000, 0x20, 0x08000000, 0x80, 8])
    assert.ok(state.style & flag);
  assert.equal(pixel(250, 200), 0);
  assert.equal(pixel(100, 100), 0);
  assert.ok(pixel(198, 200));
  assert.ok(pixel(302, 200));
  assert.ok(pixel(250, 148));
  assert.ok(pixel(250, 252));
  assert.ok(pixel(250, 125));
  overlay.clear();
  assert.equal(state.visible, false);
  assert.deepEqual(state.disposed.sort(), [70, 71, 72]);
});

test("a stale foreground handle, PID, or rectangle cannot show or retain a marker", (t) => {
  const { overlay, state } = setup(t);
  for (const field of ["hwnd", "pid", "x", "y", "width", "height"]) {
    assert.equal(overlay.show(target, marks), true);
    state[field] = field === "hwnd" ? 42n : target[field] + 1;
    t.mock.timers.tick(17);
    assert.equal(state.visible, false, field);
    assert.equal(overlay.show(target, marks), false, field);
    state[field] = target[field];
  }
  assert.equal(state.dpi, -2);
});

test("focus is checked again between rendering and showing", (t) => {
  const { overlay, state } = setup(t, {
    UpdateLayeredWindow() {
      state.hwnd = 100n;
      return 1;
    },
  });
  assert.equal(overlay.show(target, marks), false);
  assert.equal(state.visible, false);
  assert.deepEqual(state.disposed.sort(), [70, 71, 72]);
});

test("a previous timer cannot clear a replacement and disposal prevents reappearance", (t) => {
  const { overlay, state } = setup(t);
  overlay.show(target, marks, 100);
  t.mock.timers.tick(50);
  overlay.show(target, marks, 200);
  t.mock.timers.tick(100);
  assert.equal(state.visible, true);
  t.mock.timers.tick(100);
  assert.equal(state.visible, false);
  overlay.show(target, marks);
  overlay.dispose();
  overlay.clear();
  t.mock.timers.tick(5000);
  assert.equal(overlay.show(target, marks), false);
  assert.equal(state.disposed.filter((h) => h === 70).length, 3);
});

test("a render error frees all resources and restores the worker DPI", (t) => {
  const { overlay, state } = setup(t, { UpdateLayeredWindow: () => 0 });
  assert.throws(() => overlay.show(target, marks), /render/);
  assert.equal(state.dpi, -2);
  assert.deepEqual(state.disposed.sort(), [70, 71, 72]);
});

test("bounds, count and lifetime are checked before allocating a window", (t) => {
  const { overlay, state } = setup(t);
  for (const input of [
    [target, []],
    [target, Array(9).fill(marks[0])],
    [target, [{ ...marks[0], w: 0 }]],
    [target, [marks[0], { ...marks[0], y: -1 }]],
    [target, [{ ...marks[0], x: 980 }]],
    [target, [{ ...marks[0], h: 9.5 }]],
    [target, marks, -1],
    [target, marks, 10001],
    [{ ...target, hwnd: 41 }, marks],
    [{ ...target, pid: 0 }, marks],
  ])
    assert.equal(overlay.show(...input), false);
  assert.equal(state.style, undefined);
  assert.equal(state.pixels, undefined);
});

test("a single local confirmation highlight stays visible for 21 seconds at most", (t) => {
  const { overlay, state } = setup(t);
  assert.equal(overlay.show(target, marks, 21001), false);
  assert.equal(overlay.show(target, [marks[0], marks[0]], 21000), false);
  assert.equal(overlay.show(target, marks, 21000), true);
  assert.ok(overlay.isVisible());
  t.mock.timers.tick(20000);
  assert.ok(overlay.isVisible());
  state.visible = false;
  assert.equal(overlay.isVisible(), false);
  state.visible = true;
  t.mock.timers.tick(1000);
  assert.equal(overlay.isVisible(), false);
  assert.equal(state.visible, false);
});

test("oversized bitmaps and minimized targets cannot be displayed", (t) => {
  const { overlay, state } = setup(t, { IsIconic: () => state.minimized });
  state.minimized = true;
  assert.equal(overlay.show(target, marks), false);
  state.minimized = false;
  state.width = 12000;
  state.height = 10000;
  assert.equal(
    overlay.show({ ...target, width: 12000, height: 10000 }, [
      { x: 0, y: 0, w: 1000, h: 1000 },
    ]),
    false,
  );
  assert.equal(state.style, undefined);
  assert.equal(state.pixels, undefined);
});

test("the worker pumps only its own overlay and respects an early close", (t) => {
  const { overlay, state } = setup(t, {
    PeekMessageW(msg, hwnd) {
      assert.equal(hwnd, 70);
      msg.writeUInt32LE(0x10, 8);
      return 1;
    },
  });
  assert.equal(overlay.show(target, marks), true);
  t.mock.timers.tick(16);
  assert.equal(state.visible, false);
});

test("the native loader requires the installed Desktop Host entry", () => {
  assert.throws(
    () => createOverlay(__filename),
    /Windows Harness desktop host/,
  );
});
