import path from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { windowsLibraries } from "./capture.mjs";
import { bindOverlay, drawLayer } from "./overlay.mjs";
import {
  createPalette,
  fitWidth,
  withCaption,
  statusImage,
} from "./palette.mjs";

const hotkey = 1;
const noRepeatCtrlAlt = 0x4000 | 2 | 1;
const topmostTool = 0x08000000 | 0x80000 | 0x80 | 8; // NOACTIVATE | LAYERED | TOOLWINDOW | TOPMOST
const popup = 0x80000000 + 0x100; // SS_NOTIFY, the whole pill is clickable
const labels = {
  choosing: ["请切到目标窗口", "Switch to window"],
  sharing: ["窗口共享中", "Sharing"],
  seeing: ["共享中 · 正在听", "Sharing + Mic"],
  realtime: ["窗口共享 · 正在听", "Sharing window + Mic"],
  unified: ["正在听", "Listening"],
  unifiedChoosing: ["请选择窗口 · 收音中", "Choose window + Mic"],
  unifiedSharing: ["窗口共享 · 正在听", "Sharing window + Mic"],
  controlling: ["电脑操作 · 正在听", "Control + Mic"],
  operating: ["电脑操作中", "Computer control"],
  duplex: ["边听边读", "Listening + TTS"],
  sharingDuplex: ["共享 · 边听边读", "Share + Mic + TTS"],
  listening: ["正在听", "Listening"],
  transcribing: ["正在转写", "Transcribing"],
  sending: ["正在发送", "Sending"],
  working: ["正在执行", "Working"],
  speaking: ["正在朗读", "Speaking"],
};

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

function show(win, hwnd, value, caption) {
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
  const image = withCaption(
    win,
    scale,
    statusImage(win, scale, label, zh, /shar|seeing|realtime/i.test(value)),
    caption,
  );
  const { width, height } = image;
  const x = Math.round((area.readInt32LE(0) + area.readInt32LE(8) - width) / 2);
  const y = area.readInt32LE(4) + gap;
  if (x < area.readInt32LE(0) || y + height > area.readInt32LE(12))
    return false;
  if (!win.SetWindowTextW(hwnd, title)) return false;
  drawLayer(win, hwnd, { ...image, left: x, top: y });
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
      if (message?.type === "palette") {
        if (message.value !== "open" && !palette.matches(message.id)) return;
        if (message.value === "caption") {
          if (active && !palette.confirming()) {
            caption = message.text;
            if (!show(win, hwnd, active, caption))
              return dispose("unsupported");
          }
          return;
        }
        if (message.value === "confirm" || message.value === "cancelConfirm") {
          if (action?.approvalId) action = undefined;
          caption = undefined;
          if (active && !show(win, hwnd, active)) return dispose("unsupported");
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
      if (!show(win, hwnd, message.value, caption))
        return dispose("unsupported");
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
        if (!show(win, hwnd, "idle")) return dispose("unsupported");
        active = caption = action = undefined;
        palette.dispose();
        port.postMessage({ type: "suspend" });
        return;
      }
      if (reposition) palette.reposition();
      if (
        active &&
        (!win.IsWindowVisible(hwnd) ||
          (reposition && !show(win, hwnd, active, caption)))
      )
        return dispose("unsupported");
      if (stop) {
        // A click wins over a pending approval or a hotkey in the same batch.
        action = undefined;
        palette.dismiss("stop");
      } else if (wake && !palette.dismiss()) action = { type: "wake" };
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
