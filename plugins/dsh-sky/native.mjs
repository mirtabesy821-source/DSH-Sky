import path from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { labels, captureStates } from "./status.mjs";
import { windowsLibraries } from "./capture.mjs";
import { bindOverlay, drawLayer } from "./overlay.mjs";
import {
  createPalette,
  fitWidth,
  withCaption,
  statusImage,
  paintMeter,
} from "./palette.mjs";

const hotkey = 1;
const noRepeatCtrlAlt = 0x4000 | 2 | 1;
const topmostTool = 0x08000000 | 0x80000 | 0x80 | 8; // NOACTIVATE | LAYERED | TOOLWINDOW | TOPMOST
const popup = 0x80000000 + 0x100; // SS_NOTIFY, the whole pill is clickable

// Load only the DLL bridge bundled with the Windows x64 Desktop Host.
export function bindWindows(anchor) {
  const { koffi, systemDirectory } = windowsLibraries(anchor);
  const user = koffi.load(path.join(systemDirectory, "user32.dll"));
  const gdi = koffi.load(path.join(systemDirectory, "gdi32.dll"));
  const sessions = koffi.load(path.join(systemDirectory, "wtsapi32.dll"));
  return {
    ...bindOverlay(anchor),
    WTSRegisterSessionNotification: sessions.func(
      "int __stdcall WTSRegisterSessionNotification(uintptr_t, uint32_t)",
    ),
    WTSUnRegisterSessionNotification: sessions.func(
      "int __stdcall WTSUnRegisterSessionNotification(uintptr_t)",
    ),
    RegisterHotKey: user.func(
      "int __stdcall RegisterHotKey(void *, int, uint32_t, uint32_t)",
    ),
    UnregisterHotKey: user.func("int __stdcall UnregisterHotKey(void *, int)"),
    SystemParametersInfoW: user.func(
      "int __stdcall SystemParametersInfoW(uint32_t, uint32_t, _Out_ void *, uint32_t)",
    ),
    SetWindowTextW: user.func("int __stdcall SetWindowTextW(uintptr_t, str16)"),
    GetWindowTextW: user.func(
      "int __stdcall GetWindowTextW(uintptr_t, _Out_ void *, int)",
    ),
    SendMessageW: user.func(
      "intptr_t __stdcall SendMessageW(uintptr_t, uint32_t, uintptr_t, intptr_t)",
    ),
    TranslateMessage: user.func("int __stdcall TranslateMessage(const void *)"),
    GetCurrentInputMessageSource: user.func(
      "int __stdcall GetCurrentInputMessageSource(_Out_ void *)",
    ),
    SetCue: user.func(
      "intptr_t __stdcall SendMessageW(uintptr_t, uint32_t, uintptr_t, str16)",
    ),
    CreateFontW: gdi.func(
      "uintptr_t __stdcall CreateFontW(int,int,int,int,int,uint32_t,uint32_t,uint32_t,uint32_t,uint32_t,uint32_t,uint32_t,uint32_t,str16)",
    ),
    SetTextColor: gdi.func(
      "uint32_t __stdcall SetTextColor(uintptr_t,uint32_t)",
    ),
    SetBkMode: gdi.func("int __stdcall SetBkMode(uintptr_t,int)"),
    GetTextExtentPoint32W: gdi.func(
      "int __stdcall GetTextExtentPoint32W(uintptr_t,str16,int,_Out_ void *)",
    ),
    DrawTextW: user.func(
      "int __stdcall DrawTextW(uintptr_t,str16,int,const void *,uint32_t)",
    ),
    GetDIBits: gdi.func(
      "int __stdcall GetDIBits(uintptr_t,uintptr_t,uint32_t,uint32_t,_Out_ void *,_Inout_ void *,uint32_t)",
    ),
  };
}

// The center bar responds first. Neighbors follow the same measured signal
// over the next four pump ticks. No oscillator or extra timer runs at rest.
export function createMeter() {
  const idle = [4, 7, 10, 7, 4];
  const range = [13, 17, 20, 18, 12];
  const delay = [3, 1, 0, 2, 4];
  const history = new Float32Array(5);
  const heights = idle.slice();
  let layer,
    paint,
    target = 0,
    last = 0,
    moving = false;
  function reset() {
    layer = paint = undefined;
    history.fill(0);
    heights.splice(0, 5, ...idle);
    moving = false;
    target = last = 0;
  }
  return {
    reset,
    attach(image, scale, pillWidth, sharing) {
      layer = image;
      paint = paintMeter(layer, scale, pillWidth, sharing);
      paint(heights);
    },
    push(level, now) {
      if (!paint || !Number.isInteger(level) || level < 0 || level > 31) return;
      target = level / 31;
      last = now;
      if (target) moving = true;
    },
    draw(win, hwnd, now) {
      if (!moving || !layer) return;
      // Release even if a zero packet was lost or the track was muted.
      if (now - last > 260 || now < last) target = 0;
      history.copyWithin(1, 0, 4);
      const amplitude = history[0];
      const next =
        amplitude + (target - amplitude) * (target > amplitude ? 0.74 : 0.36);
      history[0] = next < 0.015 ? 0 : next;
      let changed = false;
      moving = target > 0;
      for (let i = 0; i < heights.length; i++) {
        const level = history[delay[i]];
        const height = idle[i] + Math.round(range[i] * level);
        if (level > 0) moving = true;
        if (height !== heights[i]) changed = true;
        heights[i] = height;
      }
      if (changed) {
        paint(heights);
        drawLayer(win, hwnd, layer);
      }
    },
  };
}

function show(win, hwnd, value, caption, meter = createMeter()) {
  if (!captureStates.has(value)) meter.reset();
  if (value === "idle") {
    win.ShowWindow(hwnd, 0);
    return !win.IsWindowVisible(hwnd);
  }
  if (typeof value !== "string" || !Object.hasOwn(labels, value)) return false;
  const zh = Intl.DateTimeFormat().resolvedOptions().locale.startsWith("zh");
  const label = labels[value][zh ? 0 : 1];
  const title =
    "DSH-Sky   " + label + "    Ctrl+Alt+J " + (zh ? "结束" : "Stop");
  const area = Buffer.alloc(16);
  if (!win.SystemParametersInfoW(0x30, 0, area, 0)) return false;
  const dpiScale = win.GetDpiForWindow(hwnd) / 96;
  const scale = Math.min(dpiScale, fitWidth(area));
  if (!(scale >= 0.75 && dpiScale <= 6)) return false;
  const gap = Math.round(10 * scale);
  const sharing = /shar|seeing|realtime/i.test(value);
  const pill = statusImage(win, scale, label, zh, sharing);
  const image = withCaption(win, scale, pill, caption);
  const { width, height } = image;
  const x = Math.round((area.readInt32LE(0) + area.readInt32LE(8) - width) / 2);
  const y = area.readInt32LE(4) + gap;
  if (x < area.readInt32LE(0) || y + height > area.readInt32LE(12))
    return false;
  if (!win.SetWindowTextW(hwnd, title)) return false;
  const layer = { ...image, left: x, top: y };
  if (captureStates.has(value)) meter.attach(layer, scale, pill.width, sharing);
  drawLayer(win, hwnd, layer);
  return (
    win.SetWindowPos(hwnd, -1, x, y, width, height, 0x50) && // SHOWWINDOW | NOACTIVATE
    win.IsWindowVisible(hwnd)
  );
}

// Register and pump only on this worker's thread. MSG is 48 bytes on Win64.
export function startNative(port, win) {
  const msg = Buffer.alloc(48);
  let hwnd, registered, monitoring, timer, previousDpi;
  let active, caption, action;
  const meter = createMeter();
  const display = (value, text) => show(win, hwnd, value, text, meter);
  // Delay dispatch until this batch has been checked for lock/stop events.
  const palette = createPalette(win, (event) => {
    action = event;
  });
  let last;

  function dispose(reason) {
    if (timer) clearInterval(timer);
    port.off("message", receive);
    port.off("close", dispose);
    for (const release of [
      () => {
        palette.dispose();
        return true;
      },
      registered && (() => win.UnregisterHotKey(null, hotkey)),
      monitoring && (() => win.WTSUnRegisterSessionNotification(hwnd)),
      hwnd && (() => win.DestroyWindow(hwnd)),
      previousDpi && (() => win.SetThreadDpiAwarenessContext(previousDpi)),
    ]) {
      try {
        if (release && !release()) reason = "unsupported";
      } catch {
        reason = "unsupported";
      }
    }
    if (reason) port.postMessage({ type: "unavailable", reason });
    port.close();
  }

  function receive(message) {
    if (message?.type === "dispose") return dispose();
    try {
      if (message?.type === "level") {
        if (active && palette.matches(message.id))
          meter.push(message.level, Date.now());
        return;
      }
      if (message?.type === "palette") {
        if (message.value !== "open" && !palette.matches(message.id)) return;
        if (message.value === "caption") {
          if (active && !palette.confirming()) {
            caption = message.text;
            if (!display(active, caption)) return dispose("unsupported");
          }
          return;
        }
        if (message.value === "confirm" || message.value === "cancelConfirm") {
          if (action?.approvalId) action = undefined;
          caption = undefined;
          if (active && !display(active)) return dispose("unsupported");
        }
        if (message.value === "close" || message.value === "open")
          action = undefined;
        palette.update(message);
        return;
      }
      if (message?.type !== "status") return;
      if (message.value !== "idle" && !palette.confirming()) palette.hide();
      if (
        [
          "idle",
          "working",
          "sending",
          "choosing",
          "controlling",
          "operating",
        ].includes(message.value)
      )
        caption = undefined;
      if (message.value !== active) meter.reset();
      if (!display(message.value, caption)) return dispose("unsupported");
      active = message.value === "idle" ? undefined : message.value;
      port.postMessage({ type: "shown", value: message.value });
    } catch {
      dispose("unsupported");
    }
  }

  function pump() {
    try {
      // A suspended worker may miss a power broadcast. Drop pending presses
      // after a long scheduling gap instead of starting a stale recording.
      const now = Date.now();
      let suspend = now - last > 2000;
      last = now;
      let wake = false;
      let stop = false;
      let reposition = false;
      for (let i = 0; i < 64 && win.PeekMessageW(msg, 0, 0, 0, 1); i++) {
        const target = msg.readBigUInt64LE(0);
        const type = msg.readUInt32LE(8);
        const id = msg.readUInt32LE(16);
        if (type === 0x12) return dispose("unsupported");
        if (type === 0x312) {
          if (
            target === 0n &&
            id === hotkey &&
            (msg.readUInt32LE(24) & ~0x4000) === 0x4a0003
          )
            wake = true;
        } else if (target === BigInt(hwnd)) {
          if (type === 0x10) return dispose("unsupported");
          if (type === 0x2b1 && [2, 4, 6, 7].includes(id))
            suspend = true; // disconnect, logoff, lock
          else if (type === 0x218 && id === 4)
            suspend = true; // PBT_APMSUSPEND
          else if (type === 0x201 && active)
            stop = true; // WM_LBUTTONDOWN ends this session, never starts one.
          else if (type === 0x02e0 || type === 0x7e || type === 0x1a)
            reposition = true; // DPI, display or work area
          else win.DispatchMessageW(msg);
        } else if (!suspend && !wake && !stop) palette.message(msg);
      }
      if (suspend) {
        if (!display("idle")) return dispose("unsupported");
        active = caption = action = undefined;
        palette.dispose();
        port.postMessage({ type: "suspend" });
        return;
      }
      if (reposition) palette.reposition();
      if (
        active &&
        (!win.IsWindowVisible(hwnd) ||
          (reposition && !display(active, caption)))
      )
        return dispose("unsupported");
      if (stop) {
        // A click wins over a pending approval or a hotkey in the same batch.
        action = undefined;
        palette.dismiss("stop");
      } else if (wake && !palette.dismiss()) action = { type: "wake" };
      if (active && !stop && !wake && !action && !reposition)
        meter.draw(win, hwnd, now);
      if (action) {
        port.postMessage(action);
        action = undefined;
      }
    } catch {
      dispose("unsupported");
    }
  }

  try {
    previousDpi = win.SetThreadDpiAwarenessContext(-4);
    if (!previousDpi) return dispose("unsupported");
    hwnd = win.CreateWindowExW(
      topmostTool,
      "STATIC",
      "DSH-Sky",
      popup,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    );
    if (!hwnd) return dispose("unsupported");
    registered = win.RegisterHotKey(null, hotkey, noRepeatCtrlAlt, 0x4a);
    if (!registered) return dispose("conflict");
    monitoring = win.WTSRegisterSessionNotification(hwnd, 0);
    if (!monitoring) return dispose("unsupported");
    last = Date.now();
    port.on("message", receive);
    port.once("close", dispose);
    timer = setInterval(pump, 32);
    port.postMessage({ type: "ready" });
  } catch {
    dispose("unsupported");
  }
}

if (!isMainThread && workerData?.anchor !== undefined) {
  try {
    startNative(parentPort, bindWindows(workerData.anchor));
  } catch {
    parentPort.postMessage({ type: "unavailable", reason: "unsupported" });
    parentPort.close();
  }
}
