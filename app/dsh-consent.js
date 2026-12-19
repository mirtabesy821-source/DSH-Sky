const { visible } = require("./controls/question");

function createConsent(showMessageBox, chinese) {
  let busy = false;
  return async (request, signal) => {
    if (busy || signal?.aborted) return false;
    const app = request?.kind === "app";
    if (!app && request?.kind !== "task") return false;
    // Never hide part of an approval behind a cropped or reordered label.
    const text = app ? request.name : request.text;
    if (
      typeof text !== "string" ||
      text.length > (app ? 120 : 500) ||
      !text.trim() ||
      !text.isWellFormed() ||
      visible(text) !== text
    )
      return false;
    const [message, warning] = app
      ? chinese
        ? [
            "允许 DeepSeek Harness 操作此应用？",
            "仅限本次会话。它可以查看并操作下面的应用，按 Esc 停止。",
          ]
        : [
            "Allow DeepSeek Harness access?",
            "It can view and control the app below for this session only. Press Esc to stop.",
          ]
      : chinese
        ? [
            "让 DeepSeek Harness 执行这次任务？",
            "仅限本次任务。它可以读取应用画面并发送给 DeepSeek 模型，点击和输入时不会逐步确认。按 Esc 停止。",
          ]
        : [
            "Let DeepSeek Harness run this task?",
            "For this task only, it can send app screenshots to the DeepSeek model and click and type without asking at each step. Press Esc to stop.",
          ];
    const dialog = new AbortController();
    const stopped = Promise.withResolvers();
    const cancel = () => {
      stopped.resolve();
      dialog.abort();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 45_000);
    busy = true;
    try {
      const shown = showMessageBox({
        signal: dialog.signal,
        type: "warning",
        title: "Opensky",
        buttons: chinese ? ["取消", "允许"] : ["Cancel", "Allow"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message,
        detail: warning + "\n\n“" + text + "”",
      });
      const result = await Promise.race([shown, stopped.promise]);
      return !dialog.signal.aborted && result?.response === 1;
    } catch {
      if (dialog.signal.aborted) return false;
      throw Error(
        chinese
          ? "无法显示授权窗口。已拒绝访问。"
          : "Could not show the permission dialog. Access denied.",
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      busy = false;
    }
  };
}

module.exports = { createConsent };
