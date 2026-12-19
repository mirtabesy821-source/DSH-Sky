import { setTimeout as sleep } from "node:timers/promises";
import { createBackend } from "./backend.mjs";
import { createOverlay } from "./overlay.mjs";
import { createCuaMcp } from "./cua-mcp.mjs";
import { createCuaWindow } from "./cua-window.mjs";
import { controlDesktop } from "./capture.mjs";
import { checkTarget, matchesApplication } from "./actions.mjs";
import { infer, resolveModel } from "./inference.mjs";

const changed = "前台应用或窗口已改变，任务已停止。";
const unavailable = "默认模型已改变或不受支持，请选择 DeepSeek 模型。";
const blocked =
  /^(?:cmd|powershell(?:_ise)?|pwsh|bash|wsl|conhost|wt|WindowsTerminal|regedit|mmc|runas|taskmgr|rundll32|mshta|wscript|cscript|CredentialUIBroker|Code|devenv|WindowsPowerShell|DeepSeek Harness)\.exe$/i;
function sameWindow(a, b) {
  return [
    "app",
    "hwnd",
    "pid",
    "tid",
    "started",
    "path",
    "klass",
    "dpi",
    "x",
    "y",
    "width",
    "height",
  ].every((k) => a[k] === b[k]);
}
function compact(value, size) {
  return value.length <= size
    ? value
    : value.slice(0, size - 1).toWellFormed() + "…";
}
function validGoal(text) {
  return (
    typeof text === "string" &&
    text.trim() &&
    text.length <= 500 &&
    text.isWellFormed() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)
  );
}
const production = {
  backend: createBackend,
  overlay: () => createOverlay(process.argv[1]),
  mcp: createCuaMcp,
  desktop: controlDesktop,
  window: createCuaWindow,
  resolve: resolveModel,
  infer,
  delay: (ms, signal) => sleep(ms, null, { signal }),
};

// Issued only from the native control button. Nothing here consumes a chat
// session, a chat API or a remote "approve" command.
export async function runControl(
  scope,
  { text, signal: outer, confirm, caption, onTiming, prepared },
  deps = production,
) {
  outer.throwIfAborted();
  if (!validGoal(text)) throw Error("请提供不超过 500 个字符的单行任务。");
  const local = new AbortController();
  const signal = AbortSignal.any([outer, local.signal]);
  const timer = setTimeout(
    () => local.abort(Error("任务已达两分钟，已停止。")),
    120000,
  );
  const stopped = Promise.withResolvers();
  const onAbort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  let rust,
    client,
    model,
    desktop,
    current,
    ordered = false,
    foregroundGuard,
    invokePoint,
    reviewing = false;
  const apps = [];
  let stepStart = 0,
    approvalMs = 0,
    modelMs = 0,
    frame,
    bounds,
    pendingOverlay;
  function startStep() {
    stepStart = performance.now();
    approvalMs = modelMs = 0;
    frame = bounds = undefined;
  }
  // Window bounds may omit Win32's invisible resize borders. Translate the
  // exact screenshot-relative point into the original physical window.
  function markPoint({ x, y }) {
    const t = current.target;
    if (
      !current.visual ||
      !frame ||
      !bounds ||
      ![x, y].every((v) => Number.isInteger(v) && v >= 0 && v < 1000)
    )
      throw Error(changed);
    const px = bounds.x + Math.floor((x * bounds.width) / 1000);
    const py = bounds.y + Math.floor((y * bounds.height) / 1000);
    function axis(v, origin, size) {
      const center = Math.round(((v - origin) * 1000) / size);
      const r = Math.max(4, Math.min(45, Math.round(12500 / size)));
      const start = Math.max(center - r, 0);
      return [start, Math.min(center + r, 1000) - start];
    }
    const [left, w] = axis(px, t.x, t.width),
      [top, h] = axis(py, t.y, t.height);
    pendingOverlay = deps.overlay();
    if (!pendingOverlay.show(t, [{ x: left, y: top, w, h }], 21000))
      throw Error("无法在目标窗口标出位置，未点击。");
    return py;
  }
  function checkBounds(b) {
    const t = current.target;
    const edges = (r) => [r.x, r.y, r.x + r.width, r.y + r.height];
    const base = edges(t);
    const margin = Math.ceil((16 * (t.dpi || 96)) / 96);
    if (
      !b ||
      b.width <= 0 ||
      b.height <= 0 ||
      !edges(b).every(
        (v, i) => Number.isSafeInteger(v) && Math.abs(v - base[i]) <= margin,
      ) ||
      b.x < t.x ||
      b.y < t.y ||
      b.x + b.width > t.x + t.width ||
      b.y + b.height > t.y + t.height
    )
      throw Error("画面与所选窗口边界不符，已停止。");
  }
  const request = async (data) => {
    signal.throwIfAborted();
    const out = await rust.request(data);
    signal.throwIfAborted();
    return out;
  };
  function pinned() {
    signal.throwIfAborted();
    const selected = scope.get("agentDefaultModel")?.currentSelection();
    if (
      model.provider !== selected?.provider ||
      model.model !== selected?.model
    )
      throw Error(unavailable);
  }
  async function verify(checkGuard = true) {
    pinned();
    await checkTarget(scope, current.target.app);
    pinned();
    if (foregroundGuard) {
      await checkTarget(scope, foregroundGuard.app);
      pinned();
      const front = desktop.current();
      if (
        !sameWindow(front, foregroundGuard) ||
        front.title !== foregroundGuard.title
      )
        throw Error(changed);
    }
    const target = foregroundGuard
      ? desktop.inspect(current.target, invokePoint)
      : desktop.current();
    if (
      !sameWindow(target, current.target) ||
      (current.observedTitle !== undefined &&
        target.title !== current.observedTitle)
    )
      throw Error(changed);
    if (checkGuard) await request({ op: "check" });
    return target;
  }
  async function arm() {
    const target = await verify(false);
    await request({ op: "arm", hwnd: Number(target.hwnd) });
  }
  async function review(prompt, options = {}, point) {
    if (foregroundGuard) throw Error("后台仅允许明确的普通导航按钮，已停止。");
    if (reviewing || !prompt || prompt.length > (options.appGrant ? 165 : 90))
      return false;
    reviewing = true;
    try {
      await verify();
      await request({ op: "pause" });
      if (point) options.avoidY = markPoint(point);
      const start = performance.now();
      const decision = await confirm(prompt, options);
      approvalMs += performance.now() - start;
      signal.throwIfAborted();
      if (decision !== true && !(options.offerVisual && decision === "visual"))
        return false;
      if (point && !pendingOverlay?.isVisible())
        throw Error("标记已失效，未点击。");
      // Wait for the non-activating button to finish its mouse-up.
      await deps.delay(90, signal);
      await arm();
      return decision;
    } finally {
      pendingOverlay?.dispose();
      pendingOverlay = undefined;
      reviewing = false;
    }
  }
  async function grant(_prompt, appName) {
    if (
      !current ||
      current.granted ||
      !appName ||
      appName.length > 44 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(appName)
    )
      return false;
    const label = current.target.app;
    if (label.length > 32) return false;
    const who = appName === label ? label : appName + " / " + label;
    const offerVisual = model.vision === true;
    const suffix =
      (ordered
        ? "仅本任务连续操作，可后台调用已授权窗口的指定导航按钮。"
        : "仅本任务允许按需启动、连续操作。") +
      "任务和控件名可交给 DeepSeek，可能计费。" +
      (offerVisual ? "选画面会一并发送窗口截图，可能缓存。" : "");
    const header = "授权「" + who + "」";
    const room = 165 - header.length - suffix.length - 7;
    if (room < 14) return false;
    const title = compact(
      current.observedTitle,
      Math.min(34, Math.floor(room * 0.5)),
    );
    const accepted = await review(
      header +
        " · " +
        title +
        " · " +
        compact(text, room - title.length) +
        "？" +
        suffix,
      { appGrant: true, offerVisual },
    );
    if (!accepted) return false;
    current.granted = true;
    current.visual = accepted === "visual";
    return true;
  }
  async function choose(name) {
    const matches = apps.filter(
      (entry) => name && matchesApplication(name, entry.target.app),
    );
    if (matches.length > 1 || (current && matches[0] === current))
      throw Error("无法确定目标应用，已停止。");
    if (current) {
      const live = await verify();
      current.target = live;
      const returning = matches[0];
      // A fully named route can revisit a controls-only window without
      // moving focus. Keep the original foreground guard armed throughout.
      if (
        ordered &&
        returning?.granted &&
        !returning.visual &&
        !current.visual &&
        typeof desktop.inspect === "function"
      ) {
        const front = foregroundGuard ?? live;
        const found = desktop.locate(text, name);
        if (
          !found.target ||
          !sameWindow(found.target, returning.target) ||
          found.target.title !== returning.target.title
        )
          throw Error(changed);
        current = returning;
        current.observedTitle = current.target.title;
        foregroundGuard = sameWindow(front, current.target) ? undefined : front;
        await verify();
        return;
      }
      await request({ op: "pause" });
      foregroundGuard = undefined;
    }
    const found = desktop.locate(text, name);
    if (name && found.reason === "unknown")
      throw Error("请明确说明要切换到的应用。");
    let target = matches[0]?.target ?? found.target;
    if (!target) {
      const wanted = name || found.name;
      const why = found.reason === "ambiguous" ? "多个匹配窗口，" : "";
      caption(
        why + "请在 4 秒内切到" + (wanted ? "「" + wanted + "」" : "目标窗口"),
      );
      await deps.delay(4000, signal);
      pinned();
      target = desktop.current();
      if (
        (wanted && !matchesApplication(wanted, target.app)) ||
        (found.title && found.title !== target.title)
      )
        throw Error("所选窗口与指定目标不符。");
    } else {
      if (blocked.test(target.app)) throw Error("此应用不适合自动操作。");
      if (name && !matchesApplication(name, target.app))
        throw Error("所选应用与指定目标不符。");
      await checkTarget(scope, target.app);
      pinned();
      if (matches[0] || !found.foreground) {
        caption("正在定位 " + target.app);
        if (!desktop.activate(target)) {
          caption("请在 4 秒内切到「" + target.app + "」的原窗口");
          await deps.delay(4000, signal);
        } else await deps.delay(90, signal);
      }
      pinned();
      const live = desktop.current();
      if (!sameWindow(live, target) || live.title !== target.title)
        throw Error(changed);
    }
    if (blocked.test(target.app)) throw Error("此应用不适合自动操作。");
    if (matches.length) current = matches[0];
    else {
      if (apps.some((entry) => entry.target.app === target.app))
        throw Error(changed);
      current = {
        target,
        view: deps.window(client, target),
        granted: false,
        visual: false,
      };
      apps.push(current);
    }
    current.observedTitle = target.title;
    await arm();
  }
  async function observe() {
    const { title } = await verify();
    current.observedTitle = title;
    const read = async () => {
      caption(
        current.visual
          ? "正在核对窗口画面与控件"
          : "正在读取 " + current.target.app + " 的控件",
      );
      const screen = await current.view.observe(signal, title, {
        visual: current.visual,
        allowEmpty: !current.granted && model.vision === true,
      });
      if (!current.granted) throw Error("未能核验本次应用授权，已停止。");
      await verify();
      return screen;
    };
    const wasVisual = current.visual;
    let screen = await read();
    // The first MCP read asks for app consent. Pixels are never requested
    // before the physical choice. Later reads combine UIA and one fresh image.
    if (current.visual && !wasVisual) screen = await read();
    if (current.visual) {
      if (!screen.frame) throw Error("未收到本次授权的窗口画面。");
      checkBounds(screen.bounds);
      frame = screen.frame;
      bounds = screen.bounds;
    } else if (screen.frame) throw Error("未授权画面，已停止。");
    if (!current.visual && !screen.nodes.length)
      throw Error("没有可用控件，请换用支持画面的模型并选择「控件＋画面」。");
    return request({
      op: "seen",
      app: current.target.app,
      nodes: screen.nodes,
      fast: true,
      visual: current.visual,
    });
  }
  async function run() {
    desktop = deps.desktop();
    rust = deps.backend({ signal, onStop: (error) => local.abort(error) });
    const gates = {
      signal,
      confirm: grant,
      async beforeRun() {
        await verify();
        if (invokePoint)
          await request({ op: "arm", hwnd: Number(current.target.hwnd) });
      },
    };
    client = prepared ? prepared.claim(gates) : deps.mcp(gates);
    // A cached model can resolve before Rust replies. Its pipe accepts one
    // request at a time, so even the first arm must wait for start.
    const started = request({ op: "start", goal: text });
    async function prepare() {
      model = await deps.resolve(scope, signal, true);
      if (!["deepseek-account", "deepseek-official"].includes(model.provider))
        throw Error(unavailable);
      const first = await started;
      pinned();
      // A fully named sequence starts with its own destination. Do not
      // bind the current foreground window while waiting for that switch.
      ordered = first.kind === "switch";
      if (first.kind === "observe") await choose();
    }
    // Warm only this task's private connection while resolving the configured
    // model and finding its target. No MCP tools run until all gates are ready.
    let [next] = await Promise.all([started, client.ready(), prepare()]);
    startStep();
    while (!signal.aborted) {
      switch (next.kind) {
        case "observe":
          next = await observe();
          break;
        case "plan": {
          caption(
            "已执行 " +
              next.count +
              " 步 · DeepSeek 正在核对" +
              (current.visual ? "画面与控件" : "控件"),
          );
          await verify();
          const start = performance.now();
          const reply = await deps.infer(scope, {
            model,
            text: next.input,
            control: true,
            navigation: ordered && !current.visual,
            signal,
            visual: current.visual,
            frames: current.visual ? [frame] : [],
            beforeSubmit: () => verify(),
          });
          modelMs += performance.now() - start;
          await verify();
          next = await request({ op: "propose", reply });
          break;
        }
        case "confirm":
          if (!(await review(next.prompt, {}, next.point)))
            throw Error("已取消该步骤，任务已停止。");
          next = await request({ op: "approve" });
          break;
        case "execute": {
          await verify();
          caption("正在操作 " + current.target.app + " · 移动鼠标可接管");
          let result;
          try {
            if (foregroundGuard) {
              if (!ordered || current.visual || next.action.kind !== "click")
                throw Error(changed);
              invokePoint = current.view.buttonCenter(next.action);
              if (!invokePoint) throw Error("无法核对后台按钮，已停止。");
              await verify();
            } else if (
              ordered &&
              !current.visual &&
              next.action.kind === "click"
            ) {
              // A foreground UIA invocation can transiently focus the button
              // HWND too. Arm only for an observed ordinary navigation button.
              invokePoint = current.view.buttonCenter?.(next.action);
            }
            result = await current.view.act(next.action, signal, {
              invokeOnly: !!foregroundGuard,
            });
          } finally {
            invokePoint = undefined;
          }
          if (result?.dispatched !== true)
            throw Error("无法确认操作已投递，请检查窗口。");
          if (foregroundGuard) {
            // Some UIA implementations focus the invoked owner. End the
            // one-way transfer as soon as the dispatch returns.
            const front = desktop.current();
            if (sameWindow(front, current.target)) foregroundGuard = undefined;
            else if (
              result.foregroundChanged === true ||
              !sameWindow(front, foregroundGuard) ||
              front.title !== foregroundGuard.title
            )
              throw Error(changed);
            await request({ op: "arm", hwnd: Number(front.hwnd) });
          }
          onTiming?.({
            stepMs: Math.max(0, performance.now() - stepStart - approvalMs),
            modelMs,
          });
          startStep();
          // An action can change the document title. The next observation
          // must still come from the same native and MCP window.
          current.observedTitle = undefined;
          const settle = next.action.kind === "type" ? 65 : 100;
          next = await request({ op: "acted" });
          // Changing applications already includes a foreground-settle wait.
          // Stay guarded through both the outgoing and incoming window checks.
          if (next.kind !== "switch") await deps.delay(settle, signal);
          await verify();
          break;
        }
        case "switch":
          await choose(next.app);
          next = await request({ op: "switched" });
          break;
        case "done":
          return next.message;
        default:
          throw Error("原生后台状态无效，任务已停止。");
      }
    }
    signal.throwIfAborted();
  }
  try {
    return await Promise.race([stopped.promise, run()]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    local.abort();
    pendingOverlay?.dispose();
    pendingOverlay = undefined;
    await Promise.all([client?.close(), rust?.close()]);
  }
}
