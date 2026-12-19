import { win32 } from "node:path";

const unavailable = "未能安全读取所选应用的窗口，请重新选择。";
const stale = "窗口或控件已变化，本次操作已停止。";
const unsafe = "目标控件不支持这项安全操作。";
const invalidFrame = "无法核实本次窗口画面，请检查截图权限和窗口状态。";

// This is the complete, fixed program sent to DSH. It is self-contained.
// The only variable input is a JSON value. Neither a planner nor a control
// label can supply JavaScript, a method name, a selector or a keystroke.
async function windowProgram(cua, inspect, input) {
  const reply = (data) => inspect("DSHSKY:" + JSON.stringify(data) + ":END");
  const fail = (error) => reply({ error });
  const caps = await cua.getCapabilities();
  if (caps.sessionLocked !== false || caps.permissions?.accessibility !== true)
    return fail("locked");
  if (
    input.visual &&
    (caps.permissions.screenRecording !== true ||
      caps.coordinateSpace !== "screenshot-pixels")
  )
    return fail("frame");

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
    const quoted = /^ ("(?:[^"\\]|\\.)*")/.exec(rest);
    const name = quoted ? JSON.parse(quoted[1]) : "";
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
    // A pixel proposal must never sidestep the approval path for a known
    // control. Inspect all rows, even those filtered or omitted from the plan.
    if (
      point &&
      (privateField ||
        interactive.test(role) ||
        patterns.some((p) =>
          ["Invoke", "Toggle", "SelectionItem", "Value"].includes(p),
        ))
    ) {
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
  if (!nodes.length && !input.allowEmpty && !input.visual) return fail("empty");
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
  return reply({ binding, nodes: rankedNodes() });
  function rankedNodes() {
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

function resultOf(blocks, expectFrame) {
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
  if (data.error === "sensitive")
    throw Error("检测到敏感输入框，未截取窗口画面。");
  if (data.error === "frame") throw Error(invalidFrame);
  if (data.error === "unsafe") throw Error(unsafe);
  if (data.error === "dispatch")
    throw Error("无法核实窗口操作，请人工检查，未重试。");
  if (data.error === "empty")
    throw Error("此窗口没有可安全使用的辅助功能控件。");
  if (data.error) throw Error(unavailable);
  // The host may append a sandbox notice, but never another result or image.
  if (
    blocks.slice(1).some((b) => b.type === "text" && b.text.includes("DSHSKY:"))
  )
    throw Error(unavailable);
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
  async function execute(
    signal,
    currentTitle,
    action,
    expected,
    visual = false,
    allowEmpty = false,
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
    const args = JSON.stringify({
      path,
      pid,
      title: currentTitle,
      binding,
      action,
      expected,
      visual,
      allowEmpty,
    });
    const code = "await (" + windowProgram + ")(cua, inspect, " + args + ");";
    busy = true;
    try {
      const blocks = await mcp.run(code, signal);
      signal.throwIfAborted();
      return resultOf(blocks, visual && !action);
    } finally {
      busy = false;
    }
  }
  return {
    async observe(
      signal,
      currentTitle = title,
      { visual = false, allowEmpty = false } = {},
    ) {
      pending = undefined;
      if (typeof visual !== "boolean" || typeof allowEmpty !== "boolean")
        throw Error(unavailable);
      const data = await execute(
        signal,
        currentTitle,
        undefined,
        undefined,
        visual,
        allowEmpty,
      );
      if (!validObservation(data, visual || allowEmpty))
        throw Error(unavailable);
      const [, , x, y, width, height] = data.binding;
      const bounds = { x, y, width, height };
      if (
        visual &&
        Math.abs(data.frame.width * height - data.frame.height * width) >
          Math.max(width, height)
      )
        throw Error(invalidFrame);
      binding = data.binding;
      pending = { title: currentTitle, nodes: data.nodes, shot: data.shot };
      const nodes = data.nodes.map(
        ({ id, role, name, focused, typeable, scrollable, rect }) => {
          const node = { id, role, name, focused, typeable, scrollable };
          const box = visual && boxFor(rect, bounds);
          return box ? { ...node, box } : node;
        },
      );
      return visual ? { nodes, frame: data.frame, bounds } : { nodes };
    },
    async act(action, signal) {
      // Consume before the first await. A timeout or an uncertain dispatch
      // must never permit retrying the same observation.
      const previous = pending;
      pending = undefined;
      if (action?.kind === "point") {
        const { kind, x, y } = action;
        if (
          !previous?.shot ||
          Object.keys(action).length !== 3 ||
          ![x, y].every((v) => Number.isInteger(v) && v >= 0 && v < 1000)
        )
          throw Error(unsafe);
        const result = await execute(
          signal,
          previous.title,
          { kind, x, y },
          previous.shot,
          true,
        );
        if (result.dispatched !== true) throw Error(unavailable);
        return { dispatched: true };
      }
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
