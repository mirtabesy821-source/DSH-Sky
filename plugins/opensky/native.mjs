import { createRequire } from "node:module";
import path from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

const hotkey = 1;
const noRepeatCtrlAlt = 0x4000 | 2 | 1;
const topmostTool = 0x08000000 | 0x80 | 8; // NOACTIVATE | TOOLWINDOW | TOPMOST
const popup = 0x80000000 + 0x800000 + 0x100 + 0x200 + 1; // border, clickable, centered STATIC
const labels = {
  listening: ["正在听", "Listening"],
  transcribing: ["正在转写", "Transcribing"],
  sending: ["正在发送", "Sending"],
  working: ["正在执行", "Working"],
  speaking: ["正在朗读", "Speaking"],
};

// Load only the DLL bridge bundled with the Windows x64 Desktop Host.
export function bindWindows(anchor) {
  const modules = path.join(
    path.dirname(process.execPath),
    "resources/app.asar/dsh/node_modules",
  );
  const entry = path.join(
    modules,
    "@deepseek-ai/dsh-desktop-host/lib/index.js",
  );
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !process.versions.electron ||
    typeof anchor !== "string" ||
    path.relative(entry, anchor) !== ""
  )
    throw Error("Expected the Windows Harness desktop host.");
  const koffi = createRequire(entry)(path.join(modules, "koffi"));
  const user = koffi.load("user32.dll");
  const getSystemDirectory = koffi
    .load("kernel32.dll")
    .func("uint32_t __stdcall GetSystemDirectoryW(_Out_ void *, uint32_t)");
  const directory = Buffer.alloc(520);
  const count = getSystemDirectory(directory, directory.length / 2);
  if (!count || count * 2 >= directory.length)
    throw Error("Windows system directory unavailable.");
  const sessions = koffi.load(
    path.join(directory.toString("utf16le", 0, count * 2), "wtsapi32.dll"),
  );
  return {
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
    CreateWindowExW: user.func(
      "uintptr_t __stdcall CreateWindowExW(uint32_t, str16, str16, uint32_t, int, int, int, int, void *, void *, void *, void *)",
    ),
    DestroyWindow: user.func("int __stdcall DestroyWindow(uintptr_t)"),
    GetDpiForWindow: user.func("uint32_t __stdcall GetDpiForWindow(uintptr_t)"),
    SystemParametersInfoW: user.func(
      "int __stdcall SystemParametersInfoW(uint32_t, uint32_t, _Out_ void *, uint32_t)",
    ),
    SetWindowTextW: user.func("int __stdcall SetWindowTextW(uintptr_t, str16)"),
    SetWindowPos: user.func(
      "int __stdcall SetWindowPos(uintptr_t, intptr_t, int, int, int, int, uint32_t)",
    ),
    ShowWindow: user.func("int __stdcall ShowWindow(uintptr_t, int)"),
    IsWindowVisible: user.func("int __stdcall IsWindowVisible(uintptr_t)"),
    PeekMessageW: user.func(
      "int __stdcall PeekMessageW(_Out_ void *, void *, uint32_t, uint32_t, uint32_t)",
    ),
    DispatchMessageW: user.func(
      "intptr_t __stdcall DispatchMessageW(const void *)",
    ),
  };
}

function show(win, hwnd, value) {
  if (value === "idle") {
    win.ShowWindow(hwnd, 0);
    return !win.IsWindowVisible(hwnd);
  }
  if (typeof value !== "string" || !Object.hasOwn(labels, value)) return false;
  const zh = Intl.DateTimeFormat().resolvedOptions().locale.startsWith("zh");
  const label = labels[value][zh ? 0 : 1];
  const title =
    "Opensky   " + label + "    Ctrl+Alt+J " + (zh ? "结束" : "Stop");
  const area = Buffer.alloc(16);
  if (!win.SystemParametersInfoW(0x30, 0, area, 0)) return false;
  const scale = win.GetDpiForWindow(hwnd) / 96;
  const gap = Math.round(16 * scale);
  const width = Math.round(336 * scale);
  const height = Math.round(42 * scale);
  const x = area.readInt32LE(8) - gap - width;
  const y = area.readInt32LE(4) + gap;
  if (!scale || x < area.readInt32LE(0) || y + height > area.readInt32LE(12))
    return false;
  return (
    win.SetWindowTextW(hwnd, title) &&
    win.SetWindowPos(hwnd, -1, x, y, width, height, 0x50) && // SHOWWINDOW | NOACTIVATE
    win.IsWindowVisible(hwnd)
  );
}

// Register and pump only on this worker's thread. MSG is 48 bytes on Win64.
export function startNative(port, win) {
  const msg = Buffer.alloc(48);
  let hwnd, registered, monitoring, timer;
  let active = false;
  let last;

  function dispose(reason) {
    if (timer) clearInterval(timer);
    port.off("message", receive);
    port.off("close", dispose);
    for (const release of [
      registered && (() => win.UnregisterHotKey(null, hotkey)),
      monitoring && (() => win.WTSUnRegisterSessionNotification(hwnd)),
      hwnd && (() => win.DestroyWindow(hwnd)),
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
    if (message?.type !== "status") return;
    try {
      if (!show(win, hwnd, message.value)) return dispose("unsupported");
      active = message.value !== "idle";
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
      for (let i = 0; i < 64 && win.PeekMessageW(msg, null, 0, 0, 1); i++) {
        const target = msg.readBigUInt64LE(0);
        const type = msg.readUInt32LE(8);
        const id = msg.readUInt32LE(16);
        if (type === 0x12 || type === 0x10) return dispose("unsupported");
        if (type === 0x312) {
          if (
            target === 0n &&
            id === hotkey &&
            (msg.readUInt32LE(24) & ~0x4000) === 0x4a0003
          )
            wake = true;
        } else if (target === BigInt(hwnd)) {
          if (type === 0x2b1 && [2, 4, 6, 7].includes(id))
            suspend = true; // disconnect, logoff, lock
          else if (type === 0x218 && id === 4)
            suspend = true; // PBT_APMSUSPEND
          else if (type === 0x201 && active)
            wake = true; // WM_LBUTTONDOWN
          else win.DispatchMessageW(msg);
        }
      }
      if (suspend) {
        if (!show(win, hwnd, "idle")) return dispose("unsupported");
        active = false;
        port.postMessage({ type: "suspend" });
      } else if (active && !win.IsWindowVisible(hwnd)) dispose("unsupported");
      else if (wake) port.postMessage({ type: "wake" });
    } catch {
      dispose("unsupported");
    }
  }

  try {
    hwnd = win.CreateWindowExW(
      topmostTool,
      "STATIC",
      "Opensky",
      popup,
      0,
      0,
      0,
      0,
      null,
      null,
      null,
      null,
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
