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
    "appUserModelId",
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
// Keep native identifiers on the private pipe. Only the planner's compact
// candidate list is ever passed to inference.
function nativeTarget(target, title) {
  const { app, hwnd, pid, started, path, klass, x, y, width, height } = target;
  return {
    app,
    hwnd: Number(hwnd),
    pid,
    started: String(started),
    path,
    klass,
    title,
    x,
    y,
    width,
    height,
  };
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
// A spoken or typed “电脑操作” is an explicit request to let the model plan
// the task. Keep that marker in the backend goal so the narrowed local route
// parser does not turn an open-ended task into exact control-name matching.
const explicitControl = /^(?:电脑操作|执行操作|操作电脑)[，,：:\s]*/u;
function controlGoal(text, general = false) {
  const explicit = general === true || explicitControl.test(text);
  const task = explicit ? text.replace(explicitControl, "").trim() : text;
  if (explicit && !task) throw Error("请说明要执行的电脑操作。");
  let forced = explicit || needsVisualRoute(task);
  let goal = forced ? "电脑操作：" + task : task;
  // An automatic route choice must never reject a task that fit before the
  // marker made the backend's 500-character goal limit. Fall back to the
  // original goal when only the marker would overflow it.
  if (!validGoal(goal) && !explicit) {
    forced = false;
    goal = task;
  }
  if (!validGoal(goal))
    throw Error("任务过长，无法按画面规划；请缩短到 495 个字符以内。");
  return { text: task, goal, forced };
}
export { controlGoal };
const visualGoal =
  /如果|假如|否则|若|根据|取决于|判断|是否|颜色|色的|图标|截图|屏幕|画面|图表|图形|坐标|位置|形状|视觉|看图|\b(?:if|unless|visual|screen|screenshot|icon|color|chart)\b/i;
function singleTarget(text) {
  // Keep explicit step prefixes in sync with Rust browser_step. A named
  // browser control is re-read through MCP immediately before dispatch.
  const goal = text
    .trim()
    .replace(/^(?:在\s*)?(?:当前窗口|本窗口|这个窗口)\s*[,，：:]\s*/, "")
    .replace(/^(?:请\s*)?(?:帮我\s*)?先?/, "")
    .replace(
      /^(?:完成|执行)(?:一个|以下|这个)(?:步骤|操作|任务)\s*[:：]\s*/,
      "",
    )
    .replace(/。$/, "");
  if (/^(下一页|上一页|返回|前进|刷新)$/.test(goal)) return goal;
  const click =
    /^(?:(?:在\s*)?(?:当前窗口|本窗口|这个窗口|谷歌浏览器|浏览器|(?:google\s*)?chrome|edge)\s*[中里内]?\s*)?(?:点击|单击)\s*(?:「([^「」]{1,64})」|“([^“”]{1,64})”|([\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}))$/iu.exec(
      goal,
    );
  return click?.[1] ?? click?.[2] ?? click?.[3];
}
function targetCount(nodes, name) {
  const key = name.normalize("NFKC").trim().toLowerCase();
  return nodes.filter(
    (n) =>
      n.name?.normalize("NFKC").trim().toLowerCase() === key &&
      /^(Button|SplitButton|Hyperlink|Edit|MenuItem|TabItem|ComboBox|RadioButton|CheckBox|ListItem|TreeItem|Slider|ScrollBar|Spinner|DataItem)$/i.test(
        n.role,
      ),
  ).length;
}
const chromium = /^(?:chrome|msedge)\.exe$/i;
const office = /^(?:WINWORD|EXCEL|POWERPNT)\.EXE$/i;
const tabName =
  /^(?:开始|插入|绘图|设计|布局|页面布局|引用|邮件|审阅|视图|公式|数据)$/;
// Only the desktop controller owns this capability. Never transfer a CUA
// handle, a visual grant or an action approval from one utterance to another.
const voiceSessions = new WeakMap();
export function createVoiceGrants() {
  const state = { windows: new Map() };
  const grants = Object.freeze({
    clear() {
      // Retire this map even when the task is already shutting down. Late
      // cleanup from that task cannot publish a grant into the next turn.
      state.windows = new Map();
      state.active?.abort(Error("本次语音授权已撤销。"));
    },
  });
  voiceSessions.set(grants, state);
  return grants;
}
function completeTarget(target) {
  return (
    typeof target.hwnd === "bigint" &&
    target.hwnd > 0n &&
    typeof target.started === "bigint" &&
    target.started > 0n &&
    [target.app, target.path, target.title, target.klass].every(
      (s) => typeof s === "string" && s.trim(),
    ) &&
    [target.pid, target.tid, target.dpi, target.width, target.height].every(
      (v) => Number.isSafeInteger(v) && v > 0,
    ) &&
    [target.x, target.y].every(Number.isSafeInteger)
  );
}
const navigationLabel =
  /^(?:下一页|上一页|返回|后退|前进|上一步|展开|收起|查找|搜索|首页|目录|查看|筛选|切换视图|放大|缩小|刷新|next|previous|back|forward|home|find|search|view|expand|collapse|refresh|zoomin|zoomout)$/i;
// Keep the ordered route for the navigation vocabulary it was built and
// benchmarked for. Other named cross-app targets use the visual planner by
// default instead of failing on an exact UIA name.
function fastNavigationTarget(label, officeContext) {
  const raw = label.replace(/^[「“"']|[」”"']$/gu, "").trim();
  if (navigationLabel.test(raw)) return true;
  const phrase = /^表示(.+)的(按钮|选项卡)$/u.exec(raw);
  if (!phrase) return false;
  const name = phrase[1].trim();
  return phrase[2] === "按钮"
    ? navigationLabel.test(name)
    : officeContext && tabName.test(name);
}
function needsVisualRoute(text) {
  const goal = text
    .trim()
    .replace(/^(?:请\s*)?(?:帮我\s*)?先?/, "")
    .replace(/。$/, "")
    .trim();
  const appScope =
    /(?:^|[，,；;])\s*(?:切到|切换到|切换至|回到|返回)\s*[^，,；;]{1,48}/u.test(
      goal,
    ) ||
    /(?:^|[，,；;])\s*在\s*(?!当前窗口|本窗口|这个窗口)[^，,；;]{1,48}?(?:中|里|内)?\s*(?:点击|单击)/u.test(
      goal,
    );
  if (!appScope) return false;
  const labels = [];
  for (const part of goal.split(/[，,；;]/)) {
    const clause = part.trim().replace(/^(?:然后|再|接着|最后)\s*/u, "");
    const click = /(?:点击|单击)\s*(.+)$/u.exec(clause);
    if (!click) return false;
    labels.push(click[1].trim().replace(/[。.!！]+$/u, ""));
  }
  if (labels.length < 2) return false;
  const officeContext =
    /(?:^|[^A-Za-z])(?:WINWORD|EXCEL|POWERPNT)\.EXE\b/i.test(goal);
  return labels.some((label) => !fastNavigationTarget(label, officeContext));
}
// Narrow both the *request* and the eventual action. A planner cannot
// upgrade a request for page navigation into a write or another click.
function voiceNavigation(text, app, ordered) {
  const goal = text
    .trim()
    .replace(/^(?:请\s*)?(?:帮我\s*)?先?/, "")
    .replace(/。$/, "");
  if (/^(?:向下滚动(?:一下)?|往下滚动|下滚)$/.test(goal)) return { lines: -1 };
  if (/^(?:向上滚动(?:一下)?|往上滚动|上滚)$/.test(goal)) return { lines: 1 };
  if (office.test(app) && ribbonSequence(goal, ordered))
    return { ribbon: true };
  const named =
    /^在\s*([\p{L}\p{N}.+_-]{1,32}?)\s*[中里内]?\s*((?:点击|单击).+)$/u.exec(
      goal,
    );
  const label =
    singleTarget(goal) ||
    (named && matchesApplication(named[1], app) && singleTarget(named[2]));
  if (label && navigationLabel.test(label)) return { label };
  if (label && office.test(app) && tabName.test(label))
    return { label, ribbon: true };
  if (
    ordered &&
    goal.split(/[,，;；]/).every((clause) => {
      const name = /(?:点击|单击)\s*(?:表示(.+)的按钮|([\p{L}\p{N}]+))$/u.exec(
        clause.trim(),
      );
      return name && navigationLabel.test(name[1] || name[2]);
    })
  )
    return { ordered: true };
}
function checkNavigation(nav, nodes, action) {
  const node = nodes.find((n) => n.id === action.id);
  if (!node) return false;
  if (nav.lines)
    return (
      action.kind === "scroll" &&
      action.lines === nav.lines &&
      node.scrollable === true
    );
  if (
    action.kind !== "click" ||
    (nav.label && node.name !== nav.label) ||
    nodes.some((n) => n !== node && n.name === node.name)
  )
    return false;
  if (nav.ribbon) return node.role === "TabItem" && tabName.test(node.name);
  return (
    navigationLabel.test(node.name) &&
    /^(Button|TabItem|TreeItem|ListItem|Edit|Hyperlink|MenuItem)$/.test(
      node.role,
    )
  );
}
// Narrow the read only when the *entire* request names Office tabs. A
// current-window sequence never authorizes a background window switch.
function ribbonSequence(text, ordered) {
  const goal = text
    .trim()
    .replace(/^(?:请\s*)?(?:帮我\s*)?先?/, "")
    .replace(/。$/, "");
  const current =
    /^在?(?:当前窗口|本窗口|这个窗口)[中里内]?\s*[,，]?\s*(?:依次|按顺序)?\s*(.+)$/.exec(
      goal,
    )?.[1];
  if (!ordered && !current) return false;
  const group = current && /^(?:点击|单击)\s*(.+)选项卡$/.exec(current)?.[1];
  if (group?.includes("、")) {
    const tabs = group.split("、");
    return (
      tabs.length <= 8 &&
      tabs.every((item) =>
        tabName.test(item.trim().replace(/^(?:「(.+)」|“(.+)”)$/, "$1$2")),
      )
    );
  }
  const clauses = (current || goal).split(/[,，;；]/);
  return (
    clauses.length >= 2 &&
    clauses.length <= 8 &&
    clauses.every((clause) => {
      const part = clause.trim().replace(/^(?:然后|再)\s*/, "");
      if (!ordered && !/^(?:点击|单击)/.test(part)) return false;
      const name = /(?:点击|单击)\s*表示(.+)的选项卡$/.exec(part)?.[1];
      return name && tabName.test(name);
    })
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

// Issued only from native control or unified voice. Nothing here consumes a chat
// session, a chat API or a remote "approve" command.
export async function runControl(
  scope,
  {
    text,
    signal: outer,
    confirm,
    caption,
    onTiming,
    prepared,
    appGrants,
    voiceGrants,
    beforeAction,
    isHeld,
    general = false,
  },
  deps = production,
) {
  outer.throwIfAborted();
  if (!validGoal(text)) throw Error("请提供不超过 500 个字符的单行任务。");
  const planText = controlGoal(text, general);
  text = planText.text;
  const local = new AbortController();
  const voice = voiceSessions.get(voiceGrants);
  if (voiceGrants !== undefined && (!voice || voice.active))
    throw Error("语音授权无效或上一个操作尚未结束。");
  if (voice) voice.active = local;
  const windows = voice?.windows;
  const signal = AbortSignal.any([outer, local.signal]);
  const timer = setTimeout(
    () => local.abort(Error("任务已达两分钟，已停止。")),
    120000,
  );
  const stopped = Promise.withResolvers();
  let nativeInFlight = false;
  const onAbort = () =>
    stopped.reject(
      nativeInFlight && outer.aborted
        ? Error("任务已停止。上一步可能已经执行，请检查窗口，不会重试。")
        : signal.reason,
    );
  signal.addEventListener("abort", onAbort, { once: true });
  let rust,
    client,
    model,
    desktop,
    current,
    ordered = false,
    foregroundGuard,
    invokePoint,
    nativeDispatch,
    reviewing = false;
  const apps = [];
  const needsImage = planText.forced || visualGoal.test(text);
  let single = !needsImage && singleTarget(text);
  const namedClick = !!single;
  let stepStart = 0,
    approvalMs = 0,
    modelMs = 0,
    ribbonNodes,
    frame,
    bounds,
    pendingOverlay;
  function startStep() {
    stepStart = performance.now();
    approvalMs = modelMs = 0;
    frame = bounds = undefined;
    ribbonNodes = undefined;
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
  async function verifyWindow(checkGuard) {
    pinned();
    await checkTarget(scope, current.target.app);
    pinned();
    if (current.identity && !appGrants.allows(current.identity))
      throw Error("应用授权已撤销或程序已更改。");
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
      (current.reuse && target.title !== current.reuse.title) ||
      (current.observedTitle !== undefined &&
        target.title !== current.observedTitle)
    )
      throw Error(changed);
    if (checkGuard) await request({ op: "check" });
    return target;
  }
  // Speech can start during either native round trip. A resumed operation
  // must redo the entire check and arm sequence, never reuse the old permit.
  async function verify({ armTarget = false } = {}) {
    for (;;) {
      signal.throwIfAborted();
      if (beforeAction) await beforeAction(signal);
      const target = await verifyWindow(true);
      if (!isHeld?.()) {
        if (!armTarget) return target;
        await request({ op: "arm", hwnd: Number(current.target.hwnd) });
        if (!isHeld?.()) return target;
      }
      if (!beforeAction) throw Error("语音操作仍在暂停，已停止。");
    }
  }
  async function arm() {
    // Rearm immediately after a physical approval before any speech wait.
    const target = await verifyWindow(false);
    await request({
      op: "arm",
      hwnd: Number((foregroundGuard ?? target).hwnd),
    });
  }
  async function review(prompt, options = {}, point) {
    // The only background question is the initial controls-only permission
    // for an explicitly named Office ribbon. Never approve an action here.
    if (
      foregroundGuard &&
      !(
        current.ribbonGrant &&
        !current.granted &&
        options.appGrant &&
        !options.offerVisual &&
        !point
      )
    )
      throw Error("后台仅允许指定的普通导航按钮或 Office 选项卡，已停止。");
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
    const identity = appGrants?.identify(current.target.path);
    if (identity && appGrants.allows(identity)) {
      current.identity = identity;
      await verify({ armTarget: !!(current.ribbonGrant && foregroundGuard) });
      current.granted = true;
      current.remembered = true;
      return true;
    }
    const session = !appGrants && voice && completeTarget(current.target);
    const saved = session && windows.get(label);
    const nav = saved && !needsImage && voiceNavigation(text, label, ordered);
    if (
      nav &&
      saved.appName === appName &&
      saved.provider === model.provider &&
      saved.model === model.model &&
      sameWindow(saved.target, current.target) &&
      saved.target.title === current.observedTitle
    ) {
      current.reuse = { nav, title: saved.target.title };
      await verify({ armTarget: !!(current.ribbonGrant && foregroundGuard) });
      current.granted = true;
      return true;
    }
    const who = appName === label ? label : appName + " / " + label;
    const offerVisual = model.vision === true && !foregroundGuard;
    const suffix = identity
      ? "记住此应用所有窗口的启动、读取控件、导航和搜索权限，设置中可撤销。任务和控件名可发给 DeepSeek 并计费。敏感操作另行确认。" +
        (offerVisual ? "画面仅本次，可上传和缓存。" : "")
      : session
        ? "允许本条任务。仅控件可在本次语音会话复用此窗口的普通导航，可用原生 UIA、后台导航或置前并核对通知头。任务和控件名可发给 DeepSeek，可能计费。" +
          (offerVisual ? "画面仅限本条，截图可能上传和缓存。" : "")
        : (foregroundGuard
            ? "仅本任务可将窗口置前并选择指定 Office 选项卡，切换时核对设备通知头，不截图。"
            : ordered
              ? "限本任务，可在已授权窗口后台导航。Office 切换可置前并核对设备通知头。"
              : "仅本任务允许按需启动、连续操作。") +
          "仅控件模式可用原生 UIA。任务和控件名可交给 DeepSeek，可能计费。" +
          (offerVisual ? "选画面会按需发送窗口截图，可能缓存。" : "");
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
      {
        appGrant: true,
        offerVisual,
        ...(identity
          ? { rememberApp: true }
          : session
            ? { voiceGrant: true }
            : {}),
      },
    );
    if (!accepted) return false;
    if (identity) {
      appGrants.remember(identity);
      current.identity = identity;
    }
    current.granted = true;
    current.visualGrant = accepted === "visual";
    if (session) {
      windows.delete(label);
      if (!current.visualGrant)
        current.consent = {
          appName,
          provider: model.provider,
          model: model.model,
          target: { ...current.target },
        };
    }
    if (current.ribbonGrant && foregroundGuard)
      await verify({ armTarget: true });
    return true;
  }
  async function choose(name) {
    if (beforeAction) {
      await beforeAction(signal);
      pinned();
    }
    const matches = apps.filter(
      (entry) => name && matchesApplication(name, entry.target.app),
    );
    if (matches.length > 1 || (current && matches[0] === current))
      throw Error("无法确定目标应用，已停止。");
    if (current) {
      const live = await verify();
      current.target = live;
      const returning = matches[0];
      if (
        ordered &&
        !returning &&
        current.granted &&
        !current.visualGrant &&
        office.test(current.target.app) &&
        office.test(name) &&
        !needsImage &&
        ribbonSequence(text, true) &&
        typeof desktop.inspect === "function"
      ) {
        const candidate = desktop.locate(text, name);
        const target = candidate.target;
        if (
          target &&
          !candidate.foreground &&
          matchesApplication(name, target.app) &&
          office.test(target.app) &&
          !apps.some((a) => a.target.app === target.app)
        ) {
          await checkTarget(scope, target.app);
          pinned();
          // Keep guarding the original foreground window throughout consent
          // and selection. CUA elicits the second app's own task-local grant.
          foregroundGuard = foregroundGuard ?? live;
          current = {
            target,
            view: deps.window(client, target),
            granted: false,
            visualGrant: false,
            visual: false,
            ribbonGrant: true,
            observedTitle: target.title,
          };
          apps.push(current);
          await verify();
          return;
        }
      }
      // A fully named route can revisit a controls-only window without
      // moving focus. Keep the original foreground guard armed throughout.
      if (
        ordered &&
        returning?.granted &&
        !returning.visualGrant &&
        !current.visualGrant &&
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
        visualGrant: false,
        visual: false,
      };
      apps.push(current);
    }
    current.observedTitle = target.title;
    await arm();
  }
  function verifyTab(screen, title) {
    const last = current.lastTab;
    if (!last) return;
    if (
      last.title !== title ||
      screen.conflictingSelection ||
      (last.native && screen.selectedTab !== last.name) ||
      screen.unselectedTabs?.includes(last.name) ||
      (screen.selectedTab !== undefined && screen.selectedTab !== last.name)
    )
      throw Error("窗口中选中的 Office 选项卡与上次操作不符，已停止。");
    current.lastTab = undefined;
  }
  function useNative() {
    return (
      current.granted && !current.visualGrant && !current.visual && !needsImage
    );
  }
  async function nativeRead(tabs) {
    if (!useNative() || !current.nativeTarget || current.nativeTabs !== tabs)
      throw Error(changed);
    await verify();
    const state = await request({
      op: "nativeRead",
      target: current.nativeTarget,
      tabs,
    });
    if (state.kind !== "ribbon") throw Error(changed);
    return state;
  }
  async function dispatchNative(data) {
    if (!useNative() || !current.nativeTarget || !invokePoint)
      throw Error(changed);
    // Arm only after the MCP binding round trip so its latency cannot
    // consume the one-use handoff window.
    await verify({ armTarget: true });
    nativeInFlight = true;
    let receipt;
    try {
      receipt = await request({ ...data, target: current.nativeTarget });
    } finally {
      nativeInFlight = false;
    }
    if (receipt.kind !== "selected" || receipt.dispatched !== true)
      throw Error("原生控件操作结果不明，请核对窗口。");
    return { dispatched: true };
  }
  async function verifyRemainingTabs() {
    // The final application is checked by observe(). Revisit any other
    // pending controls-only ribbon once, without activation or another action.
    if (
      !ordered ||
      current.visualGrant ||
      typeof desktop.inspect !== "function"
    )
      return;
    for (const entry of apps) {
      if (
        !entry.lastTab ||
        entry === current ||
        !entry.granted ||
        entry.visualGrant
      )
        continue;
      await choose(entry.target.app);
      const { title } = await verify();
      const result = await current.view.observe(signal, title, {
        visual: false,
        allowEmpty: false,
        ribbon: true,
        nativeRead,
        useNative,
      });
      if (result.frame) throw Error("未请求画面，已停止。");
      await verify();
      verifyTab(result, title);
    }
  }
  async function observe() {
    const { title } = await verify();
    current.observedTitle = title;
    frame = bounds = ribbonNodes = undefined;
    const ribbon =
      !needsImage &&
      office.test(current.target.app) &&
      ribbonSequence(text, ordered);
    const controlsFirst = !needsImage && (ordered || ribbon || namedClick);
    const read = async (visual) => {
      caption(
        visual
          ? "正在核对窗口画面与控件"
          : "正在读取 " + current.target.app + " 的控件",
      );
      const screen = await current.view.observe(signal, title, {
        visual,
        ...(single ? { preferredName: single } : {}),
        allowEmpty:
          !visual &&
          (current.visualGrant || (!current.granted && model.vision === true)),
        useNative,
        ...(!visual && ribbon
          ? { ribbon: true, ...(!current.visualGrant ? { nativeRead } : {}) }
          : {}),
      });
      if (!current.granted) throw Error("未能核验本次应用授权，已停止。");
      if (current.ribbonGrant && foregroundGuard) {
        // getApp may focus the owner. Finish that one-way transfer before
        // planning; a third window, changed binding or user input still stops.
        const live = desktop.current();
        if (sameWindow(live, current.target)) foregroundGuard = undefined;
        else if (
          !sameWindow(live, foregroundGuard) ||
          live.title !== foregroundGuard.title
        )
          throw Error(changed);
        await request({ op: "arm", hwnd: Number(live.hwnd) });
        current.ribbonGrant = false;
      }
      if (!visual && screen.frame) throw Error("未请求画面，已停止。");
      await verify();
      return screen;
    };
    // A visual grant remains foreground-only even when this step needs no
    // pixels. The first read negotiates consent without capturing anything.
    current.visual = current.visualGrant && !controlsFirst;
    let screen = await read(current.visual);
    // A receipt only says that a click was dispatched. A later observation
    // of the same window can contradict it. Never replay such a click.
    if (ribbon) verifyTab(screen, title);
    const matches = single ? targetCount(screen.nodes, single) : undefined;
    // A literal browser click must not turn into an unrelated choice or
    // an unsolicited request for a screenshot on an already granted app.
    if (single && chromium.test(current.target.app) && /点击|单击/.test(text)) {
      if (matches > 1)
        throw Object.assign(Error("存在多个同名控件，请说出更具体的目标。"), {
          code: "DSH_SKY_TARGET_AMBIGUOUS",
        });
      if (!matches && !current.visualGrant)
        throw Object.assign(Error("没有找到指定的控件，请换个名称。"), {
          code: "DSH_SKY_TARGET_MISSING",
        });
    }
    if (
      current.remembered &&
      !current.visualGrant &&
      !foregroundGuard &&
      model.vision === true &&
      (needsImage || !screen.nodes.length || (single && matches !== 1))
    ) {
      if (
        !(await review(
          "仅本次将「" +
            compact(current.target.app, 32) +
            "」的窗口画面发给 DeepSeek 辅助定位？可能缓存和计费。",
        ))
      )
        throw Error("已取消本次画面访问。");
      current.visualGrant = true;
    }
    if (
      !current.visual &&
      current.visualGrant &&
      (!controlsFirst || !screen.nodes.length || (single && matches !== 1))
    ) {
      current.visual = true;
      screen = await read(true);
    }
    if (current.visual) {
      if (!screen.frame) throw Error("未收到本次授权的窗口画面。");
      checkBounds(screen.bounds);
      frame = screen.frame;
      bounds = screen.bounds;
    }
    if (!current.visual && !screen.nodes.length)
      throw Error("没有可用控件，请换用支持画面的模型并选择「控件＋画面」。");
    current.nativeTarget =
      useNative() && (!ribbon || screen.nativeTabs)
        ? nativeTarget(current.target, title)
        : undefined;
    current.nativeTabs = screen.nativeTabs;
    if (current.reuse) current.reuse.nodes = screen.nodes;
    if (current.nativeTabs && (!current.nativeTarget || !ribbon))
      throw Error(changed);
    const next = await request({
      op: "seen",
      app: current.target.app,
      nodes: screen.nodes,
      fast: true,
      visual: current.visual,
      nativeTarget: current.nativeTarget,
      nativeTabs: current.nativeTabs,
    });
    if (ribbon && !current.visual && next.kind === "plan") {
      // Rust scopes a parsed step to one selection, even in a current-window
      // sequence that has no initial switch and no background authority.
      const input = JSON.parse(next.input);
      if (input.remaining === 1 && input.steps.length === 0)
        ribbonNodes = screen.nodes;
    }
    return next;
  }
  async function run() {
    desktop = deps.desktop();
    rust = deps.backend({ signal, onStop: (error) => local.abort(error) });
    const gates = {
      signal,
      confirm: grant,
      async beforeRun() {
        await verify({ armTarget: !!invokePoint && !nativeDispatch });
      },
    };
    client = prepared ? prepared.claim(gates) : deps.mcp(gates);
    // A cached model can resolve before Rust replies. Its pipe accepts one
    // request at a time, so even the first arm must wait for start.
    const started = request({ op: "start", goal: planText.goal });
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
            navigation: !current.visual && (ordered || !!ribbonNodes),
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
          if (current.reuse)
            throw Error("本次语音授权仅限普通导航，请重新说明任务。");
          if (!(await review(next.prompt, {}, next.point)))
            throw Error("已取消该步骤，任务已停止。");
          next = await request({ op: "approve" });
          break;
        case "execute": {
          await verify();
          if (current.reuse) {
            const { nav, nodes, dispatched } = current.reuse;
            if (
              (dispatched && !nav.ordered && !(nav.ribbon && !nav.label)) ||
              !checkNavigation(nav, nodes, next.action)
            )
              throw Error("此操作超出语音导航授权，已停止。");
            current.reuse.dispatched = true;
          }
          caption("正在操作 " + current.target.app + " · 移动鼠标可接管");
          const tab = ribbonNodes?.find(
            (n) => n.id === next.action.id && n.role === "TabItem",
          );
          const id = next.action.id;
          const nativePoint =
            next.nativeAction &&
            useNative() &&
            current.view.nativeCenter?.(next.action);
          let result;
          try {
            if (foregroundGuard) {
              if (!ordered || current.visual || next.action.kind !== "click")
                throw Error(changed);
              invokePoint = current.view.buttonCenter(next.action);
              if (!invokePoint) throw Error("无法核对后台导航控件，已停止。");
              await verify();
            } else if (nativePoint) {
              invokePoint = nativePoint;
            } else if (
              (ordered || tab) &&
              !current.visual &&
              next.action.kind === "click"
            ) {
              // A foreground invocation can briefly focus the button or tab.
              invokePoint = current.view.buttonCenter?.(next.action);
            }
            nativeDispatch = !!((tab && current.nativeTabs) || nativePoint);
            result = await current.view.act(next.action, signal, {
              invokeOnly: !!foregroundGuard,
              ...(tab && current.nativeTabs
                ? {
                    nativeSelect(tabs, chosen) {
                      if (tabs !== current.nativeTabs || chosen !== id)
                        throw Error(changed);
                      return dispatchNative({ op: "nativeSelect", tabs, id });
                    },
                  }
                : {}),
              ...(nativePoint
                ? {
                    nativeAction(control) {
                      if (control.id !== id) throw Error(changed);
                      const search = next.action.kind === "type";
                      if (
                        search &&
                        (foregroundGuard ||
                          !chromium.test(current.target.app) ||
                          control.role !== "Edit" ||
                          typeof next.action.text !== "string" ||
                          !next.action.text)
                      )
                        throw Error(changed);
                      return dispatchNative({
                        op: "nativeAction",
                        control,
                        id,
                        ...(search ? { text: next.action.text } : {}),
                      });
                    },
                  }
                : {}),
            });
          } finally {
            invokePoint = undefined;
            nativeDispatch = false;
          }
          if (result?.dispatched !== true)
            throw Error("无法确认操作已投递，请检查窗口。");
          if (tab)
            current.lastTab = {
              title: current.observedTitle,
              name: tab.name,
              native: !!current.nativeTabs,
            };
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
          // Browser navigation replaces the source page, including the
          // requested link. Don't try to locate it again on the destination.
          single = undefined;
          const settle = chromium.test(current.target.app)
            ? 300
            : next.action.kind === "type"
              ? 65
              : 100;
          next = await request({ op: "acted" });
          // Changing applications already includes a foreground-settle wait.
          // Stay guarded through both the outgoing and incoming window checks.
          if (next.kind !== "switch") await deps.delay(settle, signal);
          await verify();
          break;
        }
        case "switch":
          if (current?.reuse && !ordered)
            throw Error("本条导航不允许切换应用。");
          await choose(next.app);
          next = await request({ op: "switched" });
          break;
        case "done":
          await verifyRemainingTabs();
          return next.message;
        default:
          throw Error("原生后台状态无效，任务已停止。");
      }
    }
    signal.throwIfAborted();
  }
  let completed = false;
  try {
    const result = await Promise.race([stopped.promise, run()]);
    signal.throwIfAborted();
    completed = true;
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    local.abort();
    pendingOverlay?.dispose();
    pendingOverlay = undefined;
    try {
      await Promise.all([client?.close(), rust?.close()]);
      if (windows && completed && !outer.aborted) {
        for (const entry of apps) {
          if (entry.consent) windows.set(entry.target.app, entry.consent);
        }
      } else windows?.clear();
    } catch (error) {
      windows?.clear();
      throw error;
    } finally {
      if (voice) voice.active = undefined;
    }
  }
}
