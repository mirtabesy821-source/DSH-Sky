const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createGestureDriver,
  createPointer,
} = require("../plugins/dsh-sky/pointer.mjs");
const {
  gestureCommand,
  performGesture,
} = require("../plugins/dsh-sky/gestures.mjs");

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

function gesture() {
  const f = fixture();
  f.life = new AbortController();
  f.waits = [];
  f.checks = 0;
  f.focus = 11n;
  f.capture = 0n;
  f.inputTick = 8;
  f.win.GetLastInputInfo = (data) => {
    assert.equal(data.readUInt32LE(0), 8);
    data.writeUInt32LE(f.inputTick, 4);
    return 1;
  };
  f.win.GetGUIThreadInfo = (_, b) => {
    b.writeBigUInt64LE(f.target.hwnd, 8);
    b.writeBigUInt64LE(f.focus, 16);
    b.writeBigUInt64LE(f.capture, 24);
    return 1;
  };
  f.win.GetClassNameW = (_, b) => b.write("Document", "utf16le") / 2;
  f.options = {
    signal: f.life.signal,
    check: async () => f.checks++,
    recheckTargets: async () => true,
    delay: async (ms) => f.waits.push(ms),
  };
  f.from = { x: -620, y: 250 };
  f.driver = createGestureDriver(null, f.win);
  f.prepare = (action) => f.driver.captureFocus(f.target, action);
  f.run = (action) => f.driver(f.target, action, f.options);
  return f;
}

test("a right click uses the approved child and client point only once", async () => {
  const f = gesture();
  const action = { kind: "rightClick", from: f.from };
  f.prepare(action);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.run(action), { dispatched: true });
  await assert.rejects(f.run(action));
  assert.throws(() => f.prepare(action));
  assert.equal(f.checks, 2);
  assert.deepEqual(f.calls, [
    [11n, 0x204, 2, 6553670],
    [11n, 0x205, 0, 6553670],
  ]);
});

test("double click uses the class-supported four messages; hold waits 500 ms", async () => {
  for (const kind of ["doubleClick", "hold"]) {
    const f = gesture();
    const a = { kind, from: f.from };
    if (kind === "doubleClick") {
      const disabled = gesture();
      disabled.win.GetClassLongPtrW = () => 0;
      assert.throws(() => disabled.prepare(a));
      assert.deepEqual(disabled.calls, []);
    }
    f.win.GetDoubleClickTime = () => 500;
    f.win.GetClassLongPtrW = () => 8;
    f.prepare(a);
    await f.run(a);
    assert.deepEqual(
      f.calls.map((c) => c[1]),
      kind === "hold" ? [0x201, 0x202] : [0x201, 0x202, 0x203, 0x202],
    );
    assert.deepEqual(f.waits, kind === "hold" ? [500] : []);
    assert.equal(f.checks, f.calls.length + 1);
  }
});

test("a class losing double-click support during review cannot receive even one click", async () => {
  const f = gesture();
  const a = { kind: "doubleClick", from: f.from };
  f.win.GetDoubleClickTime = () => 500;
  f.win.GetClassLongPtrW = () => 8;
  f.prepare(a);
  f.win.GetClassLongPtrW = () => 0;
  await assert.rejects(f.run(a));
  assert.deepEqual(f.calls, []);
});

test("interruption after a press only cancels an owned capture, never sends a click or release", async () => {
  for (const reason of [
    "cancel",
    "guard",
    "other capture",
    "foreground",
    "focus",
    "timeout",
  ]) {
    const f = gesture();
    const a = { kind: "hold", from: f.from };
    f.prepare(a);
    const send = f.win.SendMessageTimeoutW;
    f.win.SendMessageTimeoutW = (...args) => {
      send(...args);
      if (args[1] === 0x201) {
        f.capture = reason === "other capture" ? 42n : 11n;
        if (reason === "timeout") return 0;
      }
      return 1;
    };
    f.options.delay = async () => {
      if (reason === "cancel") f.life.abort();
      if (reason === "foreground") f.win.GetForegroundWindow = () => 33n;
      if (reason === "focus") f.focus = 12n;
    };
    f.options.check = async () => {
      if (reason === "guard" && f.calls.length) throw Error("revoked");
    };
    await assert.rejects(f.run(a), /部分投递/);
    const cleanup = ["cancel", "guard", "timeout"].includes(reason);
    assert.deepEqual(
      f.calls.map((c) => c[1]),
      cleanup ? [0x201, 0x1f] : [0x201],
    );
    assert.ok(f.calls.every(([hwnd]) => hwnd === 11n));
    await assert.rejects(f.run(a));
  }
});

function drag() {
  const f = gesture();
  f.action = { kind: "drag", from: f.from, to: { x: -540, y: 210 } };
  f.win.WindowFromPoint = (packed) =>
    f.obstruction === Number(BigInt.asIntN(32, packed)) ? 22n : 11n;
  f.win.ScreenToClient = (hwnd, b) => {
    b.writeInt32LE(b.readInt32LE(0) + 690, 0);
    b.writeInt32LE(b.readInt32LE(4) - 150, 4);
    return 1;
  };
  return f;
}

test("the full drag is checked before pressing and each client move is guarded", async () => {
  const f = drag();
  f.prepare(f.action);
  await f.run(f.action);
  assert.deepEqual(f.calls[0], [11n, 0x201, 1, 6553670]);
  assert.deepEqual(f.calls.at(-1), [11n, 0x202, 0, 3932310]);
  assert.equal(f.checks, f.calls.length + 1);
  const moves = f.calls.slice(1, -1);
  assert.ok(moves.length >= 2 && moves.length <= 32);
  assert.ok(moves.every(([h, m, b]) => h === 11n && m === 0x200 && b === 1));
  assert.equal(f.waits.length, moves.length);
  assert.equal(moves.at(-1)[3], f.calls.at(-1)[3]);
  assert.equal(f.dpi.at(-1), -2);
});

test("drag rejects another child mid-route before approval and again just before down", async () => {
  const f = drag();
  f.obstruction = -580;
  assert.throws(() => f.prepare(f.action));
  assert.deepEqual(f.calls, []);
  const g = drag();
  g.prepare(g.action);
  g.options.check = async () => {
    g.obstruction = -540;
  };
  await assert.rejects(g.run(g.action));
  assert.deepEqual(g.calls, []);
});

test("a drag never drops after the user has taken over", async () => {
  const f = drag();
  f.prepare(f.action);
  f.options.delay = async () => {
    if (f.calls.length === 2) f.life.abort();
  };
  await assert.rejects(f.run(f.action), /部分投递/);
  assert.deepEqual(
    f.calls.map((c) => c[1]),
    [0x201, 0x200],
  );
});

test("a replacement UIA item in the same HWND blocks the second click, hold release or drop", async () => {
  for (const kind of ["doubleClick", "hold", "drag"]) {
    const f = kind === "drag" ? drag() : gesture();
    const a = f.action ?? { kind, from: f.from };
    f.win.GetDoubleClickTime = () => 500;
    f.win.GetClassLongPtrW = () => 8;
    f.prepare(a);
    const reads = [];
    f.options.recheckTargets = async () => {
      reads.push(f.calls.at(-1)[1]);
      throw Error("a different list item occupies the original rectangle");
    };
    await assert.rejects(f.run(a), /部分投递/);
    assert.deepEqual(reads, [
      { doubleClick: 0x202, hold: 0x201, drag: 0x200 }[kind],
    ]);
    assert.equal(f.calls.at(-1)[1], reads[0]);
    assert.ok(f.calls.every((c) => c[1] !== 0x203));
  }
});

test("a list recycling an approved item after the first click cannot receive the second click", async () => {
  for (const replacement of [true, false]) {
    const f = gesture();
    f.win.GetDoubleClickTime = () => 500;
    f.win.GetClassLongPtrW = () => 8;
    const observed = [];
    const run = performGesture(gestureCommand("双击「项目」"), {
      ...f.options,
      target: f.target,
      driver: f.driver,
      approve: async (_, point) => {
        assert.deepEqual(point, f.from);
        return true;
      },
      read: async () => {
        observed.push(f.calls.length);
        return [
          {
            id: replacement && f.calls.length ? "new" : "old",
            name: "项目",
            role: "ListItem",
            rect: [-630, 240, 20, 20],
          },
        ];
      },
    });
    if (replacement) await assert.rejects(run);
    else await run;
    assert.ok(observed.includes(2), "UIA was not checked between clicks");
    assert.deepEqual(
      f.calls.map((c) => c[1]),
      replacement ? [0x201, 0x202] : [0x201, 0x202, 0x203, 0x202],
    );
  }
});

test("a paused or cancelled target check cannot commit a pending press", async () => {
  for (const mode of ["pause", "cancel", "negative", "missing", "focus"]) {
    const f = gesture();
    const a = { kind: "hold", from: f.from };
    f.prepare(a);
    let paused = false;
    f.options.check = async () => {
      if (paused) throw Error("speech hold");
    };
    f.options.recheckTargets =
      mode === "missing"
        ? undefined
        : async () => {
            if (mode === "pause") paused = true;
            if (mode === "cancel") f.life.abort();
            if (mode === "focus") f.focus = 45n;
            return mode !== "negative";
          };
    await assert.rejects(f.run(a));
    assert.deepEqual(
      f.calls.map((c) => c[1]),
      mode === "missing" ? [] : [0x201],
    );
  }
});

test("the double click deadline includes target revalidation", async () => {
  const f = gesture();
  const a = { kind: "doubleClick", from: f.from };
  let expired = false;
  f.win.GetDoubleClickTime = () => (expired ? 0 : 500);
  f.win.GetClassLongPtrW = () => 8;
  f.options.recheckTargets = async () => {
    expired = true;
  };
  f.prepare(a);
  await assert.rejects(f.run(a), /部分投递/);
  assert.deepEqual(
    f.calls.map((c) => c[1]),
    [0x201, 0x202],
  );
});

test("keyboard navigation addresses only the originally focused client, with distinct scan flags", async () => {
  for (const [key, vk, scan, extended] of [
    ["End", 0x23, 0x4f, true],
    ["Home", 0x24, 0x47, true],
    ["PageDown", 0x22, 0x51, true],
    ["PageUp", 0x21, 0x49, true],
    ["ArrowUp", 0x26, 0x48, true],
    ["ArrowLeft", 0x25, 0x4b, true],
    ["ArrowRight", 0x27, 0x4d, true],
    ["ArrowDown", 0x28, 0x50, true],
    ["Tab", 9, 0x0f, false],
    ["Escape", 0x1b, 1, false],
  ]) {
    const f = gesture();
    const a = { kind: "key", key };
    f.win.MapVirtualKeyW = (k) => (k === vk ? scan : 0);
    f.prepare(a);
    assert.deepEqual(f.calls, []);
    await f.run(a);
    const flags = (extended ? 0x1000000 : 0) + scan * 65536 + 1;
    assert.deepEqual(f.calls, [
      [11n, 0x100, vk, flags],
      [11n, 0x101, vk, flags + 0xc0000000],
    ]);
    assert.equal(f.checks, 2);
  }
});

test("keyboard rejects focus or modifier changes, including during the check", async () => {
  for (const mode of [
    "after review",
    "during guard",
    "after down",
    "modifier",
  ]) {
    const f = gesture();
    const a = { kind: "key", key: "ArrowDown" };
    f.win.MapVirtualKeyW = () => 0x50;
    f.prepare(a);
    if (mode === "after review") f.focus = 12n;
    f.options.check = async () => {
      if (mode === "during guard" || (mode === "after down" && f.calls.length))
        f.focus = 12n;
      if (mode === "modifier")
        f.win.GetAsyncKeyState = (k) => (k === 16 ? -32768 : 0);
    };
    await assert.rejects(f.run(a));
    assert.equal(f.calls.length, mode === "after down" ? 1 : 0);
    assert.ok(f.calls.every(([hwnd]) => hwnd === 11n));
  }
});

test("Ctrl+A addresses a standard non-password Edit without synthesizing modifiers", async () => {
  for (const mode of [
    "ok",
    "style",
    "masked",
    "custom",
    "new mask",
    "read failed",
  ]) {
    const f = gesture();
    f.win.GetClassNameW = (_, b) =>
      b.write(mode === "custom" ? "Custom" : "Edit", "utf16le") / 2;
    f.win.GetWindowLongPtrW = () =>
      mode === "style" ? 0x10000020 : 0x10000000;
    let masked = mode === "masked";
    const send = f.win.SendMessageTimeoutW;
    f.win.SendMessageTimeoutW = (h, m, w, l, flags, timeout, out) => {
      if (m === 0xd2) {
        out[0] = masked ? 42 : 0;
        return mode === "read failed" ? 0 : 1;
      }
      return send(h, m, w, l, flags, timeout, out);
    };
    const a = { kind: "key", key: "Ctrl+A" };
    if (mode === "ok" || mode === "new mask") {
      f.prepare(a);
      if (mode === "ok") {
        await f.run(a);
        assert.deepEqual(f.calls, [[11n, 0xb1, 0, -1]]);
        continue;
      }
      masked = true;
      await assert.rejects(f.run(a));
    } else assert.throws(() => f.prepare(a));
    assert.deepEqual(f.calls, []);
  }
});

test("an input tick during the final synchronous hit test cancels dispatch", async () => {
  const f = gesture();
  const action = { kind: "rightClick", from: f.from };
  f.prepare(action);
  f.inputTick++; // Physical consent belongs to the pause before dispatch.
  const original = f.win.ScreenToClient;
  f.win.ScreenToClient = (...args) => {
    f.inputTick++;
    return original(...args);
  };
  await assert.rejects(f.run(action));
  assert.deepEqual(f.calls, []);
});

test("focus must still be the reviewed client after reading the keyboard scan", async () => {
  const f = gesture();
  const a = { kind: "key", key: "Escape" };
  f.win.MapVirtualKeyW = () => 1;
  f.prepare(a);
  f.win.MapVirtualKeyW = () => {
    f.focus = 22n;
    return 1;
  };
  await assert.rejects(f.run(a));
  assert.deepEqual(f.calls, []);
});

test("invalid, substituted and cancelled actions never reuse a prepared dispatch", async () => {
  for (const invalid of [
    { kind: "key", key: "Alt+F4" },
    { kind: "key", key: "Ctrl+F" },
    { kind: "key", key: "toString" },
    { kind: "key", key: "Home", extra: true },
    { kind: "rightClick", from: { x: -620, y: 250.01 } },
    { kind: "drag", from: { x: -620, y: 250 }, to: { x: -620, y: 250 } },
    { kind: "drag", from: { x: -620, y: 250 }, to: { x: -100, y: 250 } },
    { kind: "hold", from: { x: -620, y: 250 }, duration: 30000 },
  ]) {
    const f = gesture();
    assert.throws(() => f.prepare(invalid));
    await assert.rejects(f.run(invalid));
    assert.deepEqual(f.calls, []);
  }
  for (const mode of [
    "focus",
    "target",
    "action",
    "caller",
    "cancel",
    "identity",
    "tick",
  ]) {
    const f = gesture();
    const action = { kind: "rightClick", from: { ...f.from } };
    f.prepare(action);
    if (mode === "focus") f.focus = 22n;
    if (mode === "target") f.target = { ...f.target, hwnd: 22n };
    if (mode === "action") action.from.x++;
    if (mode === "caller") f.options.check = undefined;
    if (mode === "cancel") f.life.abort();
    if (mode === "identity")
      f.win.select = () => ({ ...f.target, started: 8n });
    if (mode === "tick") f.win.GetLastInputInfo = () => 0;
    await assert.rejects(f.run(action));
    await assert.rejects(f.run({ kind: "rightClick", from: f.from }));
    assert.deepEqual(f.calls, []);
  }
});
