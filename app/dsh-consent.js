const { visible } = require("./controls/question");

function createConsent(showMessageBox, tr = (s) => s) {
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
      throw Error(
        tr(
          app
            ? "Harness requested access with an invalid app name. Access denied."
            : "Use one line of visible text, up to 500 characters.",
        ),
      );
    const message = tr(
      app
        ? "Allow DeepSeek Harness access?"
        : "Let DeepSeek Harness run this task?",
    );
    const warning = tr(
      app
        ? "It can view and control the app below for this session only. Press Esc to stop."
        : "For this task only, it can send app screenshots to the DeepSeek model and click and type without asking at each step. Press Esc to stop.",
    );
    const dialog = new AbortController();
    const stopped = Promise.withResolvers();
    const cancel = () => {
      stopped.resolve();
      dialog.abort();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 24_000);
    const opened = Date.now();
    busy = true;
    try {
      const shown = showMessageBox({
        signal: dialog.signal,
        type: "warning",
        title: "DSH-Sky",
        buttons: [tr("Cancel"), tr("Allow")],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message,
        detail: warning + "\n\n“" + text + "”",
      });
      const result = await Promise.race([shown, stopped.promise]);
      const elapsed = Date.now() - opened;
      return (
        !dialog.signal.aborted &&
        result?.response === 1 &&
        elapsed >= 400 &&
        elapsed < 24_000
      );
    } catch {
      if (dialog.signal.aborted) return false;
      throw Error(tr("Could not show the permission dialog. Access denied."));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      busy = false;
    }
  };
}

module.exports = { createConsent };
