import { createRequire } from "node:module";
import path from "node:path";
import { matchesApplication, windowSelector } from "./actions.mjs";

// No plugin-local native module resolution or DLLs from the working directory.
export function windowsLibraries(anchor) {
  const modules = path.join(
    path.dirname(process.execPath),
    "resources/app.asar/dsh/node_modules",
  );
  const host = path.join(modules, "@deepseek-ai/dsh-desktop-host/lib/index.js");
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !process.versions.electron ||
    typeof anchor !== "string" ||
    path.relative(host, anchor) !== ""
  )
    throw Error("Expected the Windows Harness desktop host.");
  const koffi = createRequire(host)(path.join(modules, "koffi"));
  const getDirectory = koffi
    .load("kernel32.dll")
    .func("uint32_t __stdcall GetSystemDirectoryW(_Out_ void *, uint32_t)");
  const buffer = Buffer.alloc(520);
  const count = getDirectory(buffer, buffer.length / 2);
  if (!count || count * 2 >= buffer.length)
    throw Error("Windows system directory unavailable.");
  return { koffi, systemDirectory: buffer.toString("utf16le", 0, 2 * count) };
}

// Windows CUA groups Chrome windows by their explicit Shell AppUserModelID.
// Read only the chosen HWND. Do not infer an ID from its caption or profile path.
function bindWindowIdentity(koffi, systemDirectory) {
  const shell = koffi.load(path.join(systemDirectory, "shell32.dll"));
  const ole = koffi.load(path.join(systemDirectory, "ole32.dll"));
  const getStore = shell.func(
    "int32_t __stdcall SHGetPropertyStoreForWindow(uintptr_t, const void *, _Out_ void **)",
  );
  const clear = ole.func("int32_t __stdcall PropVariantClear(_Inout_ void *)");
  const initialize = ole.func(
    "int32_t __stdcall CoInitializeEx(void *, uint32_t)",
  );
  const end = ole.func("void __stdcall CoUninitialize()");
  const release = koffi.proto("__stdcall", null, "uint32_t", ["void *"]);
  const getValue = koffi.proto("__stdcall", null, "int32_t", [
    "void *",
    "const void *",
    koffi.out(koffi.pointer("void")),
  ]);
  // IID_IPropertyStore and PKEY_AppUserModel_ID (property 5), Win32 byte order.
  const iid = Buffer.from("eb8e6d88f28c46448d02cdba1dbdcf99", "hex");
  const key = Buffer.from("55284c9f799f394ba8d0e1d42de1d5f305000000", "hex");
  return (hwnd) => {
    const init = initialize(null, 2);
    // RPC_E_CHANGED_MODE means this thread already has a different apartment.
    if (init < 0 && init >>> 0 !== 0x80010106) throw Error(browserIdentity);
    try {
      const out = [null];
      if (getStore(hwnd, iid, out) < 0 || !out[0]) throw Error(browserIdentity);
      const store = out[0],
        vtable = koffi.decode(store, "void *");
      // IPropertyStore::GetValue is slot 5 and IUnknown::Release slot 2.
      const method = (slot) => koffi.decode(vtable, slot * 8, "void *");
      const value = Buffer.alloc(24); // Win64 PROPVARIANT
      try {
        if (koffi.call(method(5), getValue, store, key, value) !== 0)
          throw Error(browserIdentity);
        // Only a successful VT_EMPTY read permits path-based discovery.
        // An unreadable or malformed property is not evidence of absence.
        const type = value.readUInt16LE(0);
        if (type === 0) return undefined;
        if (type !== 31) throw Error(browserIdentity);
        const id = koffi.decode(value, 8, "str16"); // VT_LPWSTR
        if (typeof id !== "string") throw Error(browserIdentity);
        return id;
      } finally {
        try {
          if (clear(value) < 0) throw Error(browserIdentity);
        } finally {
          koffi.call(method(2), release, store);
        }
      }
    } finally {
      if (init >= 0) end();
    }
  };
}

function bind(anchor) {
  const { koffi, systemDirectory } = windowsLibraries(anchor);
  const win = {};
  win.appUserModelId = (hwnd) => {
    win.appUserModelId = bindWindowIdentity(koffi, systemDirectory);
    return win.appUserModelId(hwnd);
  };
  function library(name, declarations) {
    const lib = koffi.load(path.join(systemDirectory, name + ".dll"));
    for (const declaration of declarations) {
      const [, symbol] = /__stdcall (\w+)\(/.exec(declaration);
      win[symbol] = lib.func(declaration);
    }
  }
  library("user32", [
    "intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t)",
    "uintptr_t __stdcall GetForegroundWindow()",
    "int __stdcall SetForegroundWindow(uintptr_t)",
    "uintptr_t __stdcall WindowFromPoint(uint64_t)",
    "uintptr_t __stdcall GetDesktopWindow()",
    "uintptr_t __stdcall GetShellWindow()",
    "uintptr_t __stdcall GetAncestor(uintptr_t, uint32_t)",
    "int __stdcall IsWindowVisible(uintptr_t)",
    "int __stdcall IsWindowEnabled(uintptr_t)",
    "uintptr_t __stdcall GetWindow(uintptr_t, uint32_t)",
    "intptr_t __stdcall GetWindowLongPtrW(uintptr_t, int)",
    "int __stdcall IsIconic(uintptr_t)",
    "uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)",
    "int __stdcall GetWindowDisplayAffinity(uintptr_t, _Out_ uint32_t *)",
    "int __stdcall GetWindowRect(uintptr_t, _Out_ void *)",
    "int __stdcall GetWindowTextW(uintptr_t, _Out_ void *, int)",
    "int __stdcall GetClassNameW(uintptr_t, _Out_ void *, int)",
    "uint32_t __stdcall GetDpiForWindow(uintptr_t)",
    "int __stdcall PrintWindow(uintptr_t, uintptr_t, uint32_t)",
    "int __stdcall MessageBoxW(void *, str16, str16, uint32_t)",
    "uintptr_t __stdcall GetThreadDesktop(uint32_t)",
    "int __stdcall GetUserObjectInformationW(uintptr_t, int, _Out_ void *, uint32_t, _Out_ uint32_t *)",
  ]);
  // Only the desktop controller enumerates windows. EnumWindows invokes
  // this transient callback synchronously on the calling thread.
  win.EnumWindows = (callback, param) => {
    const proc = koffi.proto("__stdcall", null, "int", [
      "uintptr_t",
      "intptr_t",
    ]);
    const enumerate = koffi
      .load(path.join(systemDirectory, "user32.dll"))
      .func("__stdcall", "EnumWindows", "int", [
        koffi.pointer(proc),
        "intptr_t",
      ]);
    win.EnumWindows = enumerate;
    return enumerate(callback, param);
  };
  library("kernel32", [
    "uint32_t __stdcall GetCurrentThreadId()",
    "uintptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)",
    "int __stdcall CloseHandle(uintptr_t)",
    "int __stdcall QueryFullProcessImageNameW(uintptr_t, uint32_t, _Out_ void *, _Inout_ uint32_t *)",
    "int __stdcall GetProcessTimes(uintptr_t, _Out_ void *, _Out_ void *, _Out_ void *, _Out_ void *)",
  ]);
  library("dwmapi", [
    "int32_t __stdcall DwmGetWindowAttribute(uintptr_t, uint32_t, _Out_ uint32_t *, uint32_t)",
  ]);
  library("gdi32", [
    "uintptr_t __stdcall CreateCompatibleDC(uintptr_t)",
    "uintptr_t __stdcall CreateBitmap(int, int, uint32_t, uint32_t, const void *)",
    "uintptr_t __stdcall SelectObject(uintptr_t, uintptr_t)",
    "int __stdcall GetDIBits(uintptr_t, uintptr_t, uint32_t, uint32_t, _Out_ void *, _Inout_ void *, uint32_t)",
    "int __stdcall DeleteDC(uintptr_t)",
    "int __stdcall DeleteObject(uintptr_t)",
  ]);
  library("wtsapi32", [
    "int __stdcall WTSQuerySessionInformationW(uintptr_t, uint32_t, int, _Out_ void **, _Out_ uint32_t *)",
    "void __stdcall WTSFreeMemory(void *)",
  ]);
  win.inputActive = () => {
    // UOI_IO checks this thread's own desktop, including a secure desktop switch.
    const desk = win.GetThreadDesktop(win.GetCurrentThreadId());
    const active = Buffer.alloc(4);
    if (
      !desk ||
      !win.GetUserObjectInformationW(desk, 6, active, 4, [0]) ||
      !active.readUInt32LE()
    )
      return false;
    const info = [null],
      size = [0];
    if (
      !win.WTSQuerySessionInformationW(0, 0xffffffff, 25, info, size) ||
      !info[0]
    )
      return false;
    try {
      // Win64 WTSINFOEXW: Level, 4 bytes padding, then SessionId, State, Flags.
      const field = (offset) => koffi.decode(info[0], offset, "uint32_t");
      return (
        size[0] >= 20 && field(0) === 1 && field(12) === 0 && field(16) === 1
      );
    } finally {
      win.WTSFreeMemory(info[0]);
    }
  };
  return win;
}

const changed = "目标窗口发生变化，请重新选择。";
const browserIdentity =
  "无法核实浏览器窗口的应用标识，请重新选择普通浏览器窗口。";
const unavailable = "请切换到一个可共享的普通应用窗口后重试。";
const failed = "无法获取此窗口的画面，请换一个窗口。";
const locked = "桌面已锁定或不可用，请解锁后重试。";
const blockedClass =
  /^(?:Progman|WorkerW|Shell_TrayWnd|Shell_SecondaryTrayWnd|#3276[89]|#32770|Credential Dialog Xaml Host|Windows\.UI\.Core\.CoreWindow|MultitaskingViewFrame|TaskSwitcherWnd|NativeHWNDHost)$/i;
const blockedApp =
  /^(?:DeepSeek Harness|LockApp|LogonUI|Winlogon|Consent|CredentialUIBroker|CredentialUIHost|SecurityHealthHost|SecHealthUI|SystemSettings|ShellExperienceHost|StartMenuExperienceHost|SearchHost|Taskmgr|TextInputHost|UserOOBEBroker)\.exe$/i;

function readable(text, limit) {
  return (
    typeof text === "string" &&
    text.trim() &&
    text.length <= limit &&
    text.isWellFormed() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)
  );
}
function physical(win, operation) {
  const previous = win.SetThreadDpiAwarenessContext(-4);
  if (!previous) throw Error(unavailable);
  try {
    return operation();
  } finally {
    if (!win.SetThreadDpiAwarenessContext(previous)) throw Error(unavailable);
  }
}

// A missing or ineligible window is normal while walking a changing desktop.
// Actual API/cleanup failures still fail the whole request.
class Ineligible extends Error {}
function processInfo(win, pid) {
  const handle = win.OpenProcess(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if (!handle) throw new Ineligible(unavailable);
  try {
    const created = Buffer.alloc(8);
    const image = Buffer.alloc(2048);
    const size = [image.length / 2];
    if (
      !win.GetProcessTimes(
        handle,
        created,
        Buffer.alloc(8),
        Buffer.alloc(8),
        Buffer.alloc(8),
      ) ||
      !win.QueryFullProcessImageNameW(handle, 0, image, size)
    )
      throw new Ineligible(unavailable);
    const executable = image.toString("utf16le", 0, size[0] * 2);
    const app = path.win32.basename(executable);
    if (!readable(app, 128) || blockedApp.test(app))
      throw new Ineligible(unavailable);
    return { app, executable, started: created.readBigUInt64LE() };
  } finally {
    if (!win.CloseHandle(handle)) throw Error(unavailable);
  }
}

function foreground(win, expected, control = false) {
  if (!win.inputActive()) throw Error(locked);
  const hwnd = BigInt(win.GetForegroundWindow());
  if (expected && hwnd !== expected.hwnd) throw Error(changed);
  const target = describeWindow(win, hwnd, control);
  if (
    BigInt(win.GetForegroundWindow()) !== hwnd ||
    (expected && !matches(target, expected))
  )
    throw Error(changed);
  return target;
}
function describeWindow(win, hwnd, control) {
  if (
    !hwnd ||
    hwnd === BigInt(win.GetDesktopWindow()) ||
    hwnd === BigInt(win.GetShellWindow()) ||
    BigInt(win.GetAncestor(hwnd, 2)) !== hwnd ||
    !win.IsWindowVisible(hwnd) ||
    win.IsIconic(hwnd)
  )
    throw new Ineligible(unavailable);
  const affinity = [-1],
    cloaked = [-1],
    owner = [0];
  const tid = win.GetWindowThreadProcessId(hwnd, owner);
  const pid = owner[0];
  if (
    !tid ||
    !pid ||
    pid === process.pid ||
    !win.GetWindowDisplayAffinity(hwnd, affinity) ||
    affinity[0] !== 0 ||
    win.DwmGetWindowAttribute(hwnd, 14, cloaked, 4) !== 0 ||
    cloaked[0] !== 0
  )
    throw new Ineligible(unavailable);
  const { app, started, executable } = processInfo(win, pid);
  const buf = Buffer.alloc(520);
  const klass = buf.toString(
    "utf16le",
    0,
    2 * win.GetClassNameW(hwnd, buf, 260),
  );
  if (!klass || blockedClass.test(klass)) throw new Ineligible(unavailable);
  const title = buf.toString(
    "utf16le",
    0,
    2 * win.GetWindowTextW(hwnd, buf, 260),
  );
  if (!readable(title, 240))
    throw new Ineligible("窗口标题无法完整显示，请更换窗口。");
  const rect = Buffer.alloc(16);
  const dpi = win.GetDpiForWindow(hwnd);
  if (!dpi || !win.GetWindowRect(hwnd, rect)) throw new Ineligible(unavailable);
  const x = rect.readInt32LE(),
    y = rect.readInt32LE(4);
  const width = rect.readInt32LE(8) - x,
    height = rect.readInt32LE(12) - y;
  if (
    width < 1 ||
    height < 1 ||
    width > 8192 ||
    height > 8192 ||
    width * height > 16777216
  )
    throw new Ineligible("窗口尺寸不支持，请调整后重试。");
  return {
    hwnd,
    pid,
    tid,
    ...(control ? { path: executable } : {}),
    app,
    started,
    klass,
    title,
    dpi,
    x,
    y,
    width,
    height,
  };
}

function candidate(win, hwnd) {
  // Ignore disabled owners, transient popups and non-activating tool windows.
  if (
    !hwnd ||
    !win.IsWindowVisible(hwnd) ||
    !win.IsWindowEnabled(hwnd) ||
    win.GetWindow(hwnd, 4) ||
    (Number(win.GetWindowLongPtrW(hwnd, -20)) & 0x08000080) !== 0
  )
    return;
  try {
    return describeWindow(win, hwnd, true);
  } catch (error) {
    if (!(error instanceof Ineligible)) throw error;
    return;
  }
}
function bindBrowser(win, target) {
  const chrome = /^chrome\.exe$/i.test(target.app);
  if (!chrome && !/^msedge\.exe$/i.test(target.app)) return target;
  const appUserModelId = win.appUserModelId(target.hwnd);
  const valid = chrome
    ? /^Chrome(?:[. _-][a-z0-9._ -]+)?$/i
    : /^MSEdge(?:[. _-][a-z0-9._ -]+)?$/i;
  if (
    appUserModelId !== undefined &&
    (!readable(appUserModelId, 128) ||
      appUserModelId !== appUserModelId.trim() ||
      !valid.test(appUserModelId))
  )
    throw Error(browserIdentity);
  // Reading the Shell property can cross a process boundary. Confirm the
  // original handle, owner, image, title and bounds again before binding.
  if (!matches(target, candidate(win, target.hwnd))) throw Error(changed);
  return { ...target, appUserModelId };
}
function locateWindow(win, selector) {
  if (!win.inputActive()) throw Error(locked);
  if (selector.kind === "manual") return selector;
  const foreground = BigInt(win.GetForegroundWindow());
  const handles = [];
  if (selector.kind === "current") handles.push(foreground);
  else if (
    !win.EnumWindows((hwnd) => {
      if (handles.length >= 4096) return 0;
      handles.push(BigInt(hwnd));
      return 1;
    }, 0)
  )
    throw Error(unavailable);
  const matches = [];
  for (const hwnd of handles) {
    const item = candidate(win, hwnd);
    if (!item) continue;
    if (selector.kind === "app" && !matchesApplication(selector.name, item.app))
      continue;
    if (selector.kind === "title" && item.title !== selector.title) continue;
    matches.push(item);
    if (matches.length > 1) break;
  }
  const target =
    matches.length === 1 ? bindBrowser(win, matches[0]) : undefined;
  if (!win.inputActive()) throw Error(locked);
  if (BigInt(win.GetForegroundWindow()) !== foreground) throw Error(changed);
  if (target)
    return {
      kind: "found",
      target,
      foreground: target.hwnd === foreground,
    };
  return {
    kind: "manual",
    reason: matches.length ? "ambiguous" : "missing",
    ...(selector.name ? { name: selector.name } : {}),
    ...(selector.title ? { title: selector.title } : {}),
  };
}
// No screen capture here. Keep the executable path in the host process and
// bind a returning application to its original Win32 process and window.
export function controlDesktop(anchor = process.argv[1], win = bind(anchor)) {
  return {
    // Check for takeover without reading an unrelated window's title or contents.
    foregroundHandle() {
      if (!win.inputActive()) throw Error(locked);
      const hwnd = BigInt(win.GetForegroundWindow());
      if (!hwnd) throw Error(changed);
      return hwnd;
    },
    current: () =>
      physical(win, () => {
        const front = bindBrowser(win, foreground(win, undefined, true));
        if (BigInt(win.GetForegroundWindow()) !== front.hwnd)
          throw Error(changed);
        return front;
      }),
    locate: (goal, name) =>
      physical(win, () => locateWindow(win, windowSelector(goal, name))),
    inspect(target, point) {
      if (!win.inputActive()) throw Error(locked);
      return physical(win, () => {
        const live = candidate(win, target.hwnd);
        if (!live) throw Error(changed);
        if (point) {
          const { x, y } = point;
          if (
            ![x, y].every(
              (n) => Number.isInteger(n) && n >= -2147483648 && n <= 2147483647,
            ) ||
            x < live.x ||
            y < live.y ||
            x >= live.x + live.width ||
            y >= live.y + live.height
          )
            throw Error(changed);
          // Win64 passes POINT by value as two signed 32-bit coordinates.
          // Hit-testing only. The MCP receives an Invoke request, no coordinates.
          const packed = BigInt(x >>> 0) | (BigInt(y >>> 0) << 32n);
          const hit = win.WindowFromPoint(packed);
          if (!hit || BigInt(win.GetAncestor(hit, 2)) !== live.hwnd)
            throw Error("后台按钮被遮挡，已停止。");
        }
        const bound = bindBrowser(win, live);
        if (bound.appUserModelId !== target.appUserModelId)
          throw Error(changed);
        return bound;
      });
    },
    activate(target) {
      if (!win.inputActive()) throw Error(locked);
      const current = physical(win, () => {
        const live = candidate(win, target.hwnd);
        return live && bindBrowser(win, live);
      });
      if (!current || !matches(current, target)) throw Error(changed);
      if (BigInt(win.GetForegroundWindow()) === target.hwnd) return true;
      return !!win.SetForegroundWindow(target.hwnd);
    },
  };
}
const matches = (selected, target) =>
  Object.keys(selected).every((key) => selected[key] === target?.[key]);

function render(win, target, pixels) {
  const { hwnd, width, height } = target;
  // A new memory DC and a zero-filled device bitmap. No screen DC or blit.
  const dc = win.CreateCompatibleDC(0);
  if (!dc) throw Error(failed);
  let bitmap;
  try {
    bitmap = win.CreateBitmap(width, height, 1, 32, pixels);
    if (!bitmap) throw Error(failed);
    const previous = win.SelectObject(dc, bitmap);
    if (!previous) throw Error(failed);
    foreground(win, target);
    if (!win.PrintWindow(hwnd, dc, 2)) throw Error(failed); // PW_RENDERFULLCONTENT
    if (!win.SelectObject(dc, previous)) throw Error(failed);
    // GetDIBits requires a deselected bitmap. Negative height requests top-down BGRA.
    const info = Buffer.alloc(44);
    info.writeUInt32LE(40);
    info.writeInt32LE(width, 4);
    info.writeInt32LE(-height, 8);
    info.writeUInt16LE(1, 12);
    info.writeUInt16LE(32, 14);
    if (win.GetDIBits(dc, bitmap, 0, height, pixels, info, 0) !== height)
      throw Error(failed);
  } finally {
    // Delete the DC first, including when the old bitmap could not be restored.
    try {
      if (!win.DeleteDC(dc)) throw Error(failed);
    } finally {
      if (bitmap && !win.DeleteObject(bitmap)) throw Error(failed);
    }
  }
}

function scale(src, target) {
  const ratio = Math.min(1, 1280 / Math.max(target.width, target.height));
  const width = Math.max(1, Math.round(target.width * ratio));
  const height = Math.max(1, Math.round(target.height * ratio));
  const rgba = new Uint8Array(width * height * 4);
  let hasDetail = false;
  for (let y = 0; y < height; y++) {
    const row = Math.floor(((y + 0.5) * target.height) / height) * target.width;
    for (let x = 0; x < width; x++) {
      const i = 4 * (row + Math.floor(((x + 0.5) * target.width) / width));
      const j = 4 * (y * width + x);
      rgba[j] = src[i + 2];
      rgba[j + 1] = src[i + 1];
      rgba[j + 2] = src[i];
      rgba[j + 3] = 255;
      if (!hasDetail)
        hasDetail =
          Math.max(
            Math.abs(rgba[j] - rgba[0]),
            Math.abs(rgba[j + 1] - rgba[1]),
            Math.abs(rgba[j + 2] - rgba[2]),
          ) >= 6;
    }
  }
  if (!hasDetail) throw Error("窗口返回空白画面，请换一个窗口。");
  return { width, height, rgba };
}

export function createCapture(anchor, win = bind(anchor)) {
  let selected,
    disposed = false;
  return {
    select() {
      if (disposed) throw Error(changed);
      selected = undefined;
      selected = Object.freeze(physical(win, () => foreground(win)));
      return selected;
    },
    frame(target) {
      if (!selected || !matches(selected, target)) throw Error(changed);
      const pixels = Buffer.alloc(selected.width * selected.height * 4);
      try {
        return physical(win, () => {
          render(win, selected, pixels);
          const frame = scale(pixels, selected);
          foreground(win, selected);
          return frame;
        });
      } catch (error) {
        selected = undefined;
        throw error;
      } finally {
        pixels.fill(0);
      }
    },
    dispose() {
      selected = undefined;
      disposed = true;
    },
  };
}

// An ownerless dialog cannot leave another process disabled if the worker exits.
export function confirmShare(
  anchor,
  target,
  modelLabel,
  win,
  { realtime = false, voice } = {},
) {
  if (!readable(modelLabel, 120) || !readable(target?.title, 240)) return false;
  if (realtime && !["cloud", "local"].includes(voice)) return false;
  try {
    win ??= bind(anchor);
    return physical(win, () => {
      const chosen = foreground(win, target);
      const title = realtime
        ? "DSH-Sky · 确认实时音视频"
        : "DSH-Sky · 确认共享窗口";
      const terms = realtime
        ? [
            "持续采集此窗口并开启麦克风，最长 2 分钟，最多 8 轮。",
            voice === "cloud"
              ? "录音将分段发送给 DeepSeek 进行云端转写。"
              : "录音分段在本地转写，音频留在本机。",
            "仅在收到语音转写后，才将窗口关键帧和转写文字发给上方的 DeepSeek 默认模型回答问题。可能计费，Harness 可能缓存图片附件。",
            "本机朗读回复时可以插话。此模式只读，仅回答和标注，不会执行电脑操作。",
          ]
        : [
            "接下来 2 分钟内仅采集此窗口。仅在收到语音转写后，才将图片交给上方的默认模型分析，可能计费。不会发到聊天中，Harness 可能缓存图片附件。",
            "共享不会自动操作窗口。点击标注位置需要你逐次确认。请仅共享可信内容。",
          ];
      const message = [
        realtime ? "允许共享以下窗口并使用麦克风吗？" : "是否共享以下窗口？",
        "窗口：" + chosen.title,
        "应用：" + chosen.app,
        "模型：" + modelLabel,
        "",
        ...terms,
        "",
        realtime
          ? "确认后请留在原窗口。按 Ctrl + Alt + J 停止共享和收音。"
          : "确认后请留在原窗口。按 Ctrl + Alt + J 停止共享。",
      ].join("\n");
      const flags = 0x40000 | 0x10000 | 0x100 | 0x30 | 1;
      if (win.MessageBoxW(null, message, title, flags) !== 1) return false;
      // Let Windows restore focus. Never pull it away from another open app.
      const wait = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < 10; i++) {
        const active = BigInt(win.GetForegroundWindow());
        if (active === chosen.hwnd) break;
        if (!active) {
          const owner = [0];
          if (
            !win.inputActive() ||
            win.GetWindowThreadProcessId(chosen.hwnd, owner) !== chosen.tid ||
            owner[0] !== chosen.pid
          )
            return false;
          win.SetForegroundWindow(chosen.hwnd);
        }
        Atomics.wait(wait, 0, 0, 30);
      }
      foreground(win, chosen);
      return true;
    });
  } catch {
    return false;
  }
}
