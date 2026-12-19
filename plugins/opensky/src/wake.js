// The Desktop shell forwards this relative URL to its authenticated host.
// No open port, localhost address, microphone data or user text is needed.
function connectWake(onAction, browser = globalThis) {
  const allowed =
    browser.location?.protocol === "dsh-app:" &&
    browser.location.hostname === "app";
  const listeners = new Set();
  const life = new AbortController();
  let state = allowed ? "starting" : "unsupported";
  let cursor = "";
  let retry;
  function publish(next) {
    if (state === next) return;
    state = next;
    for (const listener of listeners) listener();
  }
  async function request(method, headers, timeout) {
    const signal = AbortSignal.any([life.signal, AbortSignal.timeout(timeout)]);
    const r = await browser.fetch("/opensky/v2/wake", {
      method,
      headers,
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
    });
    if (!r.ok) throw Error("无法连接全局快捷键服务。");
    const data = await r.json();
    signal.throwIfAborted();
    if (
      typeof data.cursor !== "string" ||
      !data.cursor ||
      !["starting", "ready", "conflict", "unsupported"].includes(data.state)
    )
      throw Error("全局快捷键服务响应无效。");
    return data;
  }
  async function poll() {
    try {
      while (!life.signal.aborted) {
        const data = await request("GET", { "x-opensky-since": cursor }, 11000);
        const changed = cursor !== "" && cursor !== data.cursor;
        cursor = data.cursor;
        publish(data.state);
        if (changed && ["stop", "suspend", "wake"].includes(data.action))
          onAction(data.action);
        if (["conflict", "unsupported"].includes(state)) return;
      }
    } catch {
      if (life.signal.aborted) return;
      cursor = "";
      publish("offline");
      onAction("suspend");
      retry = setTimeout(poll, 5000);
    }
  }
  if (allowed) void poll();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
    async status(value) {
      if (state !== "ready")
        throw Error("浮条不可用，请回到 Harness 使用单次语音。");
      try {
        const data = await request("POST", { "x-opensky-state": value }, 3500);
        if (data.state !== "ready") throw Error("浮条未就绪。");
      } catch {
        throw Error("无法确认桌面浮条状态，已停止连续对话。");
      }
    },
    dispose() {
      life.abort();
      clearTimeout(retry);
      listeners.clear();
    },
  };
}
module.exports = { connectWake };
