import { win32 } from "node:path";
import { createCapture, windowsLibraries } from "./capture.mjs";

const changed = "无法确认原窗口或标注位置，请重新选择。";
const busy = "正在操作键鼠或窗口，请松开按键后再确认。";
const uncertain = "无法确认单击是否完成，请核对窗口，不要直接重试。";

function bind(anchor) {
  const { koffi, systemDirectory } = windowsLibraries(anchor);
  const user = koffi.load(win32.join(systemDirectory, "user32.dll"));
  const win = { select: createCapture(anchor).select };
  for (const declaration of [
    "intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t)",
    "uintptr_t __stdcall GetForegroundWindow()",
    "uintptr_t __stdcall GetAncestor(uintptr_t, uint32_t)",
    "int __stdcall IsWindowVisible(uintptr_t)",
    "int __stdcall IsWindowEnabled(uintptr_t)",
    "uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)",
    "uint32_t __stdcall GetDpiForWindow(uintptr_t)",
    "int __stdcall GetGUIThreadInfo(uint32_t, _Inout_ void *)",
    "int16_t __stdcall GetAsyncKeyState(int)",
    "uintptr_t __stdcall WindowFromPoint(int64_t)",
    "int __stdcall ScreenToClient(uintptr_t, _Inout_ void *)",
    "int __stdcall GetClientRect(uintptr_t, _Out_ void *)",
    "intptr_t __stdcall SendMessageTimeoutW(uintptr_t,uint32_t,uintptr_t,intptr_t,uint32_t,uint32_t,_Out_ uintptr_t *)",
  ]) {
    const [, name] = /__stdcall (\w+)/.exec(declaration);
    win[name] = user.func(declaration);
  }
  return win;
}

function center(target, mark) {
  if (!target || !mark || Array.isArray(mark)) throw Error(changed);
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
    throw Error(changed);
  const px = target.x + Math.floor(((x + w / 2) * target.width) / 1000);
  const py = target.y + Math.floor(((y + h / 2) * target.height) / 1000);
  if (![px, py].every((v) => Number.isInteger(v) && Math.abs(v) < 2147483648))
    throw Error(changed);
  return [px, py];
}

function locate(win, target, point, previous) {
  // select() also checks the input desktop, session lock, process start,
  // display affinity, window class, title, geometry and physical DPI.
  const current = win.select();
  if (Object.keys(current).some((key) => current[key] !== target[key]))
    throw Error(changed);
  const [x, y] = point;
  // Windows x64 passes POINT by value in one 64-bit register.
  const packed = (BigInt(y) << 32n) | BigInt.asUintN(32, BigInt(x));
  const hwnd = BigInt(win.WindowFromPoint(packed));
  const pid = [0];
  const tid = win.GetWindowThreadProcessId(hwnd, pid);
  if (
    !hwnd ||
    !tid ||
    pid[0] !== target.pid ||
    BigInt(win.GetAncestor(hwnd, 2)) !== target.hwnd ||
    !win.IsWindowEnabled(hwnd) ||
    !win.IsWindowVisible(hwnd) ||
    win.GetDpiForWindow(hwnd) !== target.dpi
  )
    throw Error(changed);
  const local = Buffer.alloc(8),
    rect = Buffer.alloc(16);
  local.writeInt32LE(x, 0);
  local.writeInt32LE(y, 4);
  if (!win.ScreenToClient(hwnd, local) || !win.GetClientRect(hwnd, rect))
    throw Error(changed);
  const u = local.readInt32LE(0),
    v = local.readInt32LE(4);
  if (
    u < 0 ||
    v < 0 ||
    u >= rect.readInt32LE(8) ||
    v >= rect.readInt32LE(12) ||
    u > 32767 ||
    v > 32767
  )
    throw Error(changed);
  const position = u + v * 65536;
  if (
    previous &&
    (hwnd !== previous.hwnd ||
      tid !== previous.tid ||
      position !== previous.position)
  )
    throw Error(changed);
  const info = Buffer.alloc(72); // x64 GUITHREADINFO
  info.writeUInt32LE(info.length);
  if (
    !win.GetGUIThreadInfo(target.tid, info) ||
    info.readBigUInt64LE(8) !== target.hwnd ||
    info.readUInt32LE(4) & 0x1e ||
    info.readBigUInt64LE(32) ||
    info.readBigUInt64LE(40)
  )
    throw Error(busy);
  const capture = info.readBigUInt64LE(24);
  if (capture && capture !== previous?.hwnd) throw Error(busy);
  // Inspect only mouse buttons and modifier keys, never typed characters.
  for (const key of [1, 2, 4, 5, 6, 16, 17, 18, 91, 92])
    if (win.GetAsyncKeyState(key) & 0x8000) throw Error(busy);
  if (
    BigInt(win.GetForegroundWindow()) !== target.hwnd ||
    BigInt(win.WindowFromPoint(packed)) !== hwnd
  )
    throw Error(changed);
  return { hwnd, tid, position };
}

// The host confirms one mark, checks application access and compares a
// fresh image first. No mouse movement, focus changes or global fallback.
export function createPointer(anchor, win = bind(anchor)) {
  return {
    click(target, mark, validate) {
      const point = center(target, mark);
      const previous = win.SetThreadDpiAwarenessContext(-4);
      if (!previous) throw Error(changed);
      let attempted = false;
      try {
        let hit;
        for (const [message, button] of [
          [0x201, 1],
          [0x202, 0],
        ]) {
          hit = locate(win, target, point, hit);
          // The worker shares an atomic cancellation flag with the host.
          // Once down is sent we must still release the same button.
          if (!attempted) validate?.();
          attempted = true;
          // BLOCK | ABORTIFHUNG | ERRORONEXIT. Do not replay a timed out press.
          if (
            !win.SendMessageTimeoutW(
              hit.hwnd,
              message,
              button,
              hit.position,
              0x23,
              350,
              [0],
            )
          )
            throw Error(uncertain);
        }
      } catch (error) {
        if (attempted) throw Error(uncertain);
        throw Error(error.message === busy ? busy : changed);
      } finally {
        if (!win.SetThreadDpiAwarenessContext(previous))
          throw Error(attempted ? uncertain : changed);
      }
    },
  };
}
