import { win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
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
    "int __stdcall GetLastInputInfo(_Inout_ void *)",
    "uintptr_t __stdcall GetClassLongPtrW(uintptr_t, int)",
    "uint32_t __stdcall GetDoubleClickTime()",
    "int __stdcall GetClassNameW(uintptr_t, _Out_ void *, int)",
    "intptr_t __stdcall GetWindowLongPtrW(uintptr_t, int)",
    "uint32_t __stdcall MapVirtualKeyW(uint32_t, uint32_t)",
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

function currentWindow(win, target) {
  // select() also checks the input desktop, session lock, process start,
  // display affinity, window class, title, geometry and physical DPI.
  const current = win.select();
  if (Object.keys(current).some((key) => current[key] !== target[key]))
    throw Error(changed);
}

function clientThread(win, target, hwnd) {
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
  return tid;
}

function locate(win, target, point, previous) {
  currentWindow(win, target);
  const [x, y] = point;
  // Windows x64 passes POINT by value in one 64-bit register.
  const packed = (BigInt(y) << 32n) | BigInt.asUintN(32, BigInt(x));
  const hwnd = BigInt(win.WindowFromPoint(packed));
  const tid = clientThread(win, target, hwnd);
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
  const focus = foregroundInfo(win, target, previous?.hwnd).focus;
  if (BigInt(win.WindowFromPoint(packed)) !== hwnd) throw Error(changed);
  return { hwnd, tid, position, focus };
}

function foregroundInfo(win, target, allowedCapture) {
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
  if (capture && capture !== allowedCapture) throw Error(busy);
  // Inspect only mouse buttons and modifier keys, never typed characters.
  for (const key of [1, 2, 4, 5, 6, 16, 17, 18, 91, 92])
    if (win.GetAsyncKeyState(key) & 0x8000) throw Error(busy);
  if (BigInt(win.GetForegroundWindow()) !== target.hwnd) throw Error(changed);
  return { focus: info.readBigUInt64LE(16), capture };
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

const unverified = "操作可能已部分投递，请核对当前窗口，不要直接重试。";

// DPI awareness belongs to the thread. Restore it before every await.
function physical(win, read) {
  const previous = win.SetThreadDpiAwarenessContext(-4);
  if (!previous) throw Error(changed);
  try {
    return read();
  } finally {
    if (!win.SetThreadDpiAwarenessContext(previous)) throw Error(changed);
  }
}

function inside(target, point) {
  if (!point || Object.keys(point).length !== 2) throw Error(changed);
  const { x, y } = point;
  if (
    ![x, y].every(
      (n) => Number.isInteger(n) && n >= -2147483648 && n <= 2147483647,
    ) ||
    x < target.x ||
    y < target.y ||
    x >= target.x + target.width ||
    y >= target.y + target.height
  )
    throw Error(changed);
  return [x, y];
}

const navigationKeys = new Map([
  ["Tab", 9],
  ["Escape", 27],
  ["PageUp", 33],
  ["PageDown", 34],
  ["End", 35],
  ["Home", 36],
  ["ArrowLeft", 37],
  ["ArrowUp", 38],
  ["ArrowRight", 39],
  ["ArrowDown", 40],
]);

function sequence(target, action) {
  if (
    !action ||
    Object.keys(action).length !== (action.kind === "drag" ? 3 : 2)
  )
    throw Error(changed);
  if (action.kind === "key") {
    if (action.key === "Ctrl+A") return [{ message: 0xb1, vk: 0 }];
    const vk = navigationKeys.get(action.key);
    if (!vk) throw Error("不支持此按键。");
    return [
      { message: 0x100, vk },
      { message: 0x101, vk },
    ];
  }
  const point = inside(target, action.from);
  if (action.kind === "rightClick")
    return [
      { point, message: 0x204, button: 2 },
      { point, message: 0x205, button: 0 },
    ];
  const down = { point, message: 0x201, button: 1 };
  const up = { point, message: 0x202, button: 0 };
  if (action.kind === "hold")
    return [down, { ...up, wait: 500, recheck: true }];
  if (action.kind === "doubleClick")
    return [
      down,
      up,
      { point, message: 0x203, button: 1, recheck: true },
      { ...up },
    ];
  if (action.kind === "drag") {
    const to = inside(target, action.to);
    const dx = to[0] - point[0],
      dy = to[1] - point[1];
    // The entire sequence of client messages is known before pressing.
    // Never interpolate through a new control or move the system cursor.
    const count = Math.min(16, Math.max(Math.abs(dx), Math.abs(dy)));
    if (!count) throw Error(changed);
    const steps = [down];
    for (let i = 1; i <= count; i++) {
      steps.push({
        point: [
          point[0] + Math.round((dx * i) / count),
          point[1] + Math.round((dy * i) / count),
        ],
        message: 0x200,
        button: 1,
        wait: 16,
      });
    }
    return [...steps, { ...up, point: to, recheck: true }];
  }
  throw Error(changed);
}

function keyboardHit(win, target, step) {
  currentWindow(win, target);
  const { focus } = foregroundInfo(win, target);
  if (!focus || clientThread(win, target, focus) !== target.tid)
    throw Error(changed);
  const buf = Buffer.alloc(520);
  const length = win.GetClassNameW(focus, buf, 260);
  if (length <= 0 || length >= 259) throw Error(changed);
  const klass = buf.toString("utf16le", 0, length * 2);
  // EM_SETSEL(0, -1) is defined for plain Edit. Do not fake modifier
  // state or target an unknown control with a class-specific message.
  if (!step.vk && !/^Edit$/i.test(klass))
    throw Error("仅支持在标准的非密码编辑框中全选。");
  if (/^(?:Edit$|RichEdit)/i.test(klass)) {
    const style = Number(win.GetWindowLongPtrW(focus, -16));
    const password = [0];
    if (
      !style ||
      style & 0x20 ||
      !win.SendMessageTimeoutW(focus, 0xd2, 0, 0, 0x23, 100, password) ||
      Number(password[0]) !== 0
    )
      throw Error("无法核实非密码编辑框，已停止。");
    // EM_GETPASSWORDCHAR is read-only but passes through the other process.
    currentWindow(win, target);
    if (
      clientThread(win, target, focus) !== target.tid ||
      foregroundInfo(win, target).focus !== focus
    )
      throw Error(changed);
  }
  let position = -1;
  if (step.vk) {
    const scan = win.MapVirtualKeyW(step.vk, 0);
    if (!Number.isInteger(scan) || scan < 1 || scan > 255) throw Error(changed);
    // Repeat count, hardware scan, extended-key and up/previous-state bits.
    position =
      1 +
      scan * 65536 +
      (step.vk >= 33 ? 0x1000000 : 0) +
      (step.message === 0x101 ? 0xc0000000 : 0);
  }
  return { hwnd: focus, focus, klass, position };
}

function gestureHit(win, target, step, previous) {
  if (step.vk !== undefined) return keyboardHit(win, target, step);
  const hit = locate(win, target, step.point, previous);
  if (
    hit.tid !== target.tid ||
    !hit.focus ||
    clientThread(win, target, hit.focus) !== target.tid
  )
    throw Error(changed);
  // Only a class registered with CS_DBLCLKS handles WM_LBUTTONDBLCLK.
  if (
    step.message === 0x203 &&
    !(Number(win.GetClassLongPtrW(hit.hwnd, -26)) & 8)
  )
    throw Error("该控件不支持双击。");
  return hit;
}

function inputTick(win) {
  const data = Buffer.alloc(8);
  data.writeUInt32LE(data.length);
  if (!win.GetLastInputInfo(data)) throw Error(changed);
  return data.readUInt32LE(4);
}

function cancelCapture(win, target, hit, tick) {
  // These are window messages, not held OS buttons. Never synthesize
  // an up/drop after interruption. WM_CANCELMODE only releases a capture
  // that this press acquired on the same, still-focused client.
  physical(win, () => {
    currentWindow(win, target);
    if (clientThread(win, target, hit.hwnd) !== hit.tid) throw Error(changed);
    const { focus, capture } = foregroundInfo(win, target, hit.hwnd);
    if (inputTick(win) !== tick) throw Error(changed);
    if (
      focus === hit.focus &&
      capture === hit.hwnd &&
      !win.SendMessageTimeoutW(hit.hwnd, 0x1f, 0, 0, 0x23, 100, [0])
    )
      throw Error(unverified);
  });
}

// A driver binds one local request before its separate native approval.
// Never share it between actions, including failures and rejected checks.
export function createGestureDriver(
  anchor = process.argv[1],
  win = bind(anchor),
) {
  let prepared,
    used = false;
  async function dispatch(
    target,
    action,
    { signal, check, recheckTargets, delay } = {},
  ) {
    const plan = prepared;
    prepared = undefined;
    used = true;
    if (
      !plan ||
      typeof check !== "function" ||
      typeof recheckTargets !== "function" ||
      typeof delay !== "function" ||
      !isDeepStrictEqual(target, plan.target) ||
      !isDeepStrictEqual(action, plan.action)
    )
      throw Error(changed);
    signal.throwIfAborted();
    // Consent changes the tick, so sample only after approval. The Rust
    // guard checks from the end of consent. Also cover the local hit-test gap.
    const tick = inputTick(win);
    let attempted = false,
      pressed,
      first;
    try {
      for (const step of plan.steps) {
        signal.throwIfAborted();
        if (step.wait) {
          await delay(step.wait, signal);
          signal.throwIfAborted();
        }
        if ((await check()) === false) throw Error(changed);
        signal.throwIfAborted();
        // Virtualized lists can swap the item under the same HWND and
        // coordinates. Re-read the approved UIA identity before committing.
        if (step.recheck) {
          if ((await recheckTargets()) === false) throw Error(changed);
          signal.throwIfAborted();
          if ((await check()) === false) throw Error(changed);
          signal.throwIfAborted();
        }
        physical(win, () => {
          if (!attempted) {
            // Check every later target and capability (including double click)
            // before sending the first press. Re-read each again at dispatch.
            for (const next of plan.steps.slice(1)) {
              signal.throwIfAborted();
              if (
                !isDeepStrictEqual(gestureHit(win, plan.target, next), next.hit)
              )
                throw Error(changed);
            }
          }
          const hit = gestureHit(
            win,
            plan.target,
            step,
            pressed ? step.hit : undefined,
          );
          if (!isDeepStrictEqual(hit, step.hit)) throw Error(changed);
          if (
            step.message === 0x203 &&
            performance.now() - first >= win.GetDoubleClickTime()
          )
            throw Error(unverified);
          if (
            foregroundInfo(win, plan.target, pressed?.hwnd).focus !== hit.focus
          )
            throw Error(changed);
          if (inputTick(win) !== tick) throw Error(busy);
          signal.throwIfAborted();
          if (!attempted) first = performance.now();
          attempted = true;
          if (step.button) pressed = hit;
          if (
            !win.SendMessageTimeoutW(
              hit.hwnd,
              step.message,
              step.vk ?? step.button,
              hit.position,
              0x23,
              350,
              [0],
            )
          )
            throw Error(unverified);
          if (!step.button) pressed = undefined;
        });
      }
      signal.throwIfAborted();
      return { dispatched: true };
    } catch (error) {
      if (pressed) {
        try {
          cancelCapture(win, plan.target, pressed, tick);
        } catch {
          throw Error(
            "操作可能已部分投递，无法安全确认鼠标捕获已解除，请检查原窗口。",
          );
        }
      }
      if (attempted) throw Error(unverified);
      throw error;
    }
  }
  dispatch.captureFocus = (target, action) => {
    if (prepared || used) throw Error(changed);
    const steps = sequence(target, action);
    physical(win, () => {
      for (const step of steps) {
        step.hit = gestureHit(win, target, step);
        if (
          step.hit.hwnd !== steps[0].hit.hwnd ||
          step.hit.focus !== steps[0].hit.focus
        )
          throw Error(changed);
      }
    });
    prepared = {
      target: { ...target },
      action: structuredClone(action),
      steps,
    };
  };
  return dispatch;
}
