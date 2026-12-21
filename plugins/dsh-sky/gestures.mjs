import { isDeepStrictEqual } from "node:util";

const unsupported = "请在当前窗口一次只指定一个受支持的手势或按键。";
const stale = "手势目标发生变化或无法唯一定位，未执行。";
const keys = new Map([
  ["上翻页", "PageUp"],
  ["下翻页", "PageDown"],
  ["向上键", "ArrowUp"],
  ["向下键", "ArrowDown"],
  ["向左键", "ArrowLeft"],
  ["向右键", "ArrowRight"],
  ["退出键", "Escape"],
  ["esc", "Escape"],
  ["制表键", "Tab"],
  ...[
    "Tab",
    "Escape",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "ArrowDown",
    "Ctrl+A",
  ].map((k) => [k.toLowerCase(), k]),
]);

// The parser sees only the current user's literal command. Screen content
// can supply the bounds of a named control, never an action or a key.
export function gestureCommand(goal) {
  const text = goal
    .trim()
    .replace(/^(?:请|帮我)\s*/u, "")
    .replace(/^(?:在)?当前窗口[，,：:\s]*/u, "")
    .replace(/[。.]$/u, "")
    .trim();
  const rawKey = /^按下\s*(.+)$/u.exec(text);
  if (rawKey) {
    const key = keys.get(rawKey[1].toLowerCase());
    if (!key) throw Error(unsupported);
    return { kind: "key", names: [], key, description: "按下 " + key };
  }
  const simple = /^(右键(?:单击|点击)?|双击|长按)\s*(.+)$/u.exec(text);
  const drag =
    /^(?:将|把)\s*(.+?)\s*(?:拖动到|拖到|拖至)\s*(.+)$/u.exec(text) ??
    /^拖动\s*(.+?)\s*(?:到|至)\s*(.+)$/u.exec(text);
  if (!simple && !drag) {
    const outside = text.replace(/「[^」]*」|“[^”]*”|"[^"]*"/gu, "…");
    if (/右键|双击|长按|按下|拖动|拖放|拖到|拖至/u.test(outside))
      throw Error(unsupported);
    return;
  }
  const kind = !simple
    ? "drag"
    : simple[1].startsWith("右键")
      ? "rightClick"
      : simple[1] === "双击"
        ? "doubleClick"
        : "hold";
  const names = (simple ? [simple[2]] : drag.slice(1)).map((raw) => {
    const name = raw.replace(/^(?:「(.+)」|“(.+)”)$/u, "$1$2");
    if (
      !/^[\p{L}\p{N}][\p{L}\p{N} _.+-]{0,23}$/u.test(name) ||
      name.trim() !== name ||
      /密码|口令|验证码|密钥|凭据|支付|付款|删除|转账|登录|安装|取消|然后|接着|再点击|右键|双击|长按|按下|拖动|拖放|拖到|拖至|不要|如何|是否|怎么|pass(?:word|code)|secret|token|pin\b|otp\b/i.test(
        name.normalize("NFKC"),
      )
    )
      throw Error(unsupported);
    return name;
  });
  if (
    new Set(names.map((n) => n.normalize("NFKC").toLowerCase())).size !==
    names.length
  )
    throw Error(unsupported);
  return {
    kind,
    names,
    description:
      kind === "drag"
        ? "拖动「" + names[0] + "」至「" + names[1] + "」"
        : { rightClick: "右键点击", doubleClick: "双击", hold: "长按半秒" }[
            kind
          ] +
          "「" +
          names[0] +
          "」",
  };
}

function center(target, rect) {
  if (
    !Array.isArray(rect) ||
    rect.length !== 4 ||
    !rect.every(Number.isSafeInteger)
  )
    throw Error(stale);
  const [x, y, w, h] = rect;
  if (
    w < 1 ||
    h < 1 ||
    x < target.x ||
    y < target.y ||
    x + w > target.x + target.width ||
    y + h > target.y + target.height
  )
    throw Error(stale);
  return { x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) };
}

export async function performGesture(
  command,
  { target, read, driver, approve, check, signal, delay, onDispatch, policy },
) {
  const { kind, names, key, description } = command;
  await check();
  const original = await read(names);
  if (
    original.length !== names.length ||
    original.some((item, i) => !item.id || item.name !== names[i]) ||
    new Set(original.map((item) => item.id)).size !== names.length
  )
    throw Error(stale);
  const points = original.map((item) => center(target, item.rect));
  const action =
    kind === "key"
      ? { kind, key }
      : { kind, from: points[0], ...(points[1] && { to: points[1] }) };
  await check();
  driver.captureFocus(target, action);
  async function recheckTargets() {
    await check();
    if (!isDeepStrictEqual(original, await read(names))) throw Error(stale);
    await check();
  }
  // A reusable grant skips only the prompt. It must not skip a fresh read
  // of either endpoint, focus capture or the driver's final hit tests.
  if (policy && !policy.manual) await recheckTargets();
  else
    for (let i = 0; i < Math.max(1, points.length); i++) {
      const label =
        kind === "drag"
          ? (i ? "核对终点，确认" : "核对起点，准备") + description
          : description;
      const prompt = "仅本次在「" + target.app + "」" + label + "？";
      if (!(await approve(prompt, points[i])))
        throw Error("已取消本次手势或按键。");
      await recheckTargets();
    }
  onDispatch?.();
  const result = await driver(target, action, {
    check,
    signal,
    delay,
    recheckTargets,
  });
  if (result?.dispatched !== true)
    throw Error("无法核实本次操作是否投递，请检查当前窗口。");
  return "已投递" + description + "，请核对应用内的实际结果。";
}
