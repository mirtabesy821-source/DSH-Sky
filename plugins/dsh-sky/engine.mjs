const click =
  /^(?:请)?(?:帮我)?(?:点击|单击|点)(?:一下)?(?:刚才|这个|那个|刚刚)?(?:的)?(?:第?([123一二三])个?)?(?:标注|标记|指示框|方框|这里|它)(?:位置|处)?[。！!]?$/u;
export function clickIndex(text) {
  const match = click.exec(text.trim().replace(/\s/g, ""));
  if (!match) return null;
  const digit = match[1];
  return !digit
    ? -1
    : "一二三".includes(digit)
      ? "一二三".indexOf(digit)
      : Number(digit) - 1;
}
export function createEngine(
  scope,
  { parseLaunch, launch, resolveModel, infer, appGrants },
) {
  let history = [],
    route,
    epoch = 0;
  function clear() {
    history = [];
    route = null;
    epoch++;
  }
  async function ask({
    text,
    signal,
    screen,
    frames,
    seq,
    confirm,
    onText,
    readOnly = false,
    deepSeekOnly = false,
  }) {
    signal.throwIfAborted();
    if (
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 2000 ||
      /[\u0000\u202a-\u202e\u2066-\u2069]/u.test(text)
    )
      throw Error("请输入 1 到 2000 个字符。");
    text = text.trim();
    const original = epoch;
    const check = () => {
      signal.throwIfAborted();
      if (original !== epoch)
        throw new DOMException("本次操作已结束。", "AbortError");
    };
    // Only an explicit user utterance enters the action dispatcher. Never
    // feed OCR, model output or conversation history into it.
    if (!readOnly) {
      const position = clickIndex(text);
      if (position !== null) {
        if (!screen)
          return "先在「边看边聊」里请我标出目标，再说「点击标注」。";
        return screen.click(position, confirm, signal);
      }
      const intent = parseLaunch(text);
      if (intent) {
        if (screen) return "请先结束窗口共享，再打开其他应用。";
        if (appGrants)
          return launch(scope, intent, signal, undefined, {
            appGrants,
            confirm: async (prompt, options) => {
              const approved = await confirm(prompt, options);
              check();
              return approved;
            },
          });
        const ok = await confirm(
          "仅打开" + intent.label + "，不输入内容。允许本次操作吗？",
        );
        check();
        if (!ok) return "已取消打开" + intent.label + "。";
        return launch(scope, intent, signal);
      }
    }
    const model = screen?.model ?? (await resolveModel(scope, signal));
    check();
    if (!model?.model || !model.provider)
      throw Error("未找到可用的 Harness 默认模型。");
    if (
      deepSeekOnly &&
      !["deepseek-account", "deepseek-official"].includes(model.provider)
    )
      throw Error("语音操控仅支持 DeepSeek 账号或官方 API 模型。");
    const identity = JSON.stringify([model.provider, model.model, !!screen]);
    if (route !== identity) {
      history = [];
      route = identity;
    }
    const answer = await infer(scope, {
      model,
      text,
      signal,
      history: history.slice(),
      frames: screen ? frames : [],
      onText: (delta) => {
        if (!signal.aborted && original === epoch && typeof delta === "string")
          onText?.(delta);
      },
    });
    check();
    if (typeof answer !== "string" || !answer.trim())
      throw Error("没有收到有效回答。");
    screen?.remember(seq, answer);
    history = [
      ...history,
      { role: "user", text },
      { role: "assistant", text: answer.slice(0, 4000).toWellFormed() },
    ].slice(-12);
    return answer;
  }
  return { ask, clear };
}
