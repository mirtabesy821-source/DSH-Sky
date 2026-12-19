const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  createCapture,
  confirmShare,
  windowsLibraries,
} = require("../plugins/dsh-sky/capture.mjs");

// Inject only synthetic windows. No test queries the active desktop or a real title.
function desktop() {
  const w = {
    hwnd: 0x123456789n,
    pid: 592,
    tid: 22,
    born: 37n,
    x: -320,
    y: 90,
    width: 320,
    height: 240,
    title: "示例文档",
    app: "Example.exe",
    klass: "Document",
    copies: [],
    released: [],
    dpi: -2,
    answers: [],
    answer: 1,
  };
  function text(value, bytes) {
    return bytes.write(value, "utf16le") / 2;
  }
  const win = {
    inputActive: () => true,
    SetThreadDpiAwarenessContext(next) {
      const old = w.dpi;
      w.dpi = next;
      return old;
    },
    GetForegroundWindow: () => w.hwnd,
    GetDesktopWindow: () => 1,
    GetShellWindow: () => 2,
    GetAncestor: () => w.hwnd,
    IsWindowVisible: () => 1,
    IsIconic: () => 0,
    GetWindowThreadProcessId(hwnd, pid) {
      pid[0] = w.pid;
      return w.tid;
    },
    GetWindowDisplayAffinity(hwnd, value) {
      value[0] = 0;
      return 1;
    },
    DwmGetWindowAttribute(hwnd, attr, value) {
      value[0] = 0;
      return 0;
    },
    GetWindowRect(hwnd, b) {
      assert.equal(w.dpi, -4);
      [w.x, w.y, w.x + w.width, w.y + w.height].forEach((n, i) =>
        b.writeInt32LE(n, i * 4),
      );
      return 1;
    },
    GetWindowTextW: (hwnd, b) => text(w.title, b),
    GetClassNameW: (hwnd, b) => text(w.klass, b),
    GetDpiForWindow: () => 144,
    OpenProcess: () => 10,
    CloseHandle(h) {
      assert.equal(h, 10);
      return 1;
    },
    GetProcessTimes(handle, created) {
      created.writeBigUInt64LE(w.born);
      return 1;
    },
    QueryFullProcessImageNameW(handle, flags, b, n) {
      n[0] = text("C:\\Apps\\" + w.app, b);
      return 1;
    },
    CreateCompatibleDC: () => 11,
    CreateBitmap(width, height, planes, depth, data) {
      assert.equal(planes, 1);
      assert.equal(depth, 32);
      assert.equal(data.length, width * height * 4);
      assert.ok(data.every((n) => n === 0));
      return 12;
    },
    SelectObject(dc, h) {
      return h === 12 ? 13 : 12;
    },
    PrintWindow(hwnd, dc, flags) {
      w.copies.push({ hwnd, dc, flags });
      w.after?.();
      return 1;
    },
    GetDIBits(dc, bmp, start, rows, b, info) {
      assert.equal(info.readInt32LE(8), -rows);
      assert.equal(info.readUInt16LE(14), 32);
      for (let i = 0; i < b.length; i += 4) {
        b[i] = 19;
        b[i + 1] = i % 252;
        b[i + 2] = 233;
      }
      w.pixels = b;
      return rows;
    },
    DeleteDC(dc) {
      w.released.push(dc);
      return 1;
    },
    DeleteObject(bmp) {
      w.released.push(bmp);
      return 1;
    },
    MessageBoxW(owner, body, title, flags) {
      w.answers.push({ owner, body, title, flags });
      w.dialog?.();
      return w.answer;
    },
  };
  return { w, win, capture: createCapture(null, win) };
}

test("invalid host cannot acquire the Windows bridge", () => {
  assert.throws(() => windowsLibraries("wrong"));
  assert.throws(() => createCapture(null));
  assert.equal(confirmShare("wrong", { title: "Synthetic" }, "Flash"), false);
});

test("PrintWindow gets only the selected HWND and produces bounded opaque top-down RGBA", () => {
  for (const [width, height] of [
    [320, 240],
    [2048, 1024],
    [1024, 2048],
  ]) {
    const { w, capture } = desktop();
    Object.assign(w, { width, height });
    const target = capture.select();
    assert.equal(target.hwnd, w.hwnd);
    assert.equal(target.x, -320);
    assert.equal(target.title, w.title);
    assert.equal(w.copies.length, 0);
    const image = capture.frame(structuredClone(target));
    assert.deepEqual(w.copies, [{ hwnd: w.hwnd, dc: 11, flags: 2 }]);
    assert.equal(
      Math.max(image.width, image.height),
      Math.min(1280, Math.max(width, height)),
    );
    assert.equal(image.rgba.length, image.width * image.height * 4);
    assert.equal(image.rgba[0], 233);
    assert.equal(image.rgba[2], 19);
    assert.equal(image.rgba[3], 255);
    assert.ok(w.pixels.every((n) => n === 0));
    assert.deepEqual(w.released.sort(), [11, 12]);
    assert.equal(w.dpi, -2);
    capture.dispose();
    assert.throws(() => capture.frame(target));
    assert.throws(() => capture.select());
  }
});

test("selection rejects locked, desktop, sensitive, hidden and protected targets", () => {
  for (const patch of [
    { inputActive: () => false },
    { GetForegroundWindow: () => 0 },
    { GetForegroundWindow: () => 1 },
    { GetForegroundWindow: () => 2 },
    { IsIconic: () => 1 },
    { IsWindowVisible: () => 0 },
    { GetWindowDisplayAffinity: () => 0 },
    {
      GetWindowDisplayAffinity: (h, v) => {
        v[0] = 17;
        return 1;
      },
    },
    {
      DwmGetWindowAttribute: (h, a, v) => {
        v[0] = 2;
        return 0;
      },
    },
    { DwmGetWindowAttribute: () => -1 },
    { OpenProcess: () => 0 },
    { GetAncestor: () => 3 },
  ]) {
    const { w, win, capture } = desktop();
    Object.assign(win, patch);
    assert.throws(() => capture.select());
    assert.equal(w.copies.length, 0);
    assert.equal(w.dpi, -2);
  }
  for (const change of [
    { klass: "Progman" },
    { klass: "#32770" },
    { klass: "Shell_TrayWnd" },
    { app: "CredentialUIBroker.exe" },
    { app: "DeepSeek Harness.exe" },
    { pid: process.pid },
    { title: "" },
    { title: "a\u202eb" },
    { width: 0 },
    { width: 200000000 },
  ]) {
    const { w, capture } = desktop();
    Object.assign(w, change);
    assert.throws(() => capture.select());
    assert.equal(w.copies.length, 0);
  }
});

test("a forged target, a changed window and changes during PrintWindow cannot leak a frame", () => {
  const { capture, w } = desktop();
  assert.throws(() => capture.frame(w));
  const selected = capture.select();
  assert.throws(() => capture.frame({ ...selected, pid: 765 }));
  assert.equal(w.copies.length, 0);
  for (const patch of [
    { hwnd: 789n },
    { pid: 23 },
    { tid: 999 },
    { born: 38n },
    { x: 10 },
    { y: -2 },
    { width: 322 },
    { height: 250 },
    { klass: "Other" },
    { title: "Other tab" },
  ]) {
    for (const during of [true, false]) {
      const { capture, w } = desktop();
      const target = capture.select();
      if (during) w.after = () => Object.assign(w, patch);
      else Object.assign(w, patch);
      assert.throws(() => capture.frame(target));
      assert.equal(w.copies.length, Number(during));
      assert.equal(w.dpi, -2);
    }
  }
});

test("a failed, blank or partial render releases all GDI resources and never retries", () => {
  for (const patch of [
    { PrintWindow: () => 0 },
    {
      PrintWindow: () => {
        throw Error("failed");
      },
    },
    { GetDIBits: (dc, bmp, start, rows) => rows },
    {
      GetDIBits: (dc, bmp, start, rows, b) => {
        b.fill(255);
        return rows;
      },
    },
    { GetDIBits: () => 1 },
    { SelectObject: () => 0 },
  ]) {
    const { win, capture, w } = desktop();
    Object.assign(win, patch);
    assert.throws(() => capture.frame(capture.select()));
    assert.deepEqual(w.released.sort(), [11, 12]);
    assert.ok(w.copies.length <= 1);
    assert.equal(w.dpi, -2);
  }
});

test("distinct colors with equal RGB sums are not mistaken for a blank window", () => {
  const { win, w, capture } = desktop();
  w.width = 2;
  w.height = 1;
  win.GetDIBits = (dc, bmp, start, rows, pixels) => {
    pixels.set([0, 0, 255, 0, 0, 255, 0, 0]);
    return rows;
  };
  const { rgba } = capture.frame(capture.select());
  assert.deepEqual([...rgba], [255, 0, 0, 255, 0, 255, 0, 255]);
});

test("failure on a later frame revokes the selection and cleans up partial GDI state", () => {
  for (const point of ["CreateBitmap", "DeleteDC", "lock"]) {
    const { win, w, capture } = desktop();
    const target = capture.select();
    capture.frame(target);
    w.released = [];
    if (point === "lock") w.after = () => (win.inputActive = () => false);
    else if (point === "DeleteDC")
      win.DeleteDC = (dc) => {
        w.released.push(dc);
        return 0;
      };
    else win.CreateBitmap = () => 0;
    assert.throws(() => capture.frame(target));
    assert.deepEqual(w.released, point === "CreateBitmap" ? [11] : [11, 12]);
    win.inputActive = () => true;
    assert.throws(() => capture.frame(target), /重新选择/);
    assert.equal(w.dpi, -2);
  }
});

test("sharing requires an explicit OK, a named model, no owner and a matching target after confirmation", () => {
  const { win, w, capture } = desktop();
  const target = capture.select();
  const ask = (model = "DeepSeek Flash") =>
    confirmShare(null, target, model, win);
  assert.equal(ask(), true);
  const { owner, body, flags } = w.answers[0];
  assert.ok(!owner);
  assert.match(body, /示例文档/);
  assert.match(body, /DeepSeek Flash/);
  assert.match(body, /2 分钟/);
  assert.match(body, /Ctrl\s*\+\s*Alt\s*\+\s*J/);
  assert.equal(flags & 0x50101, 0x50101);
  for (const code of [0, 2, 7]) {
    w.answer = code;
    assert.equal(ask(), false);
  }
  w.answer = 1;
  assert.equal(ask(""), false);
  assert.equal(ask("unknown\u202ex"), false);
  assert.equal(w.answers.length, 4);
  w.dialog = () => (w.title = "Other");
  assert.equal(ask(), false);
  assert.equal(w.copies.length, 0);
});

test("realtime consent describes the exact voice destination and read-only limits before capture", () => {
  for (const voice of ["local", "cloud"]) {
    const { win, w, capture } = desktop();
    const target = capture.select();
    const ask = () =>
      confirmShare(null, target, "deepseek-account / Flash", win, {
        realtime: true,
        voice,
      });
    assert.equal(ask(), true);
    const { body, title, flags } = w.answers[0];
    assert.match(title, /实时音视频/);
    for (const detail of [
      /示例文档/,
      /deepseek-account \/ Flash/,
      /持续采集/,
      /麦克风/,
      /分段/,
      /仅在收到语音转写后/,
      /回答问题/,
      /本机.*朗读/,
      /插话/,
      /计费/,
      /缓存/,
      /2 分钟/,
      /8 轮/,
      /只读/,
      /Ctrl \+ Alt \+ J/,
    ])
      assert.match(body, detail);
    if (voice === "local") {
      assert.match(body, /本地转写/);
      assert.doesNotMatch(body, /云端转写/);
    } else {
      assert.match(body, /录音.*DeepSeek.*云端转写/);
      assert.doesNotMatch(body, /本地转写/);
    }
    assert.ok(flags & 0x100);
    w.answer = 2;
    assert.equal(ask(), false);
    assert.equal(w.copies.length, 0);
  }
});
test("realtime consent refuses missing or unsupported recognizers without an ambiguous dialog", () => {
  const { win, w, capture } = desktop();
  const target = capture.select();
  for (const voice of ["off", undefined, "other"])
    assert.equal(
      confirmShare(null, target, "DeepSeek Flash", win, {
        realtime: true,
        voice,
      }),
      false,
    );
  assert.deepEqual(w.answers, []);
});

test("consent only restores focus to the chosen app on an active, unlocked desktop", () => {
  for (const locked of [false, true]) {
    const { win, w, capture } = desktop();
    const target = capture.select();
    let restored = 0;
    w.dialog = () => {
      win.inputActive = () => !locked;
      win.GetForegroundWindow = () => 0;
    };
    win.SetForegroundWindow = (hwnd) => {
      assert.equal(hwnd, target.hwnd);
      restored++;
      win.GetForegroundWindow = () => hwnd;
    };
    assert.equal(confirmShare(null, target, "Flash", win), !locked);
    assert.equal(restored, locked ? 0 : 1);
    assert.equal(w.copies.length, 0);
  }
});
