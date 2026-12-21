import { win32 } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const unavailable = "未能安全读取所选应用的窗口，请重新选择。";
const stale = "窗口或控件已变化，本次操作已停止。";
const unsafe = "目标控件不支持这项安全操作。";
const invalidFrame = "无法核实本次窗口画面，请检查截图权限和窗口状态。";
// Keep in sync with task.rs search_field. No fuzzy or substring matches.
const searchNames = [
  "搜索",
  "搜索框",
  "站内搜索",
  "搜索内容",
  "搜索仓库",
  "search",
  "search box",
  "search field",
  "search github",
  "search repositories",
];

// This is the complete, fixed program sent to DSH. It is self-contained.
// The only variable input is a JSON value. Neither a planner nor a control
// label can supply JavaScript, a method name, a selector or a keystroke.
async function windowProgram(cua, inspect, input) {
  const reply = (data) => inspect("DSHSKY:" + JSON.stringify(data) + ":END");
  const fail = (error) => reply({ error });
  const invokeOnly = input.action?.kind === "invokeOnly";
  if (invokeOnly && input.visual) return fail("unsafe");
  const ribbon = input.ribbon === true;
  if (
    ribbon &&
    (input.visual || !/\\(?:EXCEL|WINWORD|POWERPNT)\.EXE$/i.test(input.path))
  )
    return fail("unsafe");
  if (
    input.native &&
    (input.visual ||
      input.action ||
      input.limit ||
      (input.native === "seed"
        ? !ribbon
        : input.native !== "verify" || !input.binding))
  )
    return fail("unsafe");
  const caps = await cua.getCapabilities();
  if (caps.sessionLocked !== false || caps.permissions?.accessibility !== true)
    return fail("locked");
  if (
    input.visual &&
    (caps.permissions.screenRecording !== true ||
      caps.coordinateSpace !== "screenshot-pixels")
  )
    return fail("frame");

  // Harness keeps one PTC context per private MCP process. Retain its
  // authorized application object only. Its bridge resolves the *current*
  // tool authority for every method. getApp(id) can launch a closed app,
  // so never use it a second time, even if the interpreter lost its state.
  const saved = globalThis[input.slot];
  if (input.binding) {
    if (
      !saved ||
      saved.path !== input.path ||
      saved.pid !== input.pid ||
      saved.id !== input.binding[0] ||
      saved.windowId !== input.binding[1] ||
      saved.app.appHandle !== saved.handle
    )
      return fail("changed");
  } else if (saved) return fail("changed");
  let app = saved?.app,
    id = saved?.id,
    checkPid = saved?.checkPid;
  const samePath = (path) =>
    typeof path === "string" && path.toLowerCase() === input.path.toLowerCase();
  const matchesOwner = (a) =>
    (a.pid === undefined || a.pid === input.pid) &&
    (!/^[A-Za-z]:[\\/]/.test(a.identity) || samePath(a.identity)) &&
    (a.path === undefined || samePath(a.path)) &&
    (a.executablePath === undefined || samePath(a.executablePath));
  // Windows omits PIDs. The host verifies HWND, PID, process creation time
  // and executable on every request. Keep fresh discovery when a provider
  // exposes an independent PID that must also be checked.
  if (!saved || checkPid) {
    const found = await cua.findApps(input.path);
    if (!Array.isArray(found)) return fail("app");
    if (!saved && !found.length) return fail("missing");
    if (found.length !== 1 || !matchesOwner(found[0])) return fail("app");
    const candidate = found[0];
    // On Windows a Chromium window can belong to a profile-specific AUMID.
    // In that case the path entry reports stopped. Only getApp() the exact
    // running listApps ID read from the selected HWND, never the stopped path.
    if (input.appUserModelId) {
      if (
        !samePath(candidate.id) ||
        typeof candidate.isRunning !== "boolean" ||
        (!candidate.isRunning && candidate.pid !== undefined)
      )
        return fail("app");
      id = input.appUserModelId;
    } else {
      if (
        !saved &&
        candidate.isRunning === false &&
        candidate.pid === undefined &&
        samePath(candidate.id)
      )
        return fail("missing");
      if (
        candidate.isRunning !== true ||
        (input.hwnd && !samePath(candidate.id))
      )
        return fail("app");
      id = candidate.id;
    }
    if (typeof id !== "string" || !id) return fail("app");
    const pathOnly = input.hwnd && !input.appUserModelId;
    const running = (await cua.listApps()).filter(
      (a) => a.id === id || (pathOnly && samePath(a.id)),
    );
    if (
      running.length > 1 ||
      (running.length &&
        (running[0].id !== id ||
          running[0].isRunning !== true ||
          !matchesOwner(running[0]))) ||
      (!running.length && (input.hwnd || !samePath(id)))
    )
      return fail("app");
    checkPid = candidate.pid !== undefined || running[0]?.pid !== undefined;
    if (saved && (saved.id !== id || !checkPid)) return fail("changed");
    if (!saved) {
      app = await cua.getApp(id);
      if (
        typeof app.appHandle !== "string" ||
        !app.appHandle ||
        !matchesOwner(app)
      )
        return fail("app");
    }
  }
  const handle = saved?.handle ?? app.appHandle;
  const currentBinding = async () => {
    const windows = await app.getWindows();
    if (Array.isArray(windows) && !windows.length && app.appHandle === handle)
      return undefined;
    const matches = windows.filter(
      (w) =>
        w.title === input.title && (!input.hwnd || w.windowId === input.hwnd),
    );
    if (
      app.appHandle !== handle ||
      !matchesOwner(app) ||
      matches.length !== 1 ||
      (input.taskHwnd && matches[0].windowId !== input.taskHwnd) ||
      !matchesOwner(matches[0]) ||
      !matches[0].isOnScreen ||
      matches[0].onCurrentSpace === false
    )
      return null;
    const { windowId, bounds } = matches[0];
    if (!windowId || !bounds || bounds.width <= 0 || bounds.height <= 0)
      return null;
    return [id, windowId, bounds.x, bounds.y, bounds.width, bounds.height];
  };
  const binding = await currentBinding();
  if (binding === undefined && !saved) return fail("missing");
  if (!binding) return fail("changed");
  const windowId = binding[1];
  if (
    input.binding &&
    JSON.stringify(input.binding) !== JSON.stringify(binding)
  )
    return fail("changed");
  // This read never acquires another application or touches the UIA tree.
  // Only the original, still-authorized PTC handle can reach this point.
  if (input.native === "verify") return reply({ verified: true, binding });
  function retainApp() {
    if (saved) return;
    const value = Object.freeze({
      path: input.path,
      pid: input.pid,
      id,
      windowId,
      checkPid,
      app,
      handle,
    });
    Object.defineProperty(globalThis, input.slot, { value });
  }
  const gesture = input.gestureNames;
  // Keyboard-only requests require the same live grant and HWND, but no
  // control names, values, pixels or action permit.
  if (gesture && !gesture.length) {
    retainApp();
    return reply({ binding, nodes: [] });
  }
  const window = await app.getWindow(windowId);
  if (window.windowId !== windowId || !matchesOwner(window))
    return fail("changed");
  // A prefix can neither authorize a Select nor seed a native UIA binding.
  const seed = input.native === "seed";
  const browserClick = input.requireUniqueLink || input.requireSearchButton;
  const source = input.sourceFields;
  const fields = source
    ? new Set(source)
    : input.form && new Map(input.form.map((f) => [f.name, f.text]));
  const matched = new Set();
  let focusSeen = false;
  let interactiveIndent;
  const proof =
    gesture ||
    fields ||
    seed ||
    invokeOnly ||
    browserClick ||
    (ribbon && !!input.action);
  const maxElements = proof ? 10000 : ribbon && input.limit ? input.limit : 600;
  const maxDepth = proof ? 100 : 28;
  // Query capabilities before the final tree read when a field value or
  // control state is part of the evidence for the action.
  let checkedActions;
  if (
    (fields && input.action?.kind === "type") ||
    (input.expected?.state &&
      (input.action.kind !== "click" || input.expected.role === "Button"))
  ) {
    checkedActions = await window.listActions(input.expected.id);
    if (JSON.stringify(await currentBinding()) !== JSON.stringify(binding))
      return fail("changed");
    if (!Array.isArray(checkedActions)) return fail("unsafe");
  }
  const tree = await window.getAccessibilityTree({
    details: true,
    showDiff: false,
    maxElements,
    maxDepth,
  });
  // Reading accessibility data can take seconds. Recheck before exposing
  // an observation or acting on it, even inside a single MCP request.
  if (JSON.stringify(await currentBinding()) !== JSON.stringify(binding))
    return fail("changed");
  const seen = new Set();
  const nodes = [];
  // Track all button names before filtering or reducing the plan to 100
  // controls. A background invocation needs a complete, unambiguous tree.
  const names = new Map();
  const nativeNames = new Map();
  const nativeIds = new Set();
  const generic =
    !gesture && !fields && !input.visual && !input.action && !ribbon;
  const browser = /\\(?:chrome|msedge)\.exe$/i.test(input.path);
  let searches = 0;
  const links = [];
  const pageNodes = new Set();
  const documents = [];
  const viewport = {
    left: binding[2],
    top: binding[3],
    right: binding[2] + binding[4],
    bottom: binding[3] + binding[5],
  };
  let lastTab = 0,
    tabCount = 0;
  const plainTab =
    /^(?:开始|插入|绘图|设计|布局|页面布局|引用|邮件|审阅|视图|公式|数据)$/;
  const key = (s) => s.normalize("NFKC").trim().toLowerCase();
  const preferred = input.preferredName && key(input.preferredName);
  // As in Rust's result-click check, punctuation and spaces cannot make a
  // second result unique. Count raw rows before filtering and ranking.
  const linkKey = (name) => key(name).replace(/[^\p{Alphabetic}\p{N}]/gu, "");
  const targets = gesture?.map(linkKey);
  const hitAreas = [];
  let blockedIndent;
  const resultName = input.requireUniqueLink && linkKey(input.expected.name);
  let resultMatches = 0;
  const navigation =
    /^(?:next|previous|back|forward|home|find|search|view|expand|collapse|refresh|zoom ?in|zoom ?out|上一页|下一页|返回|后退|前进|上一步|展开|收起|查找|搜索|首页|目录|查看|筛选|切换视图|放大|缩小|刷新)$/i;
  const dangerous =
    /提交|发送|删除|移除|支付|付款|购买|下载|上传|分享|授权|同意|登录|退出|确认|保存|submit|send|delete|remove|pay|purchase|buy|download|upload|share|grant|approve|install|authorize|sign.?in|sign.?out|login|confirm|save/i;
  let incomplete =
    /\[(?:Child list incomplete|One child could not be read|[^\]\n]*truncat)/i.test(
      tree,
    );
  const point = input.action?.kind === "point" ? input.action : null;
  if (
    point &&
    (!input.visual ||
      ![point.x, point.y].every(
        (v) => Number.isInteger(v) && v >= 0 && v < 1000,
      ))
  )
    return fail("unsafe");
  const interactive =
    /^(Button|SplitButton|Hyperlink|Edit|MenuItem|TabItem|ComboBox|RadioButton|CheckBox|ListItem|TreeItem|Slider|ScrollBar|Spinner|DataItem)$/i;
  const namedTarget = (n) =>
    preferred && interactive.test(n.role) && key(n.name) === preferred;
  // CuaProtocol.AccessibilityText writes a quoted name *before* the optional
  // value. Do not promote values, help text or selection text to model input.
  const sensitive =
    /密码|密碼|口令|验证码|驗證碼|密钥|金鑰|私钥|令牌|卡号|信用卡|安全码|助记词|password|passcode|passwd|secret|token|api.?key|one.?time|\botp\b|\bpin\b|pin.?code|card.?number|cvv|cvc/i;
  for (const line of tree.split(/\r?\n/)) {
    const row =
      /^\s*- \[(-?\d+(?:\/-?\d+)+)\] ([A-Za-z]+)((?: (?:disabled|focused|(?:selected|expanded|checked|toggleState|valueWritable|selectionWritable)=[A-Za-z]+))*)(.*)$/.exec(
        line,
      );
    if (!row) {
      if (/^\s*- \[/.test(line) || (gesture && line.trim())) incomplete = true;
      continue;
    }
    const indent = line.search(/\S/);
    if (indent >= 2 * (maxDepth - 1)) incomplete = true;
    while (links.length && links.at(-1).indent >= indent) links.pop();
    while (documents.length && documents.at(-1).indent >= indent)
      documents.pop();
    const [, id, role, flags, rest] = row;
    if (seen.has(id)) return fail("changed");
    seen.add(id);
    const focused = flags.includes(" focused");
    if (fields && focused) {
      if (focusSeen) return fail("changed");
      focusSeen = true;
    }
    const quoted = /^ ("(?:[^"\\]|\\.)*")/.exec(rest);
    const name = quoted ? JSON.parse(quoted[1]) : "";
    if (gesture) {
      if (!quoted && !/^ (?:patterns=\[|bounds=\[|= )/.test(rest))
        return fail("changed");
      const label = linkKey(name);
      if (blockedIndent !== undefined && indent <= blockedIndent)
        blockedIndent = undefined;
      if (
        blockedIndent === undefined &&
        (/^(?:Menu|MenuBar|MenuItem)$/i.test(role) ||
          flags.includes(" disabled") ||
          /\b(?:(?:is)?(?:offscreen|hidden|disabled)=true|(?:is)?enabled=false)\b/i.test(
            rest,
          ) ||
          sensitive.test(label) ||
          dangerous.test(label) ||
          sensitive.test(rest) ||
          dangerous.test(rest))
      )
        blockedIndent = indent;
      // Check duplicate labels before discarding disabled or clipped rows.
      const index = targets.indexOf(label);
      if (index !== -1) {
        if (matched.has(name) || name !== gesture[index])
          return fail("changed");
        if (!interactive.test(role) || blockedIndent !== undefined)
          return fail("unsafe");
        matched.add(name);
      }
    }
    // Track the outermost actionable ancestor before filtering out other
    // rows. Its nested Text labels are part of a control, not static data.
    if (
      source &&
      (interactiveIndent === undefined || indent <= interactiveIndent)
    ) {
      interactiveIndent =
        interactive.test(role) ||
        flags.includes("valueWritable=true") ||
        / patterns=\[[^\]]*"(?:Invoke|Toggle|SelectionItem|ExpandCollapse|RangeValue|Value)"/.test(
          rest,
        )
          ? indent
          : undefined;
    }
    // Count raw labels, including disabled or clipped duplicates.
    // Keep reading document ancestors for viewport clipping in browsers.
    if (fields && role !== "Document") {
      const label = source ? name.split(/[:：]/, 1)[0] : name;
      if (role !== (source ? "Text" : "Edit") || !fields.has(label)) continue;
      if (interactiveIndent !== undefined || matched.has(label))
        return fail("changed");
      matched.add(label);
    }
    if (
      resultName &&
      (role === "Button" || role === "Hyperlink") &&
      linkKey(name) === resultName
    )
      resultMatches++;
    const search =
      browser &&
      role === "Edit" &&
      input.searchNames.includes(name.trim().toLowerCase());
    if (search) searches++;
    if (role === (ribbon ? "TabItem" : "Button"))
      names.set(key(name), (names.get(key(name)) ?? 0) + 1);
    if (generic && (role === "Button" || role === "TabItem"))
      nativeNames.set(key(name), (nativeNames.get(key(name)) ?? 0) + 1);
    if (ribbon) {
      if (role !== "TabItem" || !plainTab.test(name)) continue;
      lastTab = seen.size;
      tabCount++;
    }
    const privateField = sensitive.test(rest) || sensitive.test(name);
    if (
      input.visual &&
      (role === "Edit" || flags.includes("valueWritable=true")) &&
      privateField
    )
      return fail("sensitive");
    const tail = rest.slice(quoted?.[0].length ?? 0);
    const details =
      /(?: patterns=(\[(?:"\w+"(?:, "\w+")*)?\]))? bounds=(\[[\d., eE+-]+\])$/.exec(
        tail,
      );
    if (!details) continue;
    const rect = JSON.parse(details[2]);
    if (
      rect.length !== 4 ||
      !rect.every(Number.isFinite) ||
      rect[2] <= 0 ||
      rect[3] <= 0
    )
      continue;
    const patterns = JSON.parse(details[1] ?? "[]");
    // A scrolled page can expose hundreds of links above its visible area.
    // Use document clipping for ranking and to veto a hidden result. Keep
    // clipped siblings in duplicate, sensitive-control and point checks.
    if ((browser || gesture) && (role === "Document" || documents.length)) {
      const parent = documents.at(-1) ?? viewport;
      const left = Math.max(parent.left, rect[0]);
      const top = Math.max(parent.top, rect[1]);
      const right = Math.min(parent.right, rect[0] + rect[2]);
      const bottom = Math.min(parent.bottom, rect[1] + rect[3]);
      if (role === "Document")
        documents.push({ indent, left, top, right, bottom });
      if (gesture && matched.has(name)) {
        if (
          left !== rect[0] ||
          top !== rect[1] ||
          right !== rect[0] + rect[2] ||
          bottom !== rect[1] + rect[3]
        )
          return fail("changed");
      }
      if (right > left && bottom > top) pageNodes.add(id);
      else if (browserClick && id === input.expected.id) return fail("changed");
    }
    // A pixel proposal must never sidestep the approval path for a known
    // control. Inspect all rows, even those filtered or omitted from the plan.
    const actionable =
      privateField ||
      interactive.test(role) ||
      patterns.some((p) =>
        ["Invoke", "Toggle", "SelectionItem", "Value"].includes(p),
      );
    if (gesture) {
      if (actionable) hitAreas.push({ id, rect });
      if (!matched.has(name)) continue;
    }
    if (point && actionable) {
      const px =
        binding[2] + Math.min((point.x * binding[4]) / 1000, binding[4] - 1);
      const py =
        binding[3] + Math.min((point.y * binding[5]) / 1000, binding[5] - 1);
      if (
        px >= rect[0] - 1 &&
        py >= rect[1] - 1 &&
        px <= rect[0] + rect[2] + 1 &&
        py <= rect[1] + rect[3] + 1
      )
        return fail("unsafe");
    }
    if (
      point ||
      privateField ||
      id.length > 160 ||
      flags.includes(" disabled") ||
      name.length > 120 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
    )
      continue;
    const scrollable = patterns.includes("Scroll");
    if (!scrollable && !name.trim()) continue;
    // Chromium often repeats a hyperlink's accessible name in a nested
    // static text row. Preserve siblings, other links and actionable text.
    if (browser && role === "Hyperlink")
      links.push({ indent, label: key(name) });
    if (
      role === "Text" &&
      links.length &&
      !focused &&
      patterns.every((p) => p === "Text" || p === "Text2") &&
      key(name) === links.at(-1).label
    )
      continue;
    const editable =
      role === "Edit" &&
      !!name.trim() &&
      / valueWritable=true\b/i.test(flags) &&
      !/ valueWritable=(?!true\b)/i.test(flags) &&
      patterns.includes("Value");
    if (fields) {
      if (role === "Document") continue;
      const clip = documents.at(-1) ?? viewport;
      if (
        rect[0] < clip.left ||
        rect[1] < clip.top ||
        rect[0] + rect[2] > clip.right ||
        rect[1] + rect[3] > clip.bottom
      )
        return fail("changed");
      if (source) {
        if (
          !/^[^:：]+[:：] *\S(?:.*\S)?$/u.test(name) ||
          flags ||
          patterns.some((p) => p !== "Text" && p !== "Text2")
        )
          return fail("changed");
      } else {
        const value = /^ = ("(?:[^"\\]|\\.)*")(?: |$)/.exec(tail);
        if (
          !editable ||
          search ||
          dangerous.test(name) ||
          !value ||
          JSON.parse(value[1]) !== fields.get(name)
        )
          return fail("changed");
      }
    }
    const writable = focused && editable;
    const empty = /^ = ""(?: |$)/.test(tail);
    const typeable = !search && writable && empty;
    // Chromium may report the accessible name or U+FFFC via TextPattern.
    // Neither proves emptiness. Only Rust may check ValuePattern and write.
    let nativeSearch = false;
    if (generic && search && writable) {
      const echo =
        patterns.includes("Text") &&
        flags.includes(" selectionWritable=true") &&
        /^ = ("(?:[^"\\]|\\.)*") selection=\[0,\s*0\](?: |$)/.exec(tail);
      const shown = echo && JSON.parse(echo[1]);
      nativeSearch = empty || shown === name || shown === "\ufffc";
    }
    const node = { id, role, name, focused, typeable, scrollable, rect };
    // Only the provider's flags before the quoted name can describe state.
    // Keep them on the private node so a later action compares them as well.
    if (
      !gesture &&
      !fields &&
      !ribbon &&
      flags.includes("=") &&
      interactive.test(role) &&
      !sensitive.test(linkKey(name)) &&
      !dangerous.test(linkKey(name)) &&
      !dangerous.test(rest)
    ) {
      const reported = {};
      for (const [, flag, value] of flags.matchAll(
        / (selected|expanded|checked|toggleState)=([A-Za-z]+)/g,
      )) {
        const toggle = flag === "toggleState";
        const field = toggle ? "checked" : flag;
        const active = (toggle ? /^(On|Off)$/ : /^(true|false)$/).test(value)
          ? value === (toggle ? "On" : "true")
          : undefined;
        if (field in reported && reported[field] !== active)
          return fail("changed");
        reported[field] = active;
        if (active === undefined) continue;
        node.state ??= {};
        node.state[field] = active;
      }
    }
    if (
      (nativeSearch ||
        (role === "Button" && patterns.includes("Invoke")) ||
        (role === "TabItem" && patterns.includes("SelectionItem"))) &&
      !dangerous.test(rest) &&
      rect[0] >= binding[2] &&
      rect[1] >= binding[3] &&
      rect[0] + rect[2] <= binding[2] + binding[4] &&
      rect[1] + rect[3] <= binding[3] + binding[5]
    ) {
      if (ribbon || (role === "Button" && navigation.test(name)))
        node.navigation = true;
      // A browser can add same-named links while the user is reviewing a
      // click. Re-read its tree before dispatch instead of using native UIA.
      if (
        generic &&
        !node.state &&
        name.trim() &&
        rect.every(Number.isSafeInteger) &&
        (nativeSearch || !(browser && namedTarget(node)))
      )
        nativeIds.add(id);
    }
    if (ribbon && flags.includes("selected="))
      node.selected = flags.includes("selected=true");
    nodes.push(node);
  }
  const complete = !incomplete && seen.size < maxElements;
  if (gesture) {
    if (!complete || nodes.length !== gesture.length) return fail("changed");
    // Native hit testing can distinguish windows, but two UIA controls in
    // the same window can still overlap at the proposed center.
    for (const {
      id,
      rect: [x, y, w, h],
    } of nodes) {
      const cx = Math.floor(x + w / 2),
        cy = Math.floor(y + h / 2);
      if (
        hitAreas.some((other) => {
          const [left, top, width, height] = other.rect;
          return (
            other.id !== id &&
            cx >= left &&
            cy >= top &&
            cx < left + width &&
            cy < top + height
          );
        })
      )
        return fail("unsafe");
    }
    retainApp();
    return reply({ binding, nodes });
  }
  if (fields && (!complete || nodes.length !== fields.size))
    return fail("changed");
  for (const n of nodes) {
    if (
      n.navigation &&
      (((!ribbon || proof) && !complete) || names.get(key(n.name)) !== 1)
    )
      delete n.navigation;
  }
  if (!nodes.length && !input.allowEmpty && !input.visual && !input.limit)
    return fail("empty");
  if (input.visual) {
    const image = await window.getScreenshot();
    if (JSON.stringify(await currentBinding()) !== JSON.stringify(binding))
      return fail("changed");
    const { attachmentId, width, height } = image;
    if (
      !/^sha256:[a-f0-9]{64}$/.test(attachmentId) ||
      ![width, height].every((v) => Number.isInteger(v) && v > 0 && v <= 2048)
    )
      return fail("frame");
    if (!input.action) {
      retainApp();
      // DSH projects the inspected image as a separate inline MCP block.
      // Never send image paths, image IDs or program objects to the planner.
      reply({
        binding,
        nodes: rankedNodes(),
        shot: { attachmentId, width, height },
      });
      inspect(image);
      return;
    }
    // DSH's attachment store content-addresses normalized screenshots.
    // Recheck here, inside the same tool call as the single window click.
    if (!point) return fail("unsafe");
    if (
      attachmentId !== input.expected.attachmentId ||
      width !== input.expected.width ||
      height !== input.expected.height
    )
      return fail("changed");
    const result = await window.click([point.x, point.y], { relative: true });
    if (result?.dispatched !== true || result.foregroundChanged === true)
      return fail("dispatch");
    return reply({ dispatched: true });
  }
  if (input.action) {
    const expected = input.expected;
    const node = nodes.find((n) => n.id === expected.id);
    if (!node) return fail("changed");
    if (
      fields &&
      (!["click", "type"].includes(input.action.kind) ||
        fields.get(node.name) !== "")
    )
      return fail("unsafe");
    if (browserClick) {
      if (!complete || !browser || input.action.kind !== "click")
        return fail("unsafe");
      if (input.requireSearchButton) {
        // A search form can include matching navigation links and an Edit.
        // Count both button labels in the original, unfiltered tree.
        if (
          node.role !== "Button" ||
          !/^(?:搜索|search)$/i.test(node.name.trim())
        )
          return fail("unsafe");
        if ((names.get("search") ?? 0) + (names.get("搜索") ?? 0) !== 1)
          return fail("ambiguous");
      } else {
        if (!resultName) return fail("unsafe");
        if (resultMatches !== 1) return fail("ambiguous");
      }
    }
    if (JSON.stringify(node) !== JSON.stringify(expected))
      return fail("changed");
    // On Windows 0.3.0-rc.4, typeText, paste and scroll always send system
    // input. Use the target's UIA patterns only. No keystroke fallback.
    const action = input.action;
    if (
      (action.kind === "click" || invokeOnly) &&
      !input.requireSearchButton &&
      namedTarget(node) &&
      nodes.some((n) => n !== node && namedTarget(n))
    )
      return fail("ambiguous");
    const select = ribbon && (invokeOnly || action.kind === "click");
    if (
      (select || invokeOnly) &&
      (node.navigation !== true ||
        node.role !== (select ? "TabItem" : "Button"))
    )
      return fail("unsafe");
    // listActions is a separate UIA round trip. Recheck the live window
    // after it, including when a Button has no Invoke and needs a click.
    let actions = checkedActions ?? [];
    if (
      !checkedActions &&
      (select || action.kind !== "click" || node.role === "Button")
    ) {
      actions = await window.listActions(node.id);
      if (JSON.stringify(await currentBinding()) !== JSON.stringify(binding))
        return fail("changed");
      if (!Array.isArray(actions)) return fail("unsafe");
    }
    let result;
    if (select) {
      if (!actions.includes("SelectionItem.Select")) return fail("unsafe");
      result = await window.performAction(node.id, "SelectionItem.Select");
    } else if (invokeOnly) {
      if (!actions.includes("Invoke.Invoke")) return fail("unsafe");
      result = await window.performAction(node.id, "Invoke.Invoke");
    } else if (action.kind === "click" && node.name.trim()) {
      if (node.role === "Button" && actions.includes("Invoke.Invoke")) {
        result = await window.performAction(node.id, "Invoke.Invoke");
      } else result = await window.click(node.id);
    } else if (action.kind === "type" && node.typeable) {
      if (!actions.includes("Value.SetValue")) return fail("unsafe");
      result = await window.performAction(
        node.id,
        "Value.SetValue",
        action.text,
      );
    } else if (action.kind === "scroll" && node.scrollable) {
      if (!actions.includes("Scroll.ScrollVertical")) return fail("unsafe");
      const amount =
        (Math.abs(action.lines) >= 3 ? "Large" : "Small") +
        (action.lines > 0 ? "Decrement" : "Increment");
      result = await window.performAction(
        node.id,
        "Scroll.ScrollVertical",
        amount,
      );
    } else {
      return fail("unsafe");
    }
    if (result?.dispatched !== true) return fail("dispatch");
    if (result.foregroundChanged === true) {
      if (!invokeOnly) return fail("dispatch");
      return reply({ dispatched: true, foregroundChanged: true });
    }
    return reply({ dispatched: true });
  }
  retainApp();
  const visible = rankedNodes();
  return reply({
    binding,
    nodes: visible,
    ...(ribbon ? { lastTab } : {}),
    ...(generic && complete
      ? {
          nativeIds: visible
            .filter(
              (n) =>
                nativeIds.has(n.id) &&
                (n.role === "Edit"
                  ? searches === 1
                  : nativeNames.get(key(n.name)) === 1),
            )
            .map((n) => n.id),
        }
      : {}),
    ...(seed
      ? {
          fullRibbon: complete && tabCount === nodes.length && tabCount <= 100,
        }
      : {}),
  });
  function rankedNodes() {
    if (nodes.length > 100) {
      // Preserve native reading order within each group in large documents.
      const rank = (n) => {
        if (namedTarget(n)) return -1;
        if (n.focused) return 0;
        const inPage = pageNodes.has(n.id);
        if (n.scrollable) return inPage ? 1 : 2;
        if (inPage && n.role === "Document") return 3;
        if (inPage && interactive.test(n.role)) return 4;
        if (inPage && n.role === "Text") return 5;
        return /^(Text|Group|Pane|Image|Document|Window)$/.test(n.role) ? 7 : 6;
      };
      nodes.sort((a, b) => rank(a) - rank(b));
    }
    return nodes.slice(0, 100);
  }
}

// DSH's fixed screenshot target is 2048 pixels and 2 MiB. Desktop
// attachment admission still performs the actual decode and pixel checks.
function imageSize(bytes, mediaType) {
  if (bytes.length < 24) return;
  if (mediaType === "image/png") {
    if (
      bytes.length < 57 ||
      bytes.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
      bytes.toString("hex", bytes.length - 12) !== "0000000049454e44ae426082"
    )
      return;
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  }
  if (mediaType === "image/webp") {
    if (
      bytes.length < 30 ||
      bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.readUInt32LE(4) !== bytes.length - 8 ||
      bytes.toString("latin1", 8, 12) !== "WEBP" ||
      bytes.readUInt32LE(16) > bytes.length - 20
    )
      return;
    const kind = bytes.toString("latin1", 12, 16);
    if (kind === "VP8X" && !(bytes[20] & 2))
      return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
    if (kind === "VP8 " && bytes.toString("hex", 23, 26) === "9d012a")
      return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
    if (kind === "VP8L" && bytes[20] === 47) {
      const bits = bytes.readUInt32LE(21);
      return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
    }
  }
  if (
    mediaType !== "image/jpeg" ||
    bytes.readUInt16BE(0) !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    return;
  // Skip length-prefixed metadata until baseline or progressive SOF.
  for (let p = 2; p + 4 <= bytes.length;) {
    if (bytes[p++] !== 255) return;
    while (bytes[p] === 255) p++;
    if (p + 3 > bytes.length) return;
    const marker = bytes[p++],
      size = bytes.readUInt16BE(p);
    if (
      size < 2 ||
      p + size > bytes.length ||
      marker === 0xda ||
      marker === 0xd9
    )
      return;
    if ((marker === 0xc0 || marker === 0xc2) && size >= 8)
      return [bytes.readUInt16BE(p + 5), bytes.readUInt16BE(p + 3)];
    p += size;
  }
}
export function validateControlFrame(frame) {
  if (
    !frame ||
    frame.at !== 0 ||
    ![frame.width, frame.height].every(
      (v) => Number.isInteger(v) && v > 0 && v <= 2048,
    ) ||
    typeof frame.data !== "string" ||
    frame.data.length > 2796204 ||
    frame.data.length % 4 !== 0
  )
    return false;
  const bytes = Buffer.from(frame.data, "base64");
  if (bytes.length > 2097152 || bytes.toString("base64") !== frame.data)
    return false;
  const size = imageSize(bytes, frame.mediaType);
  return size?.[0] === frame.width && size[1] === frame.height;
}

function resultOf(blocks, expectFrame, args) {
  const text =
    Array.isArray(blocks) && blocks[0]?.type === "text" && blocks[0].text;
  if (typeof text !== "string" || text.length > 65536) throw Error(unavailable);
  const framed = /^DSHSKY:(\{.*\}):END\r?\n?$/.exec(text);
  if (!framed) throw Error(unavailable);
  let data;
  try {
    data = JSON.parse(framed[1]);
  } catch {
    throw Error(unavailable);
  }
  // Only a clean discovery miss can let voice control accept another task.
  // A mixed response, identity change or missing bound window is fatal.
  if (
    blocks.slice(1).some((b) => b.type === "text" && b.text.includes("DSHSKY:"))
  )
    throw Error(unavailable);
  if (
    data.error &&
    (Object.keys(data).length !== 1 || blocks.some((b) => b.type !== "text"))
  )
    throw Error(unavailable);
  if (
    data.error === "ambiguous" &&
    (args.preferredName ||
      args.requireUniqueLink ||
      args.requireSearchButton) &&
    (args.action?.kind === "click" || args.action?.kind === "invokeOnly")
  )
    throw Object.assign(Error("存在多个同名控件，请说出更具体的目标。"), {
      code: "DSH_SKY_TARGET_AMBIGUOUS",
    });
  if (data.error === "missing" && !args.binding && !args.action)
    throw Object.assign(Error("没有找到运行中的目标窗口，请打开后再试。"), {
      code: "DSH_SKY_WINDOW_UNAVAILABLE",
    });
  if (data.error === "changed") throw Error(stale);
  if (data.error === "sensitive")
    throw Error("检测到敏感输入框，未截取窗口画面。");
  if (data.error === "frame") throw Error(invalidFrame);
  if (data.error === "unsafe") throw Error(unsafe);
  if (data.error === "dispatch")
    throw Error("无法核实窗口操作，请人工检查，未重试。");
  if (data.error === "empty")
    throw Error("此窗口没有可安全使用的辅助功能控件。");
  if (data.error) throw Error(unavailable);
  if (args.taskHwnd && !args.action && data.binding?.[1] !== args.taskHwnd)
    throw Error(stale);
  const images = blocks.filter((b) => b.type === "image");
  if (
    images.length !== (expectFrame ? 1 : 0) ||
    Object.hasOwn(data, "shot") !== expectFrame ||
    Object.hasOwn(data, "frame")
  )
    throw Error(invalidFrame);
  if (expectFrame) {
    const { width, height, attachmentId } = data.shot ?? {};
    const frame = {
      width,
      height,
      at: 0,
      mediaType: images[0].mimeType,
      data: images[0].data,
    };
    if (
      typeof attachmentId !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(attachmentId) ||
      !validateControlFrame(frame)
    )
      throw Error(invalidFrame);
    data.frame = frame;
  }
  return data;
}

function instruction(node, { kind, text, lines }) {
  if (kind === "click" && node.name.trim()) return { kind };
  if (
    kind === "type" &&
    node.typeable &&
    typeof text === "string" &&
    text.trim() &&
    text.isWellFormed() &&
    text.length <= 500 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)
  )
    return { kind, text };
  if (kind === "scroll" && node.scrollable && [-3, -1, 1, 3].includes(lines))
    return { kind, lines };
  throw Error(unsafe);
}

function validObservation({ binding, nodes }, allowEmpty) {
  const rect = (r) =>
    Array.isArray(r) &&
    r.length === 4 &&
    r.every(Number.isFinite) &&
    r[2] > 0 &&
    r[3] > 0;
  if (
    !Array.isArray(binding) ||
    !binding.slice(0, 2).every((s) => typeof s === "string" && s) ||
    !rect(binding.slice(2)) ||
    !Array.isArray(nodes) ||
    (!nodes.length && !allowEmpty) ||
    nodes.length > 100
  )
    return false;
  return (
    nodes.every(
      (n) =>
        typeof n?.id === "string" &&
        n.id.length <= 160 &&
        /^-?\d+(?:\/-?\d+)+$/.test(n.id) &&
        typeof n.role === "string" &&
        /^[A-Za-z]{1,64}$/.test(n.role) &&
        typeof n.name === "string" &&
        n.name.length <= 120 &&
        (n.state === undefined ||
          (n.state &&
            typeof n.state === "object" &&
            Object.keys(n.state).length > 0 &&
            Object.entries(n.state).every(
              ([key, value]) =>
                ["selected", "expanded", "checked"].includes(key) &&
                typeof value === "boolean",
            ))) &&
        !Object.hasOwn(n, "box") &&
        rect(n.rect) &&
        [n.focused, n.typeable, n.scrollable].every(
          (b) => typeof b === "boolean",
        ),
    ) && new Set(nodes.map((n) => n.id)).size === nodes.length
  );
}

// getWindows and getAccessibilityTree(details) both report global native
// bounds. Only map visible intersections, independent of the encoded scale.
function boxFor([left, top, width, height], bounds) {
  const relative = (v, start, extent) =>
    Math.min(1000, Math.max(0, Math.round(((v - start) * 1000) / extent)));
  const x = relative(left, bounds.x, bounds.width),
    y = relative(top, bounds.y, bounds.height);
  const w = relative(left + width, bounds.x, bounds.width) - x,
    h = relative(top + height, bounds.y, bounds.height) - y;
  if (w > 0 && h > 0) return [x, y, w, h];
}

function clickNode(view, action) {
  if (
    !view ||
    view.shot ||
    action?.kind !== "click" ||
    Object.keys(action).length !== 2
  )
    return;
  return view.nodes.find((n) => n.id === action.id);
}

function navigationCenter(view, action) {
  const node = clickNode(view, action);
  if (
    !node ||
    node.role !== (view.ribbon ? "TabItem" : "Button") ||
    node.navigation !== true
  )
    return;
  return centerOf(node.rect);
}

function centerOf([left, top, width, height]) {
  const x = Math.floor(left + width / 2),
    y = Math.floor(top + height / 2);
  if (
    Number.isSafeInteger(x) &&
    Number.isSafeInteger(y) &&
    x >= left &&
    y >= top
  )
    return { x, y };
}

function wholeControl(rect, [, , x, y, width, height]) {
  const [left, top, w, h] = rect;
  return (
    rect.every(Number.isSafeInteger) &&
    left >= x &&
    top >= y &&
    left + w <= x + width &&
    top + h <= y + height
  );
}

// Generic controls are valid only for this observation. Never promote
// a foreground Invoke or Select to a background navigation capability.
function nativeControls({ nativeIds, nodes, binding }, browser) {
  if (nativeIds === undefined) return;
  if (!Array.isArray(nativeIds) || nativeIds.length > nodes.length)
    throw Error(unavailable);
  const controls = new Map();
  for (const id of nativeIds) {
    const node = nodes.find((n) => n.id === id);
    if (
      !node ||
      node.state ||
      controls.has(id) ||
      !(
        ["Button", "TabItem"].includes(node.role) ||
        (browser &&
          node.role === "Edit" &&
          node.focused &&
          !node.typeable &&
          searchNames.includes(node.name.trim().toLowerCase()))
      ) ||
      !node.name.trim() ||
      !wholeControl(node.rect, binding)
    )
      throw Error(unavailable);
    const { name, role, rect } = node;
    controls.set(
      id,
      Object.freeze({ id, name, role, rect: Object.freeze(rect) }),
    );
  }
  return controls;
}

function nativeControl(view, action) {
  if (action?.kind === "type") {
    const edit = view?.controls?.get(action.id);
    if (edit?.role !== "Edit" || view.shot || Object.keys(action).length !== 3)
      return;
    instruction({ typeable: true }, action);
    return edit;
  }
  const control = view?.controls?.get(clickNode(view, action)?.id);
  return control?.role === "Edit" ? undefined : control;
}

function nativeRibbon({ fullRibbon, nodes, binding }, title) {
  const allowed =
    /^(?:开始|插入|绘图|设计|布局|页面布局|引用|邮件|审阅|视图|公式|数据)$/;
  if (
    fullRibbon !== true ||
    !nodes.length ||
    new Set(nodes.map((n) => n.name)).size !== nodes.length ||
    nodes.filter((n) => n.selected === true).length > 1 ||
    !nodes.every(
      (n) =>
        n.role === "TabItem" &&
        n.navigation === true &&
        allowed.test(n.name) &&
        !n.typeable &&
        !n.scrollable &&
        (n.selected === undefined || typeof n.selected === "boolean") &&
        wholeControl(n.rect, binding),
    )
  )
    return;
  // Keep the trusted snapshot private to this task. Neither the planner's
  // nodes nor the public result can modify a later native dispatch.
  const tabs = Object.freeze(
    nodes.map(({ id, name, rect }) =>
      Object.freeze({ id, name, rect: Object.freeze(rect) }),
    ),
  );
  return { title, tabs, nodes };
}

async function refreshRibbon(snapshot, read) {
  const result = await read(snapshot.tabs);
  const known = (name) =>
    name === "" || snapshot.tabs.some((tab) => tab.name === name);
  if (
    !result ||
    !known(result.selected) ||
    (result.focused !== undefined && !known(result.focused))
  )
    throw Error(stale);
  // Unknown selection is not evidence that any specific tab was deselected.
  return snapshot.nodes.map((node) => ({
    ...node,
    focused: result.focused === node.name,
    selected: result.selected ? result.selected === node.name : undefined,
  }));
}

function browserReady(nodes, preferredName) {
  if (!preferredName) return nodes.some((n) => n.role === "Document");
  // Match the same actionable roles as namedTarget in the fixed MCP program.
  const key = preferredName.normalize("NFKC").trim().toLowerCase();
  return nodes.some(
    (n) =>
      n.name.normalize("NFKC").trim().toLowerCase() === key &&
      /^(Button|SplitButton|Hyperlink|Edit|MenuItem|TabItem|ComboBox|RadioButton|CheckBox|ListItem|TreeItem|Slider|ScrollBar|Spinner|DataItem)$/i.test(
        n.role,
      ),
  );
}

function checkedFields(form, source = false) {
  if (form === undefined) return;
  if (!Array.isArray(form) || form.length < 2 || form.length > 4)
    throw Error(unsafe);
  const names = new Set();
  const checked = [];
  for (const field of form) {
    const { name, text } = source ? { name: field, text: "" } : (field ?? {});
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.trim() !== name ||
      name.length > 120 ||
      !name.isWellFormed() ||
      names.has(name) ||
      typeof text !== "string" ||
      [...text].length > 48 ||
      !text.isWellFormed() ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name + text)
    )
      throw Error(unsafe);
    names.add(name);
    checked.push(source ? name : { name, text });
  }
  return checked;
}

export function createCuaWindow(mcp, target, { autonomous = false } = {}) {
  const slot = "dshSkyApp_" + randomUUID();
  const { app, path, pid, title, appUserModelId } = target;
  const nativeBounds = [target.x, target.y, target.width, target.height];
  const shellId = /^chrome\.exe$/i.test(app)
    ? /^Chrome(?:[. _-][a-z0-9._ -]+)?$/i
    : /^msedge\.exe$/i.test(app)
      ? /^MSEdge(?:[. _-][a-z0-9._ -]+)?$/i
      : undefined;
  const nativeHwnd =
    typeof target.hwnd === "bigint" && target.hwnd > 0n
      ? String(target.hwnd)
      : undefined;
  // The browser HWND also controls Chromium profile discovery. Bind other
  // autonomous windows without opting them into those browser-specific rules.
  const hwnd = shellId ? nativeHwnd : undefined;
  if (
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    typeof path !== "string" ||
    !/^[A-Za-z]:\\[^:*?"<>|\x00-\x1f]+\.exe$/i.test(path) ||
    win32.normalize(path) !== path ||
    win32.basename(path) !== app ||
    typeof autonomous !== "boolean" ||
    ((shellId || autonomous) && !nativeHwnd) ||
    (appUserModelId !== undefined &&
      (!hwnd ||
        typeof appUserModelId !== "string" ||
        appUserModelId.length > 128 ||
        appUserModelId.trim() !== appUserModelId ||
        !shellId.test(appUserModelId))) ||
    typeof title !== "string" ||
    !title.trim() ||
    title.length > 240
  )
    throw Error(unavailable);
  let binding,
    prefix,
    native,
    pending,
    busy = false;
  async function execute(
    signal,
    currentTitle,
    {
      action,
      expected,
      gestureNames,
      monitor,
      form,
      sourceFields,
      preferredName,
      requireUniqueLink,
      requireSearchButton,
      visual = false,
      allowEmpty = false,
      ribbon = false,
      limit,
      seed = false,
      afterVerify,
    },
  ) {
    if (busy) throw Error("请等待当前窗口操作完成。");
    if (
      typeof currentTitle !== "string" ||
      !currentTitle.trim() ||
      currentTitle.length > 240 ||
      /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(currentTitle)
    )
      throw Error(unavailable);
    signal.throwIfAborted();
    const browserRead =
      shellId &&
      !binding &&
      !action &&
      !visual &&
      !form &&
      !sourceFields &&
      !gestureNames;
    const args = {
      slot,
      path,
      pid,
      appUserModelId,
      hwnd,
      taskHwnd:
        monitor ||
        gestureNames ||
        form ||
        sourceFields ||
        (autonomous && !shellId)
          ? nativeHwnd
          : undefined,
      searchNames: shellId ? searchNames : undefined,
      title: currentTitle,
      binding,
      action,
      expected,
      gestureNames,
      form,
      sourceFields,
      preferredName,
      requireUniqueLink,
      requireSearchButton,
      visual,
      allowEmpty: allowEmpty || !!browserRead,
      ribbon,
      limit,
      native: afterVerify ? "verify" : seed ? "seed" : undefined,
    };
    async function call() {
      const code =
        "await (" +
        windowProgram +
        ")(cua, inspect, " +
        JSON.stringify(args) +
        ");";
      const blocks = await mcp.run(code, signal);
      signal.throwIfAborted();
      return resultOf(blocks, visual && !action, args);
    }
    busy = true;
    try {
      let result = await call();
      // Chromium can expose a document title or static text before its links.
      // Wait only on this first, controls-only read of the original window.
      if (
        browserRead &&
        validObservation(result, true) &&
        !browserReady(result.nodes, preferredName)
      ) {
        await delay(350, undefined, { signal });
        args.binding = result.binding;
        args.allowEmpty = allowEmpty;
        result = await call();
      }
      if (!afterVerify) return result;
      if (
        result.verified !== true ||
        Object.keys(result).length !== 2 ||
        JSON.stringify(result.binding) !== JSON.stringify(binding)
      )
        throw Error(stale);
      // Keep the adapter busy across the native operation too. Rust checks
      // the live UIA controls against this exact snapshot before using them.
      const next = await afterVerify();
      signal.throwIfAborted();
      return next;
    } finally {
      busy = false;
    }
  }
  return {
    async gestureTargets(names, signal, currentTitle = title) {
      pending = undefined;
      prefix = undefined;
      if (!Array.isArray(names) || names.length > 2) throw Error(unsafe);
      const gestureNames = [...names];
      if (
        native ||
        !nativeHwnd ||
        currentTitle !== title ||
        gestureNames.some(
          (name) =>
            typeof name !== "string" ||
            !name.trim() ||
            name.trim() !== name ||
            name.length > 48 ||
            !name.isWellFormed() ||
            /[\p{C}\p{Zl}\p{Zp}]/u.test(name) ||
            !/[\p{Alphabetic}\p{N}]/u.test(name),
        ) ||
        new Set(gestureNames.map((n) => n.normalize("NFKC").toLowerCase()))
          .size !== gestureNames.length
      )
        throw Error(unsafe);
      const data = await execute(signal, currentTitle, { gestureNames });
      if (
        !validObservation(data, true) ||
        data.nodes.length !== gestureNames.length ||
        !data.binding.slice(2).every(Number.isSafeInteger) ||
        (binding && JSON.stringify(data.binding) !== JSON.stringify(binding))
      )
        throw Error(stale);
      const targets = gestureNames.map((name) => {
        const node = data.nodes.find((n) => n.name === name);
        if (
          !node ||
          !/^(Button|SplitButton|Hyperlink|Edit|TabItem|ComboBox|RadioButton|CheckBox|ListItem|TreeItem|Slider|ScrollBar|Spinner|DataItem)$/.test(
            node.role,
          ) ||
          !wholeControl(node.rect, data.binding) ||
          (nativeBounds.some((v) => v !== undefined) &&
            !wholeControl(node.rect, [app, nativeHwnd, ...nativeBounds]))
        )
          throw Error(stale);
        return { id: node.id, name, role: node.role, rect: node.rect };
      });
      binding = data.binding;
      return targets;
    },
    async observe(
      signal,
      currentTitle = title,
      {
        visual = false,
        monitor = false,
        allowEmpty = false,
        ribbon = false,
        preferredName,
        form: requestedForm,
        sourceFields: requestedSource,
        nativeRead,
        useNative = () => true,
      } = {},
    ) {
      pending = undefined;
      const form = checkedFields(requestedForm);
      const sourceFields = checkedFields(requestedSource, true);
      const fields = form || sourceFields;
      if (
        typeof monitor !== "boolean" ||
        (monitor && (!nativeHwnd || fields || ribbon || nativeRead)) ||
        (form && sourceFields) ||
        (fields &&
          (!nativeHwnd || visual || ribbon || preferredName || nativeRead)) ||
        typeof visual !== "boolean" ||
        typeof allowEmpty !== "boolean" ||
        typeof ribbon !== "boolean" ||
        (preferredName !== undefined &&
          (typeof preferredName !== "string" ||
            !preferredName.trim() ||
            preferredName.length > 120 ||
            !preferredName.isWellFormed() ||
            /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(preferredName))) ||
        typeof useNative !== "function" ||
        (nativeRead !== undefined && typeof nativeRead !== "function") ||
        (ribbon && (visual || !/^(?:EXCEL|WINWORD|POWERPNT)\.EXE$/i.test(app)))
      )
        throw Error(unavailable);
      const seed = ribbon && !!nativeRead;
      if (native && (!seed || native.title !== currentTitle))
        throw Error(stale);
      const hint =
        ribbon && !seed && prefix?.title === currentTitle ? prefix : undefined;
      prefix = undefined;
      const read = (limit) =>
        execute(signal, currentTitle, {
          visual,
          monitor,
          form,
          sourceFields,
          allowEmpty,
          ribbon,
          preferredName: ribbon ? undefined : preferredName,
          limit,
          seed,
        });
      let data = native
        ? {
            binding,
            nodes: await execute(signal, currentTitle, {
              ribbon,
              afterVerify: () => {
                if (useNative() !== true) throw Error(stale);
                return refreshRibbon(native, nativeRead);
              },
            }),
          }
        : await read(hint?.limit);
      // Retain layout only. A missing, moved or reordered tab invalidates
      // the hint. Never substitute old nodes for a fresh MCP observation.
      const layout = (nodes) =>
        JSON.stringify(
          nodes.map(({ id, name, role, rect }) => [id, name, role, rect]),
        );
      if (hint) {
        if (!validObservation(data, true)) throw Error(unavailable);
        if (layout(data.nodes) !== hint.layout) data = await read();
      }
      if (!validObservation(data, visual || allowEmpty))
        throw Error(unavailable);
      if (
        monitor &&
        binding &&
        JSON.stringify(data.binding) !== JSON.stringify(binding)
      )
        throw Error(stale);
      // The first MCP read can itself prompt for a grant. Check the
      // resulting task policy, not just the requested observation mode.
      const eligible = !monitor && !fields && !visual && useNative() === true;
      if (native && !eligible) throw Error(stale);
      if (eligible && seed && !native)
        native = nativeRibbon(data, currentTitle);
      if (
        ribbon &&
        !native &&
        data.nodes.length > 1 &&
        Number.isSafeInteger(data.lastTab) &&
        data.lastTab > 0 &&
        data.lastTab < 588
      ) {
        prefix = {
          title: currentTitle,
          layout: layout(data.nodes),
          // The Windows provider counts invisible siblings too. Leave room
          // for the small changes to the preceding toolbar on each switch.
          limit: data.lastTab + 12,
        };
      }
      const [, , x, y, width, height] = data.binding;
      const bounds = { x, y, width, height };
      if (
        visual &&
        Math.abs(data.frame.width * height - data.frame.height * width) >
          Math.max(width, height)
      )
        throw Error(invalidFrame);
      binding = data.binding;
      pending = {
        title: currentTitle,
        form,
        nodes: data.nodes,
        shot: data.shot,
        bounds: { ...bounds },
        ribbon,
        preferredName: ribbon ? undefined : preferredName,
        useNative,
        controls:
          eligible && !ribbon ? nativeControls(data, !!shellId) : undefined,
      };
      const nodes = data.nodes.map(
        ({ id, role, name, focused, typeable, scrollable, rect }) => {
          const node = { id, role, name, focused, typeable, scrollable };
          if (pending.controls?.get(id)?.role === "Edit") {
            node.typeable = true;
            node.rect = rect.slice();
          }
          const box = visual && boxFor(rect, bounds);
          return box ? { ...node, box } : node;
        },
      );
      // Source text is evidence only. Never arm even a single click from it.
      if (sourceFields) pending = undefined;
      if (ribbon) {
        const selected = data.nodes.filter((n) => n.selected === true);
        return {
          nodes,
          ...(native ? { nativeTabs: native.tabs } : {}),
          selectedTab: selected.length === 1 ? selected[0].name : undefined,
          unselectedTabs: data.nodes
            .filter((n) => n.selected === false)
            .map((n) => n.name),
          conflictingSelection: selected.length > 1,
        };
      }
      const states = data.nodes
        .filter((n) => n.state)
        .map(({ id, state }) => ({ id, ...state }));
      // The model sees rounded boxes or no geometry. Bind repeated local
      // observations to the exact window and raw control rectangles.
      const layoutKey = monitor
        ? createHash("sha256")
            .update(JSON.stringify([currentTitle, binding]))
            .update(layout(data.nodes))
            .digest("hex")
        : undefined;
      return {
        nodes,
        ...(monitor && { layoutKey }),
        ...(states.length && { states }),
        ...(visual && { frame: data.frame, bounds }),
      };
    },
    buttonCenter(action) {
      return navigationCenter(pending, action);
    },
    nativeCenter(action) {
      const control = nativeControl(pending, action);
      if (control) return centerOf(control.rect);
    },
    async act(
      action,
      signal,
      {
        invokeOnly = false,
        requireUniqueLink = false,
        requireSearchButton = false,
        form: requestedForm,
        sourceFields,
        nativeSelect,
        nativeAction,
      } = {},
    ) {
      // Consume before the first await. A timeout or an uncertain dispatch
      // must never permit retrying the same observation.
      const previous = pending;
      pending = undefined;
      const form = checkedFields(requestedForm);
      const browserClick = requireUniqueLink || requireSearchButton;
      if (
        sourceFields !== undefined ||
        JSON.stringify(previous?.form) !== JSON.stringify(form) ||
        (form &&
          (invokeOnly ||
            browserClick ||
            nativeSelect !== undefined ||
            nativeAction !== undefined ||
            (action?.kind === "type" &&
              (typeof action.text !== "string" ||
                [...action.text].length > 48)) ||
            !["click", "type"].includes(action?.kind))) ||
        typeof invokeOnly !== "boolean" ||
        typeof requireUniqueLink !== "boolean" ||
        typeof requireSearchButton !== "boolean" ||
        (requireUniqueLink && requireSearchButton) ||
        (browserClick &&
          (!shellId ||
            !previous?.shot ||
            action?.kind !== "click" ||
            Object.keys(action).length !== 2)) ||
        ((invokeOnly || native) && !navigationCenter(previous, action))
      )
        throw Error(unsafe);
      const control =
        nativeAction !== undefined && nativeControl(previous, action);
      if (native || control) {
        if (typeof (native ? nativeSelect : nativeAction) !== "function")
          throw Error(unsafe);
        const id = action.id;
        const result = await execute(signal, previous.title, {
          ribbon: previous.ribbon,
          afterVerify: () => {
            if (previous.useNative() !== true) throw Error(stale);
            return native
              ? nativeSelect(native.tabs, id)
              : nativeAction(control);
          },
        });
        if (result?.dispatched !== true || Object.keys(result).length !== 1)
          throw Error(stale);
        return { dispatched: true };
      }
      if (action?.kind === "point") {
        const { kind, x, y } = action;
        if (
          !previous?.shot ||
          Object.keys(action).length !== 3 ||
          ![x, y].every((v) => Number.isInteger(v) && v >= 0 && v < 1000)
        )
          throw Error(unsafe);
        const result = await execute(signal, previous.title, {
          action: { kind, x, y },
          expected: previous.shot,
          visual: true,
        });
        if (result.dispatched !== true) throw Error(unavailable);
        return { dispatched: true };
      }
      const node = previous?.nodes.find((n) => n.id === action?.id);
      if (!node) throw Error(stale);
      if (
        browserClick &&
        (!["Button", "Hyperlink"].includes(node.role) ||
          !boxFor(node.rect, previous.bounds))
      )
        throw Error(unsafe);
      if (requireSearchButton) {
        const submit = (n) =>
          n.role === "Button" && /^(?:搜索|search)$/i.test(n.name.trim());
        if (
          !submit(node) ||
          previous.nodes.some((n) => n !== node && submit(n))
        )
          throw Error(unsafe);
      }
      if (
        shellId &&
        action.kind === "type" &&
        searchNames.includes(node.name.trim().toLowerCase())
      )
        throw Error(unsafe);
      const result = await execute(signal, previous.title, {
        action: invokeOnly ? { kind: "invokeOnly" } : instruction(node, action),
        expected: node,
        form,
        ribbon: previous.ribbon,
        preferredName: previous.preferredName,
        requireUniqueLink,
        requireSearchButton,
      });
      if (result.dispatched !== true) throw Error(unavailable);
      if (result.foregroundChanged === true) {
        if (!invokeOnly) throw Error(stale);
        return { dispatched: true, foregroundChanged: true };
      }
      return { dispatched: true };
    },
  };
}
