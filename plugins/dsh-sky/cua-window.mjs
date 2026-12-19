import { win32 } from "node:path";

const unavailable = "未能安全读取所选应用的窗口，请重新选择。";
const stale = "窗口或控件已变化，本次操作已停止。";
const unsafe = "目标控件不支持这项安全操作。";

// This is the complete, fixed program sent to DSH. It is self-contained.
// The only variable input is a JSON value. Neither a planner nor a control
// label can supply JavaScript, a method name, a selector or a keystroke.
async function windowProgram(cua, inspect, input) {
  const reply = (data) => inspect("DSHSKY:" + JSON.stringify(data) + ":END");
  const fail = (error) => reply({ error });
  const caps = await cua.getCapabilities();
  if (caps.sessionLocked !== false || caps.permissions?.accessibility !== true)
    return fail("locked");

  // Windows omits PIDs. The outer guard owns native HWND/PID/lifetime checks.
  // Never select by display name or launch an application that is not running.
  const found = await cua.findApps(input.path);
  const sameProcess = (a) =>
    a.isRunning === true && (a.pid === undefined || a.pid === input.pid);
  if (found.length !== 1 || !sameProcess(found[0])) return fail("app");
  const id = found[0].id;
  // An explicit executable lookup is authoritative for running state.
  // listApps can identify the very same window by its shell AUMID instead.
  if (typeof id !== "string" || !id) return fail("app");
  const running = (await cua.listApps()).filter((a) => a.id === id);
  if (
    running.length > 1 ||
    (running.length && !sameProcess(running[0])) ||
    (!running.length && id.toLowerCase() !== input.path.toLowerCase())
  )
    return fail("app");
  const app = await cua.getApp(id);
  const currentBinding = async () => {
    const matches = (await app.getWindows()).filter(
      (w) => w.title === input.title,
    );
    if (
      matches.length !== 1 ||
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
  if (!binding) return fail("changed");
  const windowId = binding[1];
  if (
    input.binding &&
    JSON.stringify(input.binding) !== JSON.stringify(binding)
  )
    return fail("changed");
  const window = await app.getWindow(windowId);
  if (window.windowId !== windowId) return fail("changed");
  const tree = await window.getAccessibilityTree({
    details: true,
    showDiff: false,
    maxElements: 600,
    maxDepth: 28,
  });
  // Reading accessibility data can take seconds. Recheck before exposing
  // an observation or acting on it, even inside a single MCP request.
  if (JSON.stringify(await currentBinding()) !== JSON.stringify(binding))
    return fail("changed");
  const seen = new Set();
  const nodes = [];
  // CuaProtocol.AccessibilityText writes a quoted name *before* the optional
  // value. Do not promote values, help text or selection text to model input.
  const sensitive =
    /密码|密碼|口令|验证码|驗證碼|密钥|金鑰|私钥|令牌|卡号|信用卡|安全码|助记词|password|passcode|passwd|secret|token|api.?key|one.?time|\botp\b|\bpin\b|pin.?code|card.?number|cvv|cvc/i;
  for (const line of tree.split(/\r?\n/)) {
    const row =
      /^\s*- \[(-?\d+(?:\/-?\d+)+)\] ([A-Za-z]+)((?: (?:disabled|focused|(?:selected|expanded|valueWritable|selectionWritable)=[A-Za-z]+))*)(.*)$/.exec(
        line,
      );
    if (!row) continue;
    const [, id, role, flags, rest] = row;
    if (seen.has(id)) return fail("changed");
    seen.add(id);
    if (id.length > 160 || flags.includes(" disabled") || sensitive.test(rest))
      continue;
    const quoted = /^ ("(?:[^"\\]|\\.)*")/.exec(rest);
    const name = quoted ? JSON.parse(quoted[1]) : "";
    if (
      name.length > 120 ||
      sensitive.test(name) ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
    )
      continue;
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
    const focused = flags.includes(" focused");
    const scrollable = patterns.includes("Scroll");
    if (!scrollable && !name.trim()) continue;
    const typeable =
      role === "Edit" &&
      focused &&
      !!name.trim() &&
      / valueWritable=true\b/i.test(flags) &&
      patterns.includes("Value") &&
      /^ = ""(?: |$)/.test(tail);
    nodes.push({ id, role, name, focused, typeable, scrollable, rect });
  }
  if (!nodes.length) return fail("empty");
  if (input.action) {
    const expected = input.expected;
    const node = nodes.find((n) => n.id === expected.id);
    if (!node || JSON.stringify(node) !== JSON.stringify(expected))
      return fail("changed");
    // On Windows 0.3.0-rc.4, typeText, paste and scroll always send system
    // input. Use the target's UIA patterns only. No keystroke fallback.
    const action = input.action;
    let result;
    if (action.kind === "click" && node.name.trim()) {
      if (
        node.role === "Button" &&
        (await window.listActions(node.id)).includes("Invoke.Invoke")
      ) {
        result = await window.performAction(node.id, "Invoke.Invoke");
      } else result = await window.click(node.id);
    } else if (action.kind === "type" && node.typeable) {
      if (!(await window.listActions(node.id)).includes("Value.SetValue"))
        return fail("unsafe");
      result = await window.performAction(
        node.id,
        "Value.SetValue",
        action.text,
      );
    } else if (action.kind === "scroll" && node.scrollable) {
      if (
        !(await window.listActions(node.id)).includes("Scroll.ScrollVertical")
      )
        return fail("unsafe");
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
    if (result?.dispatched !== true || result.foregroundChanged === true)
      return fail("dispatch");
    return reply({ dispatched: true });
  }
  if (nodes.length > 100) {
    // Preserve native reading order within each group in large documents.
    const rank = (n) =>
      n.focused
        ? 0
        : n.scrollable
          ? 1
          : /^(Text|Group|Pane|Image|Document|Window)$/.test(n.role)
            ? 3
            : 2;
    nodes.sort((a, b) => rank(a) - rank(b));
  }
  return reply({ binding, nodes: nodes.slice(0, 100) });
}

function resultOf(blocks) {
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
  if (data.error === "changed") throw Error(stale);
  if (data.error === "unsafe") throw Error(unsafe);
  if (data.error === "dispatch")
    throw Error("无法核实窗口操作，请人工检查，未重试。");
  if (data.error === "empty")
    throw Error("此窗口没有可安全使用的辅助功能控件。");
  if (data.error) throw Error(unavailable);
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

function validObservation({ binding, nodes }) {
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
    !nodes.length ||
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
        rect(n.rect) &&
        [n.focused, n.typeable, n.scrollable].every(
          (b) => typeof b === "boolean",
        ),
    ) && new Set(nodes.map((n) => n.id)).size === nodes.length
  );
}

export function createCuaWindow(mcp, target) {
  const { app, path, pid, title } = target;
  if (
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    typeof path !== "string" ||
    !/^[A-Za-z]:\\[^:*?"<>|\x00-\x1f]+\.exe$/i.test(path) ||
    win32.normalize(path) !== path ||
    win32.basename(path) !== app ||
    typeof title !== "string" ||
    !title.trim() ||
    title.length > 240
  )
    throw Error(unavailable);
  let binding,
    pending,
    busy = false;
  async function execute(signal, currentTitle, action, expected) {
    if (busy) throw Error("请等待当前窗口操作完成。");
    if (
      typeof currentTitle !== "string" ||
      !currentTitle.trim() ||
      currentTitle.length > 240 ||
      /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(currentTitle)
    )
      throw Error(unavailable);
    signal.throwIfAborted();
    const args = JSON.stringify({
      path,
      pid,
      title: currentTitle,
      binding,
      action,
      expected,
    });
    const code = "await (" + windowProgram + ")(cua, inspect, " + args + ");";
    busy = true;
    try {
      const blocks = await mcp.run(code, signal);
      signal.throwIfAborted();
      return resultOf(blocks);
    } finally {
      busy = false;
    }
  }
  return {
    async observe(signal, currentTitle = title) {
      pending = undefined;
      const data = await execute(signal, currentTitle);
      if (!validObservation(data)) throw Error(unavailable);
      binding = data.binding;
      pending = { title: currentTitle, nodes: data.nodes };
      return { nodes: data.nodes.map(({ rect, ...node }) => node) };
    },
    async act(action, signal) {
      // Consume before the first await. A timeout or an uncertain dispatch
      // must never permit retrying the same observation.
      const previous = pending;
      pending = undefined;
      const node = previous?.nodes.find((n) => n.id === action?.id);
      if (!node) throw Error(stale);
      const result = await execute(
        signal,
        previous.title,
        instruction(node, action),
        node,
      );
      if (result.dispatched !== true) throw Error(unavailable);
      return { dispatched: true };
    },
  };
}
