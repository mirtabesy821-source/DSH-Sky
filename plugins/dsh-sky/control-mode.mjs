// The owner settings route selects a mode. Only a physical application
// review can bind that mode to the verified executable.
const names = { auto: "自动审查", full: "全部权限", manual: "无授权" };
export function isControlMode(value) {
  return typeof value === "string" && Object.hasOwn(names, value);
}
const changed = "电脑操作权限已变化，请重新发起任务。";
const invalid = "无法核实本次操作的授权范围，已停止。";
export function blockedAction() {
  return Object.assign(
    Error("自动审查已拦截高风险或无法确认安全的操作，未执行这一步。"),
    { code: "DSH_SKY_TASK_BLOCKED" },
  );
}
export function controlPolicy(grants) {
  // Only desktop profiles with a native grant store can issue reusable
  // authority. A task without a store retains its own individual prompts.
  if (!grants?.controlMode) return;
  const mode = grants.controlMode();
  if (!isControlMode(mode)) throw Error(invalid);
  const manual = mode === "manual";
  function check() {
    if (grants.controlMode() !== mode) throw Error(changed);
  }
  function allowed(identity) {
    check();
    return !manual && grants.allowsControl(identity, mode) === true;
  }
  function verify(identity) {
    check();
    if (
      !identity ||
      (manual
        ? grants.identify(identity.path).id !== identity.id
        : !allowed(identity))
    )
      throw Error(changed);
  }
  function remember(identity) {
    check();
    if (!manual) grants.rememberControl(identity, mode);
    verify(identity);
  }
  function prompt(app, action, visual = false) {
    const lead = names[mode] + " · 「" + app + "」" + action + "。";
    const data = "任务和控件名可发给 DeepSeek，可能计费。";
    const scope = manual
      ? "仅本次允许读取控件，每步操作单独确认，不记住授权。"
      : mode === "full"
        ? "记住此程序所有窗口的全部权限。以后启动、点击、输入、拖动及发送、删除等高风险操作均不再确认。任务、控件和按需截图可发给 DeepSeek，可能缓存、计费。可在设置撤销。"
        : "记住此程序所有窗口的启动和操作权限。低风险动作自动执行，高风险或不明确的动作拦截。设置中可撤销。";
    const message =
      lead +
      scope +
      (mode === "full" ? "" : data) +
      (visual ? "本次可选画面，截图可能重复上传和缓存。" : "");
    if (message.length > 165) throw Error("无法完整显示授权范围，请缩短任务。");
    return message;
  }
  function inspect(review, action) {
    if (
      !review ||
      !["low", "high", "unknown"].includes(review.risk) ||
      !["click", "scroll", "type", "point"].includes(review.kind) ||
      (action && action.kind !== review.kind) ||
      typeof review.label !== "string" ||
      !review.label.trim() ||
      review.label.length > 48 ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(review.label)
    )
      throw Error(invalid);
    if (mode === "auto" && review.risk !== "low") throw blockedAction();
  }
  return { mode, manual, check, allowed, verify, remember, prompt, inspect };
}

// Rust sends the original confirmation text for sensitive steps. This is
// only for actions that otherwise have no prompt, e.g. ordinary navigation.
export function stepPrompt({ review, action }) {
  const { label } = review;
  let text;
  switch (action.kind) {
    case "click":
      text = "点击「" + label + "」";
      break;
    case "scroll":
      text =
        "在「" +
        label +
        "」向" +
        (action.lines < 0 ? "下" : "上") +
        "滚动 " +
        Math.abs(action.lines) +
        " 格";
      break;
    case "type":
      text = "在「" + label + "」填入「" + action.text + "」";
      break;
    default:
      throw Error(invalid);
  }
  const message = "仅这一步，允许" + text + "？";
  if (message.length > 90 || /[\p{C}\p{Zl}\p{Zp}]/u.test(message))
    throw Error(invalid);
  return message;
}
