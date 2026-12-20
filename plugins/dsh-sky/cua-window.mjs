import { win32 } from "node:path";
import { randomUUID } from "node:crypto";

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
  // Windows omits PIDs. The host verifies HWND, PID, process creation time
  // and executable on every request. Keep fresh discovery when a provider
  // exposes an independent PID that must also be checked.
  if (!saved || checkPid) {
    const found = await cua.findApps(input.path);
    const sameProcess = (a) =>
      a.isRunning === true && (a.pid === undefined || a.pid === input.pid);
    if (found.length !== 1 || !sameProcess(found[0])) return fail("app");
    id = found[0].id;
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
    checkPid = found[0].pid !== undefined || running[0]?.pid !== undefined;
    if (saved && (saved.id !== id || !checkPid)) return fail("changed");
    if (!saved) {
      app = await cua.getApp(id);
      if (typeof app.appHandle !== "string" || !app.appHandle)
        return fail("app");
    }
  }
  const handle = saved?.handle ?? app.appHandle;
  const currentBinding = async () => {
    const matches = (await app.getWindows()).filter(
      (w) => w.title === input.title,
    );
    if (
      app.appHandle !== handle ||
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
  const window = await app.getWindow(windowId);
  if (window.windowId !== windowId) return fail("changed");
  // A prefix can neither authorize a Select nor seed a native UIA binding.
  const seed = input.native === "seed";
  const proof = seed || invokeOnly || (ribbon && !!input.action);
  const maxElements = proof ? 10000 : ribbon && input.limit ? input.limit : 600;
  const maxDepth = proof ? 100 : 28;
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
  const generic = !input.visual && !input.action && !ribbon;
  let lastTab = 0,
    tabCount = 0;
  const plainTab =
    /^(?:开始|插入|绘图|设计|布局|页面布局|引用|邮件|审阅|视图|公式|数据)$/;
  const key = (s) => s.normalize("NFKC").trim().toLowerCase();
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
  // CuaProtocol.AccessibilityText writes a quoted name *before* the optional
  // value. Do not promote values, help text or selection text to model input.
  const sensitive =
    /密码|密碼|口令|验证码|驗證碼|密钥|金鑰|私钥|令牌|卡号|信用卡|安全码|助记词|password|passcode|passwd|secret|token|api.?key|one.?time|\botp\b|\bpin\b|pin.?code|card.?number|cvv|cvc/i;
  for (const line of tree.split(/\r?\n/)) {
    const row =
      /^\s*- \[(-?\d+(?:\/-?\d+)+)\] ([A-Za-z]+)((?: (?:disabled|focused|(?:selected|expanded|valueWritable|selectionWritable)=[A-Za-z]+))*)(.*)$/.exec(
        line,
      );
    if (!row) {
      if (/^\s*- \[/.test(line)) incomplete = true;
      continue;
    }
    if (line.search(/\S/) >= 2 * (maxDepth - 1)) incomplete = true;
    const [, id, role, flags, rest] = row;
    if (seen.has(id)) return fail("changed");
    seen.add(id);
    const quoted = /^ ("(?:[^"\\]|\\.)*")/.exec(rest);
    const name = quoted ? JSON.parse(quoted[1]) : "";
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
    const node = { id, role, name, focused, typeable, scrollable, rect };
    if (
      ((role === "Button" && patterns.includes("Invoke")) ||
        (role === "TabItem" && patterns.includes("SelectionItem"))) &&
      !dangerous.test(rest) &&
      rect[0] >= binding[2] &&
      rect[1] >= binding[3] &&
      rect[0] + rect[2] <= binding[2] + binding[4] &&
      rect[1] + rect[3] <= binding[3] + binding[5]
    ) {
      if (ribbon || (role === "Button" && navigation.test(name)))
        node.navigation = true;
      if (generic && name.trim() && rect.every(Number.isSafeInteger))
        nativeIds.add(id);
    }
    if (ribbon && flags.includes("selected="))
      node.selected = flags.includes("selected=true");
    nodes.push(node);
  }
  for (const n of nodes) {
    if (
      n.navigation &&
      (((!ribbon || proof) && (incomplete || seen.size >= maxElements)) ||
        names.get(key(n.name)) !== 1)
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
    if (!node || JSON.stringify(node) !== JSON.stringify(expected))
      return fail("changed");
    // On Windows 0.3.0-rc.4, typeText, paste and scroll always send system
    // input. Use the target's UIA patterns only. No keystroke fallback.
    const action = input.action;
    let result;
    if (ribbon && (invokeOnly || action.kind === "click")) {
      if (
        node.role !== "TabItem" ||
        !node.navigation ||
        !(await window.listActions(node.id)).includes("SelectionItem.Select")
      )
        return fail("unsafe");
      if (JSON.stringify(await currentBinding()) !== JSON.stringify(binding))
        return fail("changed");
      result = await window.performAction(node.id, "SelectionItem.Select");
    } else if (invokeOnly) {
      if (
        node.role !== "Button" ||
        node.navigation !== true ||
        !(await window.listActions(node.id)).includes("Invoke.Invoke")
      )
        return fail("unsafe");
      if (JSON.stringify(await currentBinding()) !== JSON.stringify(binding))
        return fail("changed");
      result = await window.performAction(node.id, "Invoke.Invoke");
    } else if (action.kind === "click" && node.name.trim()) {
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
    if (result?.dispatched !== true) return fail("dispatch");
    if (result.foregroundChanged === true) {
      if (!invokeOnly) return fail("dispatch");
      return reply({ dispatched: true, foregroundChanged: true });
    }
    return reply({ dispatched: true });
  }
  retainApp();
  const visible = rankedNodes();
  const complete = !incomplete && seen.size < maxElements;
  return reply({
    binding,
    nodes: visible,
    ...(ribbon ? { lastTab } : {}),
    ...(generic && complete
      ? {
          nativeIds: visible
            .filter(
              (n) => nativeIds.has(n.id) && nativeNames.get(key(n.name)) === 1,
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
function nativeControls({ nativeIds, nodes, binding }) {
  if (nativeIds === undefined) return;
  if (!Array.isArray(nativeIds) || nativeIds.length > nodes.length)
    throw Error(unavailable);
  const controls = new Map();
  for (const id of nativeIds) {
    const node = nodes.find((n) => n.id === id);
    if (
      !node ||
      controls.has(id) ||
      !["Button", "TabItem"].includes(node.role) ||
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
  return view?.controls?.get(clickNode(view, action)?.id);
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

export function createCuaWindow(mcp, target) {
  const slot = "dshSkyApp_" + randomUUID();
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
    const args = JSON.stringify({
      slot,
      path,
      pid,
      title: currentTitle,
      binding,
      action,
      expected,
      visual,
      allowEmpty,
      ribbon,
      limit,
      native: afterVerify ? "verify" : seed ? "seed" : undefined,
    });
    const code = "await (" + windowProgram + ")(cua, inspect, " + args + ");";
    busy = true;
    try {
      const blocks = await mcp.run(code, signal);
      signal.throwIfAborted();
      const result = resultOf(blocks, visual && !action);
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
    async observe(
      signal,
      currentTitle = title,
      {
        visual = false,
        allowEmpty = false,
        ribbon = false,
        nativeRead,
        useNative = () => true,
      } = {},
    ) {
      pending = undefined;
      if (
        typeof visual !== "boolean" ||
        typeof allowEmpty !== "boolean" ||
        typeof ribbon !== "boolean" ||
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
          allowEmpty,
          ribbon,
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
      // The first MCP read can itself prompt for a grant. Check the
      // resulting task policy, not just the requested observation mode.
      const eligible = !visual && useNative() === true;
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
        nodes: data.nodes,
        shot: data.shot,
        ribbon,
        useNative,
        controls: eligible && !ribbon ? nativeControls(data) : undefined,
      };
      const nodes = data.nodes.map(
        ({ id, role, name, focused, typeable, scrollable, rect }) => {
          const node = { id, role, name, focused, typeable, scrollable };
          const box = visual && boxFor(rect, bounds);
          return box ? { ...node, box } : node;
        },
      );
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
      return visual ? { nodes, frame: data.frame, bounds } : { nodes };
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
      { invokeOnly = false, nativeSelect, nativeAction } = {},
    ) {
      // Consume before the first await. A timeout or an uncertain dispatch
      // must never permit retrying the same observation.
      const previous = pending;
      pending = undefined;
      if (
        typeof invokeOnly !== "boolean" ||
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
      const result = await execute(signal, previous.title, {
        action: invokeOnly ? { kind: "invokeOnly" } : instruction(node, action),
        expected: node,
        ribbon: previous.ribbon,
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
