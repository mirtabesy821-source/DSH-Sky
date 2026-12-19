import path from "node:path";
import { windowsLibraries } from "./capture.mjs";

// A single non-activating tool window. LAYERED + TRANSPARENT passes through
// even clicks on the opaque parts of the outline.
const style = 0x08000000 | 0x80000 | 0x80 | 0x20 | 8;
const white = 0xffffffff;
const accent = 0xff1763e6;

function valid(target, marks, ttl) {
  if (
    !target ||
    !Array.isArray(marks) ||
    !marks.length ||
    marks.length > 8 ||
    !Number.isInteger(ttl) ||
    ttl < 1 ||
    (ttl > 10000 && !(ttl === 21000 && marks.length === 1))
  )
    return false;
  const { hwnd, pid, x, y, width, height } = target;
  if (
    typeof hwnd !== "bigint" ||
    hwnd <= 0n ||
    hwnd > 0xffffffffffffffffn ||
    ![pid, x, y, width, height].every(Number.isSafeInteger) ||
    pid <= 0 ||
    pid > 0xffffffff ||
    width <= 0 ||
    height <= 0 ||
    width > 32768 ||
    height > 32768
  )
    return false;
  for (const mark of marks) {
    if (!mark) return false;
    const { x, y, w, h } = mark;
    if (
      ![x, y, w, h].every(Number.isInteger) ||
      x < 0 ||
      y < 0 ||
      w < 1 ||
      h < 1 ||
      x + w > 1000 ||
      y + h > 1000
    )
      return false;
  }
  return true;
}

// Keep the content inside each mark clear. Render just the union's bounding box.
function paint(target, marks, dpi) {
  const boxes = marks.map(({ x, y, w, h }) => ({
    l: Math.floor((x * target.width) / 1000),
    r: Math.ceil(((x + w) * target.width) / 1000),
    t: Math.floor((y * target.height) / 1000),
    b: Math.ceil(((y + h) * target.height) / 1000),
  }));
  const unit = Math.max(1, Math.round(dpi / 96));
  const frame = 4 * unit;
  const pad = 28 * unit;
  const x = Math.max(0, Math.min(...boxes.map((b) => b.l)) - pad);
  const y = Math.max(0, Math.min(...boxes.map((b) => b.t)) - pad);
  const width =
    Math.min(target.width, Math.max(...boxes.map((b) => b.r)) + pad) - x;
  const height =
    Math.min(target.height, Math.max(...boxes.map((b) => b.b)) + pad) - y;
  if (!dpi || width * height > 4096 * 2160) return;
  const pixels = new Uint32Array(width * height);
  function fill(l, t, r, b, color) {
    const start = Math.max(0, l - x);
    const end = Math.min(width, r - x);
    if (end <= start) return;
    for (let j = Math.max(0, t - y); j < Math.min(height, b - y); j++)
      pixels.fill(color, j * width + start, j * width + end);
  }
  for (const box of boxes) {
    const l = Math.max(0, box.l - frame);
    const r = Math.min(target.width, box.r + frame);
    const t = Math.max(0, box.t - frame);
    const b = Math.min(target.height, box.b + frame);
    const mid = Math.floor((l + r) / 2);
    const above = box.t >= pad;
    for (const [inset, color] of [
      [0, white],
      [unit, accent],
    ]) {
      fill(l + inset, t + inset, r - inset, t + frame - inset, color);
      fill(l + inset, b - frame + inset, r - inset, b - inset, color);
      fill(l + inset, t + inset, l + frame - inset, b - inset, color);
      fill(r - frame + inset, t + inset, r - inset, b - inset, color);
      if (!above && box.b + pad > target.height) continue;
      for (let i = inset; i < 21 * unit - inset; i++) {
        const row = above ? t - 2 * unit - i : b + 2 * unit + i;
        const half = (i < 9 * unit ? i : 3 * unit) - inset;
        fill(mid - half, row, mid + half + 1, row + 1, color);
      }
    }
  }
  return { pixels, width, height, left: target.x + x, top: target.y + y };
}

export function drawLayer(win, hwnd, { pixels, width, height, left, top }) {
  const dc = win.CreateCompatibleDC(0);
  if (!dc) throw Error("Could not create the annotation surface.");
  let bitmap, previous;
  try {
    bitmap = win.CreateBitmap(width, height, 1, 32, pixels);
    if (!bitmap || !(previous = win.SelectObject(dc, bitmap)))
      throw Error("Could not prepare the annotation bitmap.");
    if (
      !win.UpdateLayeredWindow(
        hwnd,
        0,
        new Int32Array([left, top]),
        new Int32Array([width, height]),
        dc,
        new Int32Array(2),
        0,
        Buffer.from([0, 0, 255, 1]),
        2,
      )
    )
      throw Error("Could not render the annotations.");
  } finally {
    if (previous) win.SelectObject(dc, previous);
    win.DeleteDC(dc);
    if (bitmap) win.DeleteObject(bitmap);
  }
}

function physical(win, operation) {
  const previous = win.SetThreadDpiAwarenessContext(-4);
  if (!previous) throw Error("Could not select physical coordinates.");
  try {
    return operation();
  } finally {
    if (!win.SetThreadDpiAwarenessContext(previous))
      throw Error("Could not restore window scaling.");
  }
}

function current(win, { hwnd, pid, x, y, width, height }) {
  if (
    BigInt(win.GetForegroundWindow()) !== hwnd ||
    !win.IsWindowVisible(hwnd) ||
    win.IsIconic(hwnd)
  )
    return false;
  const owner = Buffer.alloc(4);
  const rect = Buffer.alloc(16);
  return (
    win.GetWindowThreadProcessId(hwnd, owner) &&
    owner.readUInt32LE() === pid &&
    win.GetWindowRect(hwnd, rect) &&
    rect.readInt32LE() === x &&
    rect.readInt32LE(4) === y &&
    rect.readInt32LE(8) === x + width &&
    rect.readInt32LE(12) === y + height
  );
}

export function createOverlay(anchor, win = bindOverlay(anchor)) {
  let layer;
  let disposed = false;
  function clear() {
    if (!layer) return;
    const { hwnd, watch, expiry } = layer;
    layer = undefined;
    clearInterval(watch);
    clearTimeout(expiry);
    try {
      win.ShowWindow(hwnd, 0);
    } finally {
      if (!win.DestroyWindow(hwnd))
        throw Error("Could not destroy the annotation window.");
    }
  }
  function present(target, marks, ttlMs) {
    if (!current(win, target)) return false;
    const image = paint(target, marks, win.GetDpiForWindow(target.hwnd));
    if (!image) return false;
    const hwnd = win.CreateWindowExW(
      style,
      "STATIC",
      "",
      0x80000000,
      image.left,
      image.top,
      image.width,
      image.height,
      0,
      0,
      0,
      0,
    );
    if (!hwnd) throw Error("Could not create an annotation window.");
    const entry = { hwnd };
    layer = entry;
    drawLayer(win, hwnd, image);
    if (!current(win, target)) return false;
    if (
      !win.SetWindowPos(hwnd, -1, 0, 0, 0, 0, 0x53) ||
      !win.IsWindowVisible(hwnd)
    )
      throw Error("Could not show the annotations.");
    if (!current(win, target)) return false;
    const msg = Buffer.alloc(48);
    entry.watch = setInterval(() => {
      if (entry !== layer) return;
      let valid = false;
      try {
        for (let i = 0; i < 16 && win.PeekMessageW(msg, hwnd, 0, 0, 1); i++) {
          const type = msg.readUInt32LE(8);
          if (type === 0x10 || type === 0x12) return; // WM_CLOSE or WM_QUIT
          win.DispatchMessageW(msg);
        }
        valid = physical(win, () => current(win, target));
      } finally {
        if (!valid) clear();
      }
    }, 16);
    entry.expiry = setTimeout(() => {
      if (entry === layer) clear();
    }, ttlMs);
    return true;
  }
  function show(target, marks, ttlMs = 3000) {
    clear();
    if (disposed || !valid(target, marks, ttlMs)) return false;
    const { hwnd, pid, x, y, width, height } = target;
    const original = { hwnd, pid, x, y, width, height };
    let shown = false;
    try {
      shown = physical(win, () => present(original, marks, ttlMs));
      return shown;
    } finally {
      if (!shown) clear();
    }
  }
  return {
    show,
    clear,
    isVisible: () => !!layer && !!win.IsWindowVisible(layer.hwnd),
    dispose() {
      disposed = true;
      clear();
    },
  };
}

export function bindOverlay(anchor) {
  const { koffi, systemDirectory } = windowsLibraries(anchor);
  const win = {};
  function bind(library, declarations) {
    const dll = koffi.load(path.join(systemDirectory, library + ".dll"));
    for (const declaration of declarations) {
      const name = /__stdcall (\w+)\(/.exec(declaration)[1];
      win[name] = dll.func(declaration);
    }
  }
  bind("user32", [
    "intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t)",
    "uintptr_t __stdcall GetForegroundWindow()",
    "int __stdcall IsWindowVisible(uintptr_t)",
    "int __stdcall IsIconic(uintptr_t)",
    "uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ void *)",
    "int __stdcall GetWindowRect(uintptr_t, _Out_ void *)",
    "uint32_t __stdcall GetDpiForWindow(uintptr_t)",
    "uintptr_t __stdcall CreateWindowExW(uint32_t, str16, str16, uint32_t, int, int, int, int, uintptr_t, uintptr_t, uintptr_t, uintptr_t)",
    "int __stdcall UpdateLayeredWindow(uintptr_t, uintptr_t, const void *, const void *, uintptr_t, const void *, uint32_t, const void *, uint32_t)",
    "int __stdcall SetWindowPos(uintptr_t, intptr_t, int, int, int, int, uint32_t)",
    "int __stdcall ShowWindow(uintptr_t, int)",
    "int __stdcall DestroyWindow(uintptr_t)",
    "int __stdcall PeekMessageW(_Out_ void *, uintptr_t, uint32_t, uint32_t, uint32_t)",
    "intptr_t __stdcall DispatchMessageW(const void *)",
  ]);
  bind("gdi32", [
    "uintptr_t __stdcall CreateCompatibleDC(uintptr_t)",
    "uintptr_t __stdcall CreateBitmap(int, int, uint32_t, uint32_t, const void *)",
    "uintptr_t __stdcall SelectObject(uintptr_t, uintptr_t)",
    "int __stdcall DeleteDC(uintptr_t)",
    "int __stdcall DeleteObject(uintptr_t)",
  ]);
  return win;
}
