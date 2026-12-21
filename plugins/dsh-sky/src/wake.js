// The authenticated DSH desktop proxy carries only DSH-Sky events.
// Never reconnect by replaying a capture request after losing the renderer.
function connectWake(
  onAction,
  browser = globalThis,
  onConsent,
  onApps,
  onControlMode,
) {
  const allowed =
    browser.location?.protocol === "dsh-app:" &&
    browser.location.hostname === "app";
  const life = new AbortController();
  let state = allowed ? "starting" : "unsupported",
    cursor = "",
    modeRevision = 0,
    retry;
  async function request(method, headers, timeout, body, external) {
    const signal = AbortSignal.any([
      life.signal,
      ...(timeout === null ? [] : [AbortSignal.timeout(timeout)]),
      ...(external ? [external] : []),
    ]);
    const response = await browser.fetch("/dsh-sky/v4/wake", {
      method,
      headers,
      body,
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
    });
    const data = await response.json();
    signal.throwIfAborted();
    if (!response.ok)
      throw Error(data.message || "后台操作已结束或无法连接，请重新打开浮窗。");
    if (!["starting", "ready", "conflict", "unsupported"].includes(data.state))
      throw Error("后台服务响应无效。");
    return data;
  }
  async function poll() {
    try {
      while (!life.signal.aborted) {
        const revision = modeRevision;
        const data = await request("GET", { "x-dsh-sky-since": cursor }, 11000);
        if (typeof data.cursor !== "string" || !data.cursor)
          throw Error("后台事件无效。");
        const changed = cursor !== "" && cursor !== data.cursor;
        cursor = data.cursor;
        state = data.state;
        if (data.consent) onConsent?.(data.consent);
        if (data.apps !== undefined) onApps?.(data.apps);
        // A long poll opened before a settings change may return its old mode.
        if (revision === modeRevision) onControlMode?.(data.controlMode);
        if (changed && data.action !== "none") onAction(data);
        if (state === "conflict" || state === "unsupported") return;
      }
    } catch {
      if (life.signal.aborted) return;
      cursor = "";
      state = "offline";
      onControlMode?.(null);
      onAction({ action: "suspend" });
      retry = setTimeout(poll, 3500);
    }
  }
  if (allowed) void poll();
  else onControlMode?.(null);
  return {
    getSnapshot: () => state,
    async post(method, event = {}, opts = {}) {
      if (
        state !== "ready" &&
        !(["revoke", "revokeApp", "setControlMode"].includes(method) && allowed)
      )
        throw Error(
          state === "conflict"
            ? "Ctrl + Alt + J 已被占用。"
            : "后台服务未就绪，请在 Windows 桌面版检查插件。",
        );
      const headers = { "x-dsh-sky-method": method };
      for (const key of [
        "id",
        "job",
        "voice",
        "mode",
        "provider",
        "language",
        "intent",
        "state",
        "level",
      ]) {
        const value = (key === "id" || key === "job" ? event : opts)[key];
        if (value !== undefined) headers["x-dsh-sky-" + key] = value;
      }
      let body;
      if (opts.data) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(opts.data);
      }
      // A single desktop task has a host-side inactivity limit. Keep its
      // POST tied to cancellation and the connection, even on long tasks.
      const response = request(
        "POST",
        headers,
        method === "level" || method === "voiceNotice"
          ? 350
          : method === "control"
            ? null
            : method === "ask"
              ? 155000
              : ["voiceTurn", "voiceView", "voiceRelease"].includes(method)
                ? 605000
                : 5000,
        body,
        opts.signal,
      );
      if (method !== "setControlMode") return response;
      try {
        return await response;
      } finally {
        modeRevision++;
      }
    },
    dispose() {
      life.abort();
      clearTimeout(retry);
    },
  };
}
module.exports = { connectWake };
