import { setTimeout as sleep } from "node:timers/promises";
import { createBackend } from "./backend.mjs";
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
  { text, signal: outer, confirm, caption },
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
    reviewing = false;
  const apps = [];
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
    const target = desktop.current();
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
  async function review(prompt) {
    if (reviewing || !prompt || prompt.length > 90) return false;
    reviewing = true;
    try {
      await verify();
      await request({ op: "pause" });
      if ((await confirm(prompt)) !== true) return false;
      // Let the non-activating approval button finish its mouse-up.
      await deps.delay(180, signal);
      await arm();
      return true;
    } finally {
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
    const suffix =
      "？允许按需启动并连续操作。任务及控件名交给 DeepSeek，可能计费。";
    const header = "授权「" + who + "」";
    const room = 90 - header.length - suffix.length;
    if (room < 9) return false;
    const accepted = await review(
      header + " · " + compact(text, room - 3) + suffix,
    );
    if (accepted) current.granted = true;
    return accepted;
  }
  async function choose(name) {
    const matches = apps.filter(
      (entry) => name && matchesApplication(name, entry.target.app),
    );
    if (matches.length > 1 || (current && matches[0] === current))
      throw Error("无法确定目标应用，已停止。");
    if (current) {
      await verify();
      await request({ op: "pause" });
    }
    if (matches.length === 1) {
      current = matches[0];
      await checkTarget(scope, current.target.app);
      pinned();
      if (desktop.activate(current.target) === false) {
        caption("请在 4 秒内手动切回「" + name + "」的原窗口");
        await deps.delay(4000, signal);
      } else await deps.delay(150, signal);
    } else {
      caption(name ? "4 秒内切到「" + name + "」" : "请在 4 秒内切到目标窗口");
      await deps.delay(4000, signal);
      pinned();
      const target = desktop.current();
      if (blocked.test(target.app)) throw Error("此应用不适合自动操作。");
      if (name && !matchesApplication(name, target.app))
        throw Error("前台应用与任务指定的目标不符。");
      if (apps.some((entry) => entry.target.app === target.app))
        throw Error(changed);
      await checkTarget(scope, target.app);
      signal.throwIfAborted();
      current = { target, view: deps.window(client, target), granted: false };
      apps.push(current);
    }
    await arm();
  }
  async function run() {
    desktop = deps.desktop();
    rust = deps.backend({ signal, onStop: (error) => local.abort(error) });
    let next = await request({ op: "start", goal: text });
    model = await deps.resolve(scope, signal);
    if (!["deepseek-account", "deepseek-official"].includes(model.provider))
      throw Error(unavailable);
    pinned();
    client = deps.mcp({ signal, confirm: grant, beforeRun: () => verify() });
    // The isolated host cold-start overlaps the window selection countdown.
    await Promise.all([client.ready(), choose()]);
    while (!signal.aborted) {
      switch (next.kind) {
        case "observe": {
          caption("正在读取 " + current.target.app + " 的控件");
          const { title } = await verify();
          current.observedTitle = title;
          const screen = await current.view.observe(signal, title);
          if (!current.granted) throw Error("未能核验本次应用授权，已停止。");
          await verify();
          next = await request({
            op: "seen",
            app: current.target.app,
            nodes: screen.nodes,
          });
          break;
        }
        case "plan": {
          caption("已执行 " + next.count + " 步 · 正在核对");
          await verify();
          const reply = await deps.infer(scope, {
            model,
            text: next.input,
            control: true,
            signal,
          });
          await verify();
          next = await request({ op: "propose", reply });
          break;
        }
        case "confirm":
          if (!(await review(next.prompt)))
            throw Error("已取消该步骤，任务已停止。");
          next = await request({ op: "approve" });
          break;
        case "execute": {
          await verify();
          caption("正在操作 " + current.target.app + " · 移动鼠标可接管");
          const result = await current.view.act(next.action, signal);
          if (result?.dispatched !== true)
            throw Error("无法确认操作已投递，请检查窗口。");
          // An action can change the document title. The next observation
          // must still come from the same native and MCP window.
          current.observedTitle = undefined;
          await deps.delay(160, signal);
          await verify();
          next = await request({ op: "acted" });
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
    await Promise.all([client?.close(), rust?.close()]);
  }
}
