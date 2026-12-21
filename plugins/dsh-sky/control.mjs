import { setTimeout as sleep } from "node:timers/promises";
import { createHash } from "node:crypto";
import { createBackend } from "./backend.mjs";
import { blockedAction, controlPolicy, stepPrompt } from "./control-mode.mjs";
import { createProgress } from "./progress.mjs";
import { gestureCommand, performGesture } from "./gestures.mjs";
import { createGestureDriver } from "./pointer.mjs";
import {
  monitoredDecision,
  observationKey,
  planningNodes,
  stateRequest,
  reportedState,
  replaceable,
} from "./observation.mjs";
import { createOverlay } from "./overlay.mjs";
import { createCuaMcp } from "./cua-mcp.mjs";
import { createCuaWindow } from "./cua-window.mjs";
import { controlDesktop } from "./capture.mjs";
import {
  browserSearchPhase,
  browserSearchPlan,
  checkTarget,
  firstTaskWindow,
  formTransfer,
  isDirectTransfer,
  isPageScroll,
  isResultClick,
  matchesApplication,
  taskWindows,
  windowSelector,
} from "./actions.mjs";
import { infer, resolveModel } from "./inference.mjs";
import { autonomousGoal } from "./dialogue.mjs";

const changed = "前台应用或窗口已改变，任务已停止。";
const unavailable = "默认模型已改变或不受支持，请选择 DeepSeek 模型。";
const uncertain = "尚未核实任务是否完成，请核对结果。";
const fieldMismatch = "无法核对同名字段，请检查来源和目标窗口。";

// Only static labels may supply values. Neither the field list nor the
// destination can come from the screen. The Rust note check still applies.
function formValues(fields, nodes) {
  if (nodes.length !== fields.length) throw Error(fieldMismatch);
  const values = fields.map((name) => {
    const rows = nodes.filter(
      (n) => n.role === "Text" && n.name.split(/[:：]/u, 1)[0] === name,
    );
    if (rows.length !== 1) throw Error(fieldMismatch);
    const text = rows[0].name.slice(name.length).match(/^[:：] *(.+)$/u)?.[1];
    if (
      !text ||
      name.length + text.length > 49 ||
      !/^[a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff _-]*$/u.test(text) ||
      text.replace(/\D/g, "").length >= 6 ||
      /^(?:sk[-_]|gh[pousr]_|github_pat_|akia|pin\b|otp\b)|身份证|银行卡|手机号|动态码/iu.test(
        text,
      )
    )
      throw Error(fieldMismatch);
    return text;
  });
  if (values.join("、").length > 96) throw Error(fieldMismatch);
  return values;
}

// The browser exposes writable search fields only in a controls-only read.
// When modes differ, compare roles, names and focus, not transient indices,
// typeability flags, bounding boxes or a newly available image.
function observationDigest(elements, frame) {
  const common = elements.map(([, role, name, ...attributes]) => [
    role,
    name,
    attributes.includes("focused"),
    ...attributes.filter(
      (a) => typeof a === "string" && /^(checked|selected|expanded)=/.test(a),
    ),
  ]);
  const digest = (data) => createHash("sha256").update(data).digest("hex");
  return {
    visual: !!frame,
    common: digest(JSON.stringify(common)),
    full: digest(JSON.stringify(elements) + (frame?.data ?? "")),
  };
}

// Only a bounded observation can leave the verifier. Its output is never
// forwarded to the planner, a shell, the clipboard or an input driver.
function readVerdict(reply) {
  let verdict;
  try {
    verdict = JSON.parse(reply);
  } catch {
    throw Error("核验回复格式无效，无法确认结果。");
  }
  if (verdict?.status === "uncertain" && Object.keys(verdict).length === 1)
    return;
  if (
    verdict?.status !== "verified" ||
    Object.keys(verdict).length !== 2 ||
    typeof verdict.evidence !== "string" ||
    !verdict.evidence.trim() ||
    verdict.evidence.length > 160 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(verdict.evidence) ||
    !verdict.evidence.isWellFormed()
  )
    throw Error("核验回复格式无效，无法确认结果。");
  return verdict.evidence.trim();
}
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
// Only the user's goal is available to Rust for authorizing clicks and writes.
const explicitControl = /^(?:电脑操作|执行操作|操作电脑)[，,：:\s]*/u;
export function controlGoal(text, general = false) {
  if (!validGoal(text)) throw Error("请提供不超过 500 个字符的单行任务。");
  text = text.trim();
  const autonomous = autonomousGoal(text);
  if (autonomous === null) throw Error("请明确说明本次自主操控的任务。");
  const watched = /^持续观察(?:[，,：:\s]+(.*))?$/u.exec(
    autonomous ?? text.replace(explicitControl, ""),
  );
  if (watched) {
    const goal = watched[1]?.trim();
    if (!goal || /^持续观察/.test(goal))
      throw Error("请说明需要持续观察的单窗口操作。");
    return {
      goal,
      forced: true,
      watch: true,
      ...(autonomous !== undefined && { autonomous: true }),
    };
  }
  if (autonomous !== undefined)
    return { goal: autonomous, forced: true, autonomous: true };
  const explicit = general === true || explicitControl.test(text);
  const goal = text.replace(explicitControl, "").trim();
  if (!goal) throw Error("请说明要执行的电脑操作。");
  return { goal, forced: explicit || needsVisualRoute(goal) };
}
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
// A page title or progress indicator may be all Chromium has published
// after navigation. Ordinary links and article text are not loading signals.
function loadingPage(nodes) {
  return nodes.some(
    ({ role, name }) =>
      (role === "Document" || role === "ProgressBar" || role === "StatusBar") &&
      /^(?:正在加载|加载中|正在载入|载入中|loading(?: page)?|please wait)[\s.…。]*$/iu.test(
        name.trim(),
      ),
  );
}
// Search pages often insert higher-ranked links after the first paint.
// Compare two bounded, visible link lists before spending a planning turn.
// refresh is a guarded read and has no access to action dispatch.
export async function settleBrowserPage(screen, { visual, results }, refresh) {
  let previous;
  for (const ms of [180, 420, 750, 1100, 0]) {
    const { nodes } = screen;
    const waiting = loadingPage(nodes) || (!visual && !nodes.length);
    if (!results && !waiting) return screen;
    if (
      results &&
      !waiting &&
      !nodes.some(
        (n) =>
          /^(?:Text|StatusBar|ProgressBar)$/.test(n.role) &&
          /^(?:searching|preparing search|正在搜索|搜索中)[….\s。]*$/iu.test(
            n.name.trim(),
          ),
      )
    ) {
      const links = nodes
        .filter((n) => n.role === "Hyperlink" && n.box)
        .map((n) => [n.id, n.name, n.box]);
      const key = links.length ? JSON.stringify(links) : undefined;
      if (key && previous === key) return screen;
      previous = key;
    } else previous = undefined;
    if (!ms) break;
    screen = await refresh(ms);
  }
  throw Object.assign(Error("网页仍在加载，未重复操作。"), {
    code: "DSH_SKY_PAGE_LOADING",
  });
}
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
  if (navigationLabel.test(raw) || (officeContext && tabName.test(raw)))
    return true;
  const phrase = /^表示(.+)的(按钮|选项卡)$/u.exec(raw);
  if (!phrase) return false;
  const name = phrase[1].trim();
  return phrase[2] === "按钮"
    ? navigationLabel.test(name)
    : officeContext && tabName.test(name);
}
function needsVisualRoute(text) {
  if (isPageScroll(text)) return false;
  if (isResultClick(text)) return true;
  const goal = text
    .trim()
    .replace(/^(?:请\s*)?(?:帮我\s*)?先?/, "")
    .replace(/。$/, "")
    .trim();
  // A description, a transfer or a condition needs the full current view,
  // even if no individual step was dictated.
  const instruction = goal.replace(/「[^」]*」|“[^”]*”/gu, "…");
  if (
    visualGoal.test(instruction) ||
    /^(?:把|将|帮忙|找到|找出|找一下|定位|帮我找|去|用|对比|整理|选择合适)/u.test(
      goal,
    ) ||
    /[左右][上下侧]|旁边|最[左右上下]边|那个|这个按钮|色按钮/u.test(instruction)
  )
    return true;
  const first = firstTaskWindow(text);
  const appScope =
    first ||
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
    if (!click) return !!first;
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
      tabs.length <= 16 &&
      tabs.every((item) =>
        tabName.test(item.trim().replace(/^(?:「(.+)」|“(.+)”)$/, "$1$2")),
      )
    );
  }
  const clauses = (current || goal).split(/[,，;；]/);
  return (
    clauses.length >= 2 &&
    clauses.length <= 16 &&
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
  gesture: () => createGestureDriver(),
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
  const planText = controlGoal(text, general);
  const policy = controlPolicy(appGrants);
  text = planText.goal;
  const gesture = gestureCommand(text);
  if (gesture && !/^(?:在)?当前窗口/u.test(text)) text = "在当前窗口，" + text;
  const batch = formTransfer(text);
  const watch = planText.watch === true;
  if (
    watch &&
    (gesture || batch || taskWindows(text).length > 1 || isResultClick(text))
  )
    throw Error("持续观察只限一个窗口的普通任务，请分开执行。");
  if (!batch && /分别填[进到入].*同名字段/u.test(text))
    throw Error(fieldMismatch);
  const local = new AbortController();
  const voice = voiceSessions.get(voiceGrants);
  if (voiceGrants !== undefined && (!voice || voice.active))
    throw Error("语音授权无效或上一个操作尚未结束。");
  if (voice) voice.active = local;
  const windows = voice?.windows;
  const signal = AbortSignal.any([outer, local.signal]);
  let timer;
  // Only an acknowledged desktop action extends the idle deadline.
  // Observing, asking the model, waiting and switching windows cannot.
  function progress() {
    clearTimeout(timer);
    timer = setTimeout(
      () =>
        local.abort(Error("五分钟没有新操作，任务已停止。请核对当前进度。")),
      300000,
    );
  }
  progress();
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
    gestureTarget,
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
  const memory = createProgress(text);
  // This grant is created by one native review and dies with this task.
  // Neither stored app permissions nor planner output can create or widen it.
  let taskAccess,
    formLimits,
    formForeground,
    fieldIds,
    form,
    values,
    fieldIndex = 0,
    focusRequested = false;
  let searchApps;
  let sampleKey,
    refreshes = 0;
  const desired = stateRequest(text);
  let boundState,
    stateDispatched = false;
  const needsImage = planText.forced;
  const positionalResult = isResultClick(text);
  let single = !needsVisualRoute(text) && singleTarget(text);
  const namedClick = !!single;
  let stepStart = 0,
    approvalMs = 0,
    modelMs = 0,
    observedNodes,
    ribbonNodes,
    frame,
    bounds,
    pendingOverlay;
  function startStep() {
    stepStart = performance.now();
    approvalMs = modelMs = 0;
    frame = bounds = undefined;
    ribbonNodes = undefined;
    observedNodes = undefined;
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
    return markPixel(t, {
      x: bounds.x + Math.floor((x * bounds.width) / 1000),
      y: bounds.y + Math.floor((y * bounds.height) / 1000),
    });
  }
  function markPixel(t, { x: px, y: py }) {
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
    policy?.check();
    const selected = scope.get("agentDefaultModel")?.currentSelection();
    if (
      model.provider !== selected?.provider ||
      model.model !== selected?.model
    )
      throw Error(unavailable);
  }
  async function resolveTaskWindow(name) {
    const found = desktop.locate(text, name);
    const target = found?.target;
    if (
      found?.kind !== "found" ||
      !target ||
      (name && !matchesApplication(name, target.app))
    )
      throw Error("自主操控需要唯一且已打开的窗口，请确认应用名称。");
    if (blocked.test(target.app)) throw Error("此应用不适合自动操作。");
    await checkTarget(scope, target.app);
    pinned();
    const identity = appGrants?.identify(target.path);
    return {
      name,
      target,
      identity,
      remembered:
        identity &&
        (policy ? policy.allowed(identity) : appGrants.allows(identity)),
    };
  }
  async function recheckTaskWindow(prior, expected = prior.target) {
    const live = await resolveTaskWindow(prior.name);
    if (
      !sameWindow(expected, live.target) ||
      expected.title !== live.target.title ||
      prior.identity?.id !== live.identity?.id ||
      (prior.remembered && !live.remembered)
    )
      throw Error(changed);
  }
  async function resolveWindows(names) {
    const limits = [];
    for (const name of names.length ? names : [undefined]) {
      const entry = await resolveTaskWindow(name);
      if (
        limits.some(
          (item) =>
            item.target.hwnd === entry.target.hwnd ||
            item.target.app.toLowerCase() === entry.target.app.toLowerCase(),
        )
      )
        throw Error("目标应用有歧义，请分别指定窗口。");
      limits.push(entry);
    }
    return limits;
  }
  async function authorizeTask() {
    if (beforeAction) await beforeAction(signal);
    pinned();
    const foreground = desktop.foregroundHandle();
    const names = taskWindows(text);
    if (
      !names.length &&
      !["current", "title"].includes(windowSelector(text).kind)
    )
      throw Error("请在自主操控指令中明确要操作的应用或当前窗口。");
    const limits = await resolveWindows(names);
    // In the selectable modes each executable must obtain its own matching
    // native grant. The spoken prefix can constrain windows, never elevate.
    if (policy) {
      if (desktop.foregroundHandle() !== foreground) throw Error(changed);
      return { limits, foreground };
    }
    const apps = limits.map(({ target }) => target.app).join("、");
    const offerVisual = !batch && !gesture && model.vision === true;
    const prompt =
      "授权「自主操控」仅本次「" +
      text +
      "」。限 " +
      apps +
      (gesture
        ? " 仅核对当前窗口控件，本次操作另行确认。"
        : batch
          ? " 读取控件并按同名字段填写。每项写入单独确认。"
          : " 导航、点击和跨窗填写。高风险另确认。任务、控件" +
            (offerVisual
              ? watch
                ? "及本次连续观察的画面"
                : "及所选画面"
              : "") +
            "发给 DeepSeek，可重复核验，可能缓存、计费。");
    if (prompt.length > 165)
      throw Error("无法完整显示自主操控范围，请缩短任务或分开执行。");
    if (desktop.foregroundHandle() !== foreground) throw Error(changed);
    const decision = await confirm(prompt, {
      appGrant: true,
      offerVisual,
      taskGrant: true,
    });
    signal.throwIfAborted();
    if (decision !== true && !(offerVisual && decision === "visual"))
      throw Error("已取消本次自主操控。");
    await deps.delay(90, signal);
    if (beforeAction) await beforeAction(signal);
    pinned();
    // Re-resolve every destination after the review, before activating any.
    for (const prior of limits) await recheckTaskWindow(prior);
    if (desktop.foregroundHandle() !== foreground) throw Error(changed);
    return { limits, foreground, visual: decision === "visual" };
  }
  async function verifyWindow(checkGuard) {
    pinned();
    await checkTarget(scope, current.target.app);
    pinned();
    if (current.identity && policy) policy.verify(current.identity);
    else if (current.identity && !appGrants.allows(current.identity))
      throw Error("应用授权已撤销或程序已更改。");
    if (
      current.taskIdentity &&
      appGrants.identify(current.target.path)?.id !== current.taskIdentity.id
    )
      throw Error(changed);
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
  // A pressed mouse button cannot stay down while a voice task is paused.
  async function checkGesture() {
    signal.throwIfAborted();
    if (isHeld?.()) throw Error("操作已被打断，请检查当前窗口。");
    await verifyWindow(true);
    signal.throwIfAborted();
    if (isHeld?.()) throw Error("操作已被打断，请检查当前窗口。");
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
  async function review(prompt, options = {}, point, pixel) {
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
      if (pixel) options.avoidY = markPixel(current.target, pixel);
      const start = performance.now();
      const decision = await confirm(
        prompt,
        policy || taskAccess || gesture
          ? { ...options, taskGrant: true }
          : options,
      );
      approvalMs += performance.now() - start;
      signal.throwIfAborted();
      if (decision !== true && !(options.offerVisual && decision === "visual"))
        return false;
      if ((point || pixel) && !pendingOverlay?.isVisible())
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
    if (policy) {
      if (taskAccess && !matchesApplication(appName, label)) return false;
      const identity = appGrants.identify(current.target.path);
      const canUseFrames =
        !batch && !gesture && model.vision === true && !foregroundGuard;
      const offerVisual = canUseFrames && policy.mode !== "full";
      let visual =
        canUseFrames &&
        (current.switchAccess?.visual === true ||
          (policy.mode === "full" &&
            (watch || needsVisualRoute(text) || !!current.webPlan)));
      const remembered = policy.allowed(identity);
      if (!remembered) {
        const who = appName === label ? label : appName + " / " + label;
        const prompt = policy.prompt(
          who,
          watch ? "持续观察当前任务窗口" : "操作当前任务窗口",
          offerVisual,
        );
        const decision = await review(prompt, {
          appGrant: true,
          rememberApp: !policy.manual,
          offerVisual,
        });
        if (!decision) return false;
        policy.remember(identity);
        if (decision === "visual") visual = true;
      }
      current.identity = identity;
      await verify({ armTarget: !!(current.ribbonGrant && foregroundGuard) });
      current.granted = true;
      current.remembered =
        (remembered && !current.switchAccess?.asked) || policy.mode === "full";
      current.visualGrant = visual;
      return true;
    }
    if (taskAccess) {
      if (!matchesApplication(appName, label)) return false;
      await verify();
      current.granted = true;
      current.visualGrant = taskAccess.visual;
      return true;
    }
    const identity = appGrants?.identify(current.target.path);
    if (identity && appGrants.allows(identity)) {
      current.identity = identity;
      await verify({ armTarget: !!(current.ribbonGrant && foregroundGuard) });
      current.granted = true;
      current.remembered = true;
      return true;
    }
    const session =
      !gesture && !appGrants && voice && completeTarget(current.target);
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
    const offerVisual =
      !batch && !gesture && model.vision === true && !foregroundGuard;
    const suffix = gesture
      ? "本次只在本机核对控件，操作另行确认。" +
        (identity
          ? "记住此应用所有窗口的启动、读取控件、导航和搜索权限，设置中可撤销。后续任务和控件名可发给 DeepSeek 并计费。"
          : "")
      : identity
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
    const header =
      (watch
        ? offerVisual
          ? "持续观察，选画面会多次截图。"
          : "持续观察控件，"
        : "") +
      "授权「" +
      who +
      "」";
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
  function taskLimit(name) {
    const candidates = (taskAccess?.limits ?? formLimits)?.filter((item) =>
      name
        ? matchesApplication(name, item.target.app)
        : item.name === undefined,
    );
    if (candidates && candidates.length !== 1)
      throw Error("目标应用超出本次自主操控范围，已停止。");
    return candidates?.[0];
  }
  async function checkSwitch(name, target) {
    const original = desktop.foregroundHandle();
    const identity = appGrants.identify(target.path);
    const asked = !policy.allowed(identity);
    let visual = false;
    if (asked) {
      const offerVisual =
        policy.mode === "auto" && !batch && model.vision === true;
      const prompt = policy.manual
        ? "无授权 · 允许切换到「" +
          target.app +
          "」的「" +
          compact(target.title, 36) +
          "」？"
        : policy.prompt(target.app, "切换到该应用并操作", offerVisual);
      const decision = await confirm(prompt, {
        taskGrant: true,
        appGrant: !policy.manual,
        rememberApp: !policy.manual,
        offerVisual,
      });
      if (decision !== true && !(decision === "visual" && offerVisual))
        throw Error("已取消切换窗口。");
      visual = decision === "visual";
      await deps.delay(90, signal);
      if (beforeAction) await beforeAction(signal);
    }
    await checkTarget(scope, target.app);
    pinned();
    const again = desktop.locate(text, name);
    if (
      desktop.foregroundHandle() !== original ||
      !again?.target ||
      !sameWindow(again.target, target) ||
      again.target.title !== target.title
    )
      throw Error(changed);
    if (asked) policy.remember(identity);
    else policy.verify(identity);
    return { identity, asked, visual };
  }
  async function choose(name) {
    if (beforeAction) {
      await beforeAction(signal);
      pinned();
    }
    const limit = taskLimit(name);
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
        !policy?.manual &&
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
        !policy?.manual &&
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
    const found = gestureTarget
      ? { kind: "found", target: gestureTarget, foreground: true }
      : desktop.locate(text, name);
    if (limit) {
      const expected = matches[0]?.target ?? limit.target;
      if (
        found?.kind !== "found" ||
        !found.target ||
        !sameWindow(found.target, expected) ||
        found.target.title !== expected.title ||
        (limit.identity &&
          appGrants.identify(expected.path)?.id !== limit.identity.id) ||
        (limit.remembered && !appGrants.allows(limit.identity))
      )
        throw Error(changed);
    }
    if (name && found.reason === "unknown")
      throw Error("请明确说明要切换到的应用。");
    let target = matches[0]?.target ?? found.target;
    let switchAccess;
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
      if (
        (taskAccess || formLimits) &&
        desktop.foregroundHandle() !==
          (current?.target.hwnd ?? taskAccess?.foreground ?? formForeground)
      )
        throw Error(changed);
      if (matches[0] || !found.foreground) {
        if (policy) switchAccess = await checkSwitch(name, target);
        signal.throwIfAborted();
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
        view: deps.window(client, target, { autonomous: !!taskAccess }),
        taskIdentity: limit?.identity,
        identity:
          switchAccess?.identity ??
          (limit?.remembered ? limit.identity : undefined),
        switchAccess,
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
      current.granted &&
      !current.visual &&
      (current.searchRead || (!current.visualGrant && !needsImage))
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
  // Shared by the entire task. A new action cannot reset the read budget.
  const controlWaits = [180, 420, 750];
  function observationOptions() {
    const preferredName = single || desired?.name;
    return {
      ...(preferredName && { preferredName }),
      ...(watch && { monitor: true }),
    };
  }
  function bindState(screen) {
    if (!desired) return;
    if (screen.nodes.filter((n) => n.name === desired.name).length > 1)
      return {
        kind: "done",
        message: incomplete(
          "DSH_SKY_TARGET_AMBIGUOUS",
          "存在多个同名控件，请说出更具体的目标。",
        ),
      };
    const state = reportedState(screen, desired, boundState);
    if (boundState && (!state || (stateDispatched && !state.matched)))
      return { kind: "done", message: incompleteState() };
    if (!state) return;
    boundState = state;
    if (state.matched && !stateDispatched && !memory.snapshot())
      return { kind: "done", message: "当前控件已处于目标状态，未操作。" };
  }
  function incomplete(code = "DSH_SKY_TASK_UNVERIFIED", message = uncertain) {
    if (voice) throw Object.assign(Error(message), { code });
    return message;
  }
  function incompleteState() {
    return incomplete(
      "DSH_SKY_TASK_UNVERIFIED",
      "尚未核实指定控件的目标状态，已停止，请检查当前窗口。",
    );
  }
  async function observe() {
    let { title } = await verify();
    current.observedTitle = title;
    frame = bounds = ribbonNodes = undefined;
    const ribbon =
      !needsImage &&
      office.test(current.target.app) &&
      ribbonSequence(text, ordered);
    // Browser search fields are writable only through a fresh controls-only
    // binding. Rust checks the browser and the exact requested query.
    current.searchRead =
      !current.searchFilled &&
      searchApps?.includes(current.target.app.toLowerCase()) === true;
    current.webPlan = browserSearchPlan(text, current.target.app);
    if (watch && (current.webPlan || current.searchRead))
      throw Error("请去掉持续观察前缀，使用浏览器专用搜索指令。");
    const checkNavigation = current.navigationPending;
    current.navigationPending = false;
    const checkControls = current.controlsPending && !ribbon;
    current.controlsPending = false;
    const controlsFirst = !needsImage && (ordered || ribbon || namedClick);
    const snapshot = async (visual) => {
      caption(
        visual
          ? "正在核对窗口画面与控件"
          : "正在读取 " + current.target.app + " 的控件",
      );
      const screen = await current.view.observe(signal, title, {
        visual,
        ...observationOptions(),
        allowEmpty:
          !visual &&
          (checkNavigation ||
            checkControls ||
            current.visualGrant ||
            (!current.granted && model.vision === true)),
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
    const read = async (visual) => {
      let screen = await snapshot(visual);
      if (checkControls && !visual) {
        // Only a valid observation can be transient. Keep the exact window,
        // title and authorization pinned across every wait and read.
        while (
          !screen.nodes.length ||
          loadingPage(screen.nodes) ||
          (stateDispatched &&
            reportedState(screen, desired, boundState)?.matched === false &&
            controlWaits.length)
        ) {
          if (!controlWaits.length)
            throw Object.assign(Error(uncertain), {
              code: "DSH_SKY_TASK_UNVERIFIED",
            });
          await deps.delay(controlWaits.shift(), signal);
          await verify();
          screen = await snapshot(false);
        }
      }
      if (!checkNavigation) return screen;
      const results =
        current.webPhase === "submit" ||
        (current.webPhase === "entry" &&
          current.searchFilled &&
          current.webPlan?.submit === false);
      return settleBrowserPage(screen, { visual, results }, async (ms) => {
        caption("等待网页加载");
        await deps.delay(ms, signal);
        // Only a dispatched navigation can change the page title. Never
        // rebind the window itself, reuse old controls or reissue the action.
        current.observedTitle = undefined;
        title = (await verify()).title;
        current.observedTitle = title;
        return snapshot(visual);
      });
    };
    // A visual grant remains foreground-only even when this step needs no
    // pixels. The first read negotiates consent without capturing anything.
    current.visual =
      current.visualGrant && !controlsFirst && !current.searchRead;
    let screen = await read(current.visual);
    // Only the CUA adapter's unique native search candidate carries a rect.
    current.searchId = current.searchRead
      ? screen.nodes.find(
          (node) =>
            node.role === "Edit" && node.focused && node.typeable && node.rect,
        )?.id
      : undefined;
    current.searchRead = !!current.searchId;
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
      ((!policy
        ? needsImage
        : watch || needsVisualRoute(text) || current.webPlan) ||
        !screen.nodes.length ||
        (single && matches !== 1))
    ) {
      if (
        policy?.mode !== "full" &&
        !(await review(
          (watch ? "持续观察会多次截图。仅本次将「" : "仅本次将「") +
            compact(current.target.app, 32) +
            "」的窗口画面发给 DeepSeek 辅助定位？可能缓存和计费。",
        ))
      )
        throw Error("已取消本次画面访问。");
      current.visualGrant = true;
    }
    // UIA enumeration order does not establish a search result's position.
    if (
      (positionalResult || current.webPlan) &&
      (!chromium.test(current.target.app) || !current.visualGrant)
    )
      throw Object.assign(
        Error("按顺序定位链接需要在 Chrome 或 Edge 选择本次画面权限。"),
        { code: "DSH_SKY_TASK_BLOCKED" },
      );
    if (
      !current.visual &&
      current.visualGrant &&
      !current.searchRead &&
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
    const outcome = bindState(screen);
    if (outcome) return outcome;
    current.nativeTarget =
      useNative() && (!ribbon || screen.nativeTabs)
        ? nativeTarget(current.target, title)
        : undefined;
    current.nativeTabs = screen.nativeTabs;
    if (current.reuse) current.reuse.nodes = screen.nodes;
    if (current.nativeTabs && (!current.nativeTarget || !ribbon))
      throw Error(changed);
    if (watch) sampleKey = observationKey(screen);
    observedNodes = planningNodes(screen);
    const next = await request({
      op: "seen",
      app: current.target.app,
      nodes: observedNodes,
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
  async function readSample() {
    if (
      !watch ||
      !current.granted ||
      foregroundGuard ||
      current.reuse ||
      (current.visual && !current.visualGrant)
    )
      throw Error(changed);
    const { title } = await verify();
    const screen = await current.view.observe(signal, title, {
      visual: current.visual,
      ...observationOptions(),
      allowEmpty: !current.visual,
      useNative: () => false,
    });
    await verify();
    if (!!screen.frame !== current.visual)
      throw Error("持续观察的画面权限不符，已停止。");
    if (current.visual) checkBounds(screen.bounds);
    return screen;
  }
  async function refreshPlan({ latestKey, reply }) {
    if (refreshes >= 2 || latestKey === sampleKey || !replaceable(reply))
      return;
    caption("窗口内容有变化，正在重新核对");
    for (const ms of [180, 360, 650]) {
      await deps.delay(ms, signal);
      const fresh = await readSample();
      const key = observationKey(fresh);
      if (
        key === latestKey &&
        key !== sampleKey &&
        (fresh.frame || fresh.nodes.length) &&
        !loadingPage(fresh.nodes)
      ) {
        if (single && targetCount(fresh.nodes, single) !== 1) return;
        const outcome = bindState(fresh);
        if (outcome) return outcome;
        observedNodes = planningNodes(fresh);
        frame = fresh.frame;
        bounds = fresh.bounds;
        sampleKey = key;
        refreshes++;
        const plan = await request({
          op: "refresh",
          app: current.target.app,
          visual: current.visual,
          nodes: observedNodes,
          nativeTarget: current.nativeTarget,
        });
        if (plan.kind !== "plan") throw Error(changed);
        return plan;
      }
      latestKey = key;
    }
  }
  // A named form uses local proposals only. Every click and write still
  // passes through Rust, the existing review path and the CUA dispatch guard.
  async function observeForm() {
    const source = !form;
    const { fields, destination } = batch;
    const read = async () => {
      const { title } = await verify();
      const screen = await current.view.observe(
        signal,
        title,
        source ? { sourceFields: fields } : { form },
      );
      if (!current.granted || screen.frame) throw Error(fieldMismatch);
      await verify();
      return screen.nodes;
    };
    const nodes = await read();
    const state = await request({ op: "seen", app: current.target.app, nodes });
    if (state.kind !== "plan") throw Error(fieldMismatch);
    const propose = (action) =>
      request({ op: "propose", reply: JSON.stringify(action) });
    if (source) {
      values = formValues(fields, nodes);
      const again = formValues(fields, await read());
      if (values.some((value, i) => value !== again[i]))
        throw Error(fieldMismatch);
      const next = await propose({
        action: "switch",
        app: destination,
        note: values.join("、"),
      });
      if (next.kind !== "switch" || next.app !== destination)
        throw Error(fieldMismatch);
      form = fields.map((name) => ({ name, text: "" }));
      return next;
    }
    // The adapter has checked every previous write and every remaining
    // blank against the entire current tree. A receipt alone never suffices.
    fieldIds ??= new Map(nodes.map((n) => [n.name, n.id]));
    if (
      fieldIds.size !== fields.length ||
      nodes.length !== fields.length ||
      nodes.some((n) => n.role !== "Edit" || fieldIds.get(n.name) !== n.id)
    )
      throw Error(fieldMismatch);
    if (fieldIndex === fields.length)
      return {
        kind: "done",
        message: "已核对 " + fields.length + " 个字段的填写结果。",
      };
    const node = nodes.findIndex(
      (n) => n.role === "Edit" && n.name === fields[fieldIndex],
    );
    if (node < 0) throw Error(fieldMismatch);
    if (!nodes[node].focused) {
      if (focusRequested) throw Error(fieldMismatch);
      focusRequested = true;
      return propose({ action: "click", node });
    }
    const next = await propose({
      action: "type",
      node,
      text: values[fieldIndex],
    });
    if (next.kind !== "confirm") throw Error(fieldMismatch);
    return next;
  }
  async function run() {
    desktop = deps.desktop();
    if (gesture) {
      gestureTarget = desktop.current();
      if (blocked.test(gestureTarget.app))
        throw Error("此应用不适合自动操作。");
    }
    let transfer;
    async function verifySource() {
      if (form && current && current.target.hwnd !== formLimits[0].target.hwnd)
        await recheckTaskWindow(formLimits[0]);
      if (transfer && transfer.target.hwnd !== current?.target.hwnd)
        await recheckTaskWindow(transfer.limit, transfer.target);
    }
    async function resolve() {
      model = await deps.resolve(scope, signal, true);
      if (!["deepseek-account", "deepseek-official"].includes(model.provider))
        throw Error(unavailable);
    }
    if (planText.autonomous) {
      await resolve();
      taskAccess = await authorizeTask();
    }
    if (batch) {
      if (!model) await resolve();
      formForeground = desktop.foregroundHandle();
      formLimits =
        taskAccess?.limits ??
        (await resolveWindows([batch.source, batch.destination]));
      if (formLimits.length !== 2) throw Error(fieldMismatch);
    }
    rust = deps.backend({
      signal,
      autonomous: !!taskAccess,
      onStop: (error) => local.abort(error),
    });
    const gates = {
      signal,
      confirm: grant,
      async beforeRun() {
        if (gesture) return checkGesture();
        await verifySource();
        await verify({ armTarget: !!invokePoint && !nativeDispatch });
      },
    };
    client = prepared ? prepared.claim(gates) : deps.mcp(gates);
    // A cached model can resolve before Rust replies. Its pipe accepts one
    // request at a time, so even the first arm must wait for start.
    const started = request({
      op: "start",
      ...(policy && { review: true }),
      goal: text,
      general: !!gesture || !!batch || planText.forced,
    });
    async function prepare() {
      if (!model) await resolve();
      const first = await started;
      pinned();
      if (policy && first.review !== true)
        throw Error("原生后台不支持权限审查，请更新整个插件。");
      searchApps = first.searchApps;
      if ((gesture || batch || planText.forced) && first.general !== true)
        throw Error("原生后台不支持当前规划模式，请更新整个插件。");
      // A fully named sequence starts with its own destination. Do not
      // bind the current foreground window while waiting for that switch.
      ordered = first.kind === "switch";
      if (first.kind === "observe")
        await choose(
          gesture
            ? undefined
            : taskAccess
              ? taskAccess.limits[0].name
              : firstTaskWindow(text),
        );
    }
    // Warm only this task's private connection while resolving the configured
    // model and finding its target. No MCP tools run until all gates are ready.
    let [next] = await Promise.all([started, client.ready(), prepare()]);
    if (gesture) {
      if (
        next.kind !== "observe" ||
        !current ||
        current.target !== gestureTarget
      )
        throw Error(changed);
      startStep();
      if (policy?.mode === "auto") {
        const result = await request({
          op: "gestureReview",
          kind: gesture.kind,
          names: gesture.names.map((name) => name.normalize("NFKC")),
        });
        if (result.kind !== "gestureReview" || result.risk !== "low")
          throw blockedAction();
      }
      const answer = await performGesture(gesture, {
        policy,
        target: gestureTarget,
        driver: deps.gesture(),
        signal,
        delay: deps.delay,
        onDispatch: () => {
          nativeInFlight = true;
        },
        check: checkGesture,
        async read(names) {
          const targets = await current.view.gestureTargets(
            names,
            signal,
            gestureTarget.title,
          );
          if (!current.granted || current.reuse || current.visualGrant)
            throw Error(changed);
          policy?.verify(current.identity);
          return targets;
        },
        approve: (prompt, pixel) => review(prompt, {}, undefined, pixel),
      });
      try {
        await checkGesture();
        const after = await current.view.observe(signal, gestureTarget.title, {
          visual: false,
          allowEmpty: true,
          useNative: () => false,
        });
        if (after.frame) throw Error("未请求画面，已停止。");
        await checkGesture();
        nativeInFlight = false;
      } catch (cause) {
        signal.throwIfAborted();
        throw Error(
          "操作已投递，无法重新核对当前窗口，请检查应用内的实际结果。",
          { cause },
        );
      }
      onTiming?.({
        stepMs: Math.max(0, performance.now() - stepStart - approvalMs),
        modelMs: 0,
      });
      return answer;
    }
    let previousView, reviewed;
    // Rust already blocks immediate retries. Catch longer cycles across
    // waits and switches too. Keep only digests and indices, never typed text.
    const visited = new Set();
    function repeats(view, proposal) {
      const { action, node, lines } = proposal;
      if (!["click", "type", "scroll", "switch"].includes(action)) return false;
      const key = JSON.stringify([
        current.target.app,
        view.full,
        action,
        action === "switch"
          ? (taskLimit(proposal.app)?.target.app ?? proposal.app.toLowerCase())
          : node,
        action === "scroll" ? Math.sign(lines) : undefined,
      ]);
      if (visited.has(key)) return true;
      visited.add(key);
      return false;
    }
    async function decide(input, navigation, check, transferStep) {
      // These frames belong to the same approved window and this request.
      // Never expose previous page contents to another planning step.
      let views = current.visual ? [frame] : [];
      if (check === "result" && current.webPlan)
        views = [current.webProof.results, current.webProof.landing, frame];
      const paired =
        check === "result" &&
        current.visual &&
        transfer?.written &&
        transfer.frame;
      if (paired) {
        const context = JSON.parse(input);
        delete context.note;
        input = JSON.stringify(context);
      }
      async function checkViews() {
        await verifySource();
        await verify();
      }
      await checkViews();
      const start = performance.now();
      const runModel = (beforeSubmit) =>
        deps.infer(scope, {
          model,
          text: input,
          control: true,
          navigation,
          verification: !!check,
          readSource: check === "source",
          transferStep,
          signal,
          visual: current.visual,
          frames: views,
          ...(paired && { sourceFrame: transfer.frame }),
          beforeSubmit,
        });
      const result = watch
        ? await monitoredDecision({
            run: runModel,
            read: readSample,
            check: checkViews,
            signal,
            key: sampleKey,
          })
        : { reply: await runModel(checkViews) };
      modelMs += performance.now() - start;
      await checkViews();
      return result;
    }
    // Check the original observation without exposing the suggested value,
    // previous notes or history. The reader can veto but never replace text.
    async function sourceMatches(input, note) {
      const { goal, app, elements } = JSON.parse(input);
      if (
        !current.visual &&
        !elements.some(([, , label]) => label.includes(note))
      )
        return false;
      caption("正在核对来源内容");
      const { reply: reading } = await decide(
        JSON.stringify({ goal, app, elements }),
        false,
        "source",
      );
      return readVerdict(reading) === note;
    }
    startStep();
    while (!signal.aborted) {
      switch (next.kind) {
        case "observe":
          next = batch ? await observeForm() : await observe();
          break;
        case "plan": {
          caption(
            "已执行 " +
              next.count +
              " 步 · DeepSeek 正在核对" +
              (current.visual ? "画面与控件" : "控件"),
          );
          const navigation = !current.visual && (ordered || !!ribbonNodes);
          let input = next.input;
          let viewChanged;
          let view;
          if (!navigation) {
            const context = JSON.parse(input);
            current.webPhase = browserSearchPhase(
              current.webPlan,
              context.app,
              context.steps,
            );
            view = observationDigest(context.elements, frame);
            if (previousView !== undefined) {
              viewChanged =
                view.visual === previousView.visual
                  ? view.full !== previousView.full
                  : view.common !== previousView.common;
              input = JSON.stringify({ ...context, changed: viewChanged });
            }
          }
          const step = transfer?.direct
            ? transfer.written
              ? "inspect"
              : "fill"
            : undefined;
          let planningInput = input;
          if (view) {
            memory.observe({
              app: current.target.app,
              changed: viewChanged,
              view: view.full,
            });
            const summary = memory.snapshot();
            if (summary || refreshes) {
              const context = JSON.parse(input);
              if (refreshes) context.refreshes = refreshes;
              planningInput = JSON.stringify({ ...context, progress: summary });
              if (planningInput.length > 48000 && summary) {
                const { total, receipts, unchanged } = summary;
                planningInput = JSON.stringify({
                  ...context,
                  progress: { total, receipts, unchanged },
                });
              }
              if (planningInput.length > 48000) planningInput = input;
            }
          }
          const decision = await decide(
            planningInput,
            navigation,
            undefined,
            step,
          );
          if (decision.latestKey) {
            const refreshed = await refreshPlan(decision);
            if (!refreshed)
              return incomplete(
                "DSH_SKY_TASK_UNVERIFIED",
                "窗口内容变化，已丢弃旧操作，请检查当前进度。",
              );
            next = refreshed;
            break;
          }
          const { reply } = decision;
          next = await request({ op: "propose", reply });
          if (watch && next.kind === "switch")
            throw Error("持续观察期间不能切换应用，已停止。");
          const proposal = view ? JSON.parse(reply) : undefined;
          if (
            boundState &&
            proposal &&
            proposal.action !== "done" &&
            (boundState.matched ||
              stateDispatched ||
              proposal.action !== "click" ||
              observedNodes[proposal.node]?.id !== boundState.id)
          )
            return incompleteState();
          if (
            step &&
            !["done", "wait"].includes(proposal.action) &&
            !(
              step === "fill" &&
              proposal.action === "type" &&
              proposal.text === transfer.note
            )
          )
            return incomplete(
              "DSH_SKY_TASK_BLOCKED",
              "当前步骤与指定的跨窗填写不符，已停止。",
            );
          if (proposal && repeats(view, proposal))
            return incomplete(
              "DSH_SKY_REPEATED_ACTION",
              "同一界面已执行过这一步，已停止重复操作。请检查当前进度。",
            );
          if (next.kind === "switch") {
            transfer = undefined;
            const note = taskAccess && proposal?.note;
            if (note) {
              const limit = taskAccess.limits.find((item) =>
                sameWindow(item.target, current.target),
              );
              if (!limit?.name) throw Error(changed);
              if (!(await sourceMatches(input, note)))
                return incomplete(
                  "DSH_SKY_SOURCE_UNVERIFIED",
                  "无法核实来源内容，未填写。请检查目标或说明要复制哪一项。",
                );
              transfer = {
                limit,
                direct:
                  taskAccess.limits.length === 2 && isDirectTransfer(text),
                target: { ...current.target, title: current.observedTitle },
                frame,
                note,
              };
            }
          }
          if (next.kind === "wait") {
            caption("页面正在加载，稍后再次核对");
            current.observedTitle = undefined;
            await deps.delay(next.ms, signal);
            await verify();
            next = { kind: "observe" };
            break;
          }
          previousView = view;
          if (next.kind === "done") {
            if (next.status === "blocked")
              return incomplete(
                "DSH_SKY_TASK_BLOCKED",
                "任务受阻，已停止。请检查目标窗口。",
              );
            if (next.status !== "verify" || viewChanged !== true)
              return incomplete();
            if (current.webPlan) {
              const proof = current.webProof;
              if (
                !proof?.results ||
                !proof.landing ||
                !frame ||
                !current.visualGrant ||
                current.webPhase !== "inspect" ||
                proof.title !== current.observedTitle ||
                proof.landing.data === frame.data ||
                proof.landing.width !== frame.width ||
                proof.landing.height !== frame.height
              )
                return incomplete();
            }
            // A cross-window copy needs evidence of both the original value
            // and the visible result. Do not pass the planner's conclusion.
            caption("正在核对任务结果");
            const result = await decide(input, false, "result");
            if (result.latestKey) return incomplete();
            const evidence = readVerdict(result.reply);
            return evidence ? "已核对结果，" + evidence : incomplete();
          }
          break;
        }
        case "confirm":
          if (current.reuse)
            throw Error("本次语音授权仅限普通导航，请重新说明任务。");
          if (policy) {
            await verify();
            policy.verify(current.identity);
            policy.inspect(next.review);
          }
          if (policy && !policy.manual) {
            next = await request({ op: "authorized", mode: policy.mode });
          } else {
            if (!(await review(next.prompt, {}, next.point)))
              throw Error("已取消该步骤，任务已停止。");
            next = await request({ op: "approve" });
          }
          if (next.kind !== "execute") throw Error(changed);
          reviewed = next;
          break;
        case "execute": {
          await verifySource();
          await verify();
          if (policy) {
            policy.verify(current.identity);
            policy.inspect(next.review, next.action);
            if (policy.manual && reviewed !== next) {
              if (!(await review(stepPrompt(next))))
                throw Error("已取消该步骤，任务已停止。");
              await verifySource();
              await verify();
            }
          }
          reviewed = undefined;
          if (
            boundState &&
            (boundState.matched ||
              stateDispatched ||
              next.action.kind !== "click" ||
              next.action.id !== boundState.id)
          )
            return incompleteState();
          if (watch && observationKey(await readSample()) !== sampleKey)
            return incomplete(
              "DSH_SKY_TASK_UNVERIFIED",
              "窗口在执行前发生变化，未投递这一步。",
            );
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
          if (
            current.searchRead &&
            (next.action.kind !== "type" ||
              current.searchId !== id ||
              !nativePoint)
          )
            throw Error("无法核对指定的搜索框，已停止。");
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
              ...(form && { form }),
              invokeOnly: !!foregroundGuard,
              ...(positionalResult || current.webPhase === "result"
                ? { requireUniqueLink: true }
                : {}),
              ...(current.webPhase === "submit"
                ? { requireSearchButton: true }
                : {}),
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
          if (form && next.action.kind === "type") {
            form[fieldIndex].text = values[fieldIndex];
            fieldIndex++;
            focusRequested = false;
          }
          if (transfer && next.action.kind === "type")
            transfer.written = next.action.text === transfer.note;
          if (current.searchRead) current.searchFilled = true;
          if (
            current.webPhase === "result" &&
            next.action.kind === "click" &&
            current.visual
          )
            current.webProof = { results: frame };
          if (
            current.webPhase === "scroll" &&
            next.action.kind === "scroll" &&
            current.webProof &&
            current.visual
          ) {
            current.webProof.landing = frame;
            current.webProof.title = current.observedTitle;
          }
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
          const receipt = {
            app: current.target.app,
            action: next.action.kind,
            label:
              next.action.kind === "click"
                ? observedNodes?.find((n) => n.id === next.action.id)?.name
                : undefined,
          };
          startStep();
          // An action can change the document title. The next observation
          // must still come from the same native and MCP window.
          if (!form) current.observedTitle = undefined;
          // Browser navigation replaces the source page, including the
          // requested link. Don't try to locate it again on the destination.
          single = undefined;
          current.navigationPending =
            chromium.test(current.target.app) &&
            (["click", "point"].includes(next.action.kind) ||
              (current.webPlan?.submit === false &&
                next.action.kind === "type"));
          // A vertical UIA scroll keeps the current document. Give it a
          // shorter settle period, then re-observe before another step.
          const settle = chromium.test(current.target.app)
            ? next.action.kind === "scroll"
              ? 120
              : 300
            : next.action.kind === "type"
              ? 65
              : 100;
          next = await request({ op: "acted" });
          if (boundState) stateDispatched = true;
          memory.record(receipt);
          progress();
          current.controlsPending =
            next.kind === "observe" &&
            !current.navigationPending &&
            !current.visualGrant &&
            !current.reuse &&
            !foregroundGuard;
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
          previousView = undefined;
          next = await request({ op: "switched" });
          memory.record({ app: current.target.app, action: "switch" });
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
    memory.clear();
    signal.removeEventListener("abort", onAbort);
    local.abort();
    for (const entry of apps) entry.webProof = undefined;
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
