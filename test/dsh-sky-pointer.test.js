const test = require("node:test");
const assert = require("node:assert/strict");
const { createPointer } = require("../plugins/dsh-sky/pointer.mjs");

// A window on a secondary monitor. Everything, including hit testing and
// target identity checks, is local to the fixture. No OS functions run.
function fixture() {
  const target = Object.freeze({
    hwnd: 10n,
    pid: 55,
    tid: 60,
    started: 6n,
    app: "test.exe",
    title: "Test",
    klass: "Main",
    dpi: 120,
    x: -900,
    y: 40,
    width: 800,
    height: 600,
  });
  const mark = { x: 250, y: 300, w: 200, h: 100 };
  const calls = [],
    dpi = [];
  const win = {
    select: () => ({ ...target }),
    SetThreadDpiAwarenessContext(value) {
      dpi.push(value);
      return value === -4 ? -2 : -4;
    },
    GetForegroundWindow: () => 10n,
    GetAncestor: () => 10n,
    GetDpiForWindow: () => 120,
    GetWindowThreadProcessId(hwnd, output) {
      output[0] = 55;
      return 60;
    },
    WindowFromPoint(point) {
      assert.equal(BigInt.asIntN(32, point), -620n);
      assert.equal(BigInt.asIntN(32, point >> 32n), 250n);
      return 11n;
    },
    IsWindowVisible: () => 1,
    IsWindowEnabled: () => 1,
    GetAsyncKeyState: () => 0,
    GetGUIThreadInfo(tid, buffer) {
      buffer.writeBigUInt64LE(10n, 8);
      return 1;
    },
    ScreenToClient(hwnd, point) {
      assert.equal(hwnd, 11n);
      assert.equal(point.readInt32LE(0), -620);
      point.writeInt32LE(70, 0);
      point.writeInt32LE(100, 4);
      return 1;
    },
    GetClientRect(hwnd, rect) {
      rect.writeInt32LE(240, 8);
      rect.writeInt32LE(300, 12);
      return 1;
    },
    SendMessageTimeoutW(hwnd, message, key, position) {
      calls.push([hwnd, message, key, position]);
      return 1;
    },
  };
  const click = () => createPointer(null, win).click(target, mark);
  return { click, win, mark, target, calls, dpi };
}

test("exactly one down/up pair targets the same verified client point, without a desktop input API", () => {
  const f = fixture();
  f.click();
  assert.deepEqual(f.calls, [
    [11n, 513, 1, 6553670],
    [11n, 514, 0, 6553670],
  ]);
  assert.deepEqual(f.dpi, [-4, -2]);
});

test("stale geometry or identity, occlusion and keyboard conflicts prevent even the first press", () => {
  for (const change of [
    (f) => (f.win.select = () => ({ ...f.target, hwnd: 1n })),
    (f) => (f.win.select = () => ({ ...f.target, started: 99n })),
    (f) => (f.win.select = () => ({ ...f.target, title: "Another" })),
    (f) => (f.win.select = () => ({ ...f.target, width: 850 })),
    (f) =>
      (f.win.select = () => {
        throw Error("private application metadata");
      }),
    (f) => (f.win.GetForegroundWindow = () => 12n),
    (f) => (f.win.GetAncestor = () => 12n),
    (f) =>
      (f.win.GetWindowThreadProcessId = (hwnd, pid) => {
        pid[0] = 444;
        return 60;
      }),
    (f) => (f.win.IsWindowEnabled = () => 0),
    (f) => (f.win.GetDpiForWindow = () => 96),
    (f) => (f.win.GetClientRect = () => 1),
    (f) =>
      (f.win.GetGUIThreadInfo = (_, b) => {
        b.writeBigUInt64LE(10n, 8);
        b.writeBigUInt64LE(77n, 24);
        return 1;
      }),
    (f) => (f.win.GetAsyncKeyState = (key) => (key === 17 ? -32768 : 0)),
    (f) => (f.win.GetAsyncKeyState = (key) => (key === 1 ? -32768 : 0)),
    (f) => {
      let reads = 0;
      f.win.WindowFromPoint = () => (++reads === 1 ? 11n : 12n);
    },
  ]) {
    const f = fixture();
    change(f);
    assert.throws(f.click, /标注位置|按键/);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.dpi, [-4, -2]);
  }
});

test("only one normalized rectangle is accepted", () => {
  for (const mark of [
    null,
    {},
    [],
    [{ x: 100, y: 100, w: 30, h: 50 }],
    { x: -1, y: 0, w: 1, h: 1 },
    { x: 0, y: 0, w: 0, h: 10 },
    { x: 900, y: 1, w: 101, h: 10 },
    { x: 0, y: 0, w: 1.1, h: 51 },
  ]) {
    const f = fixture();
    assert.throws(
      () => createPointer(null, f.win).click(f.target, mark),
      /标注位置/,
    );
    assert.deepEqual(f.calls, []);
  }
});

test("the host cancellation check runs after all hit tests and before the first mouse message", () => {
  const f = fixture();
  let checked = false;
  const client = f.win.ScreenToClient;
  f.win.ScreenToClient = (...args) => {
    checked = true;
    return client(...args);
  };
  assert.throws(() =>
    createPointer(null, f.win).click(f.target, f.mark, () => {
      if (checked) throw Error("cancelled");
    }),
  );
  assert.equal(checked, true);
  assert.deepEqual(f.calls, []);
});

test("a timeout or target change between events is reported without retries or retargeting", () => {
  for (const timeout of [false, true]) {
    const f = fixture();
    f.win.SendMessageTimeoutW = (hwnd, msg) => {
      f.calls.push([hwnd, msg]);
      if (timeout) return 0;
      f.win.GetForegroundWindow = () => 12n;
      return 1;
    };
    assert.throws(f.click, /无法确认单击/);
    assert.deepEqual(f.calls, [[11n, 513]]);
    assert.deepEqual(f.dpi, [-4, -2]);
  }
});
