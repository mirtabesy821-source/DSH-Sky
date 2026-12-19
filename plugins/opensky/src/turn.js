const stopped = () => new DOMException("已停止等待或朗读。", "AbortError");
const lost = "未能确认本轮回复，请查看当前对话。";
const offline = "无法读取 Harness 会话，请检查连接和当前对话。";
const uncertain = "未能确认停止，请核对当前任务和排队指令。";
const wrongTurn = "插话未能关联原任务，请核对当前对话和队列。";
const owners = new WeakMap();

// A session-wide cancel has no turn parameter. Verify the latest durable
// user input and the open boundary again immediately before dispatching it.
function stillOpen(binding, owner) {
  if (!owner) return false;
  const { entries } = binding.eventSource.getSnapshot();
  let latest;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].type !== "event") continue;
    const { type, data } = entries[i].event;
    if (type === "turn/end") return false;
    if (type === "turn/start")
      return data.turn === owner.turn && latest === owner.requestId;
    if (type === "user/message" && data.source?.kind === "user")
      latest ??= data.source.rpcId ?? "";
  }
  return false;
}

async function stopOwned(binding, requestId, owner, current) {
  // Capture the owner before the UI aborts microphone and observer together.
  // Never reuse their signal for explicit stop requests.
  const { session } = binding;
  function state() {
    const snapshot = current ? current() : session.getSnapshot();
    if (
      snapshot.openState !== "open" ||
      snapshot.removed ||
      snapshot.subagent ||
      (binding.sessionId && snapshot.sessionId !== binding.sessionId)
    )
      throw Error(uncertain);
    return snapshot;
  }
  try {
    state();
    const inbox = session.projections.faceOf("inbox").getSnapshot();
    const pending = [...inbox["next-step"], ...inbox["next-turn"]].filter(
      (m) => m.source?.kind === "user" && m.source.rpcId === requestId,
    );
    if (pending.length > 1) throw Error(uncertain);
    const item = pending[0];
    // Host cancellation keeps the inbox intact. Delete only this request,
    // using the exact message id, never its position or a text comparison.
    if (item) {
      if (typeof item.id !== "string" || !item.id) throw Error(uncertain);
      const result = await session.updateQueue(item.id, { kind: "remove" });
      if (!result.ok || !result.value?.accepted) throw Error(uncertain);
      if (!owner) return;
    }
    if (!state().running || !stillOpen(binding, owner)) throw Error(uncertain);
    const result = await session.cancel();
    if (
      !result.ok ||
      !result.value?.accepted ||
      (!item && owner.requestId !== requestId)
    )
      throw Error(uncertain);
  } catch {
    throw Error(uncertain);
  }
}

function turnError(reason) {
  if (reason?.kind === "aborted") return "本轮已被中断。";
  if (reason?.kind === "blocked") return "Harness 已阻止本轮操作，请检查权限。";
  if (reason?.kind === "max-tokens")
    return "回复达到长度限制，请查看当前对话。";
  if (reason?.error?.code === "ACCOUNT_SIGN_IN_REQUIRED")
    return "请先在 Harness 中登录 DeepSeek。";
  return "Harness 未完成本轮请求，请检查网络和会话中的错误提示。";
}

// A receipt can arrive after every event in a short turn. Subscribe before
// prompt() and match only the durable user message bearing this request id.
function watchTurn(binding, requestId, signal, active, current) {
  const inherited = active && owners.get(active);
  if (active && (inherited?.binding !== binding || !active.owns()))
    throw Error("原任务已变化，未发送插话，请核对当前对话。");
  const { promise: done, resolve, reject } = Promise.withResolvers();
  // A failed prompt can dispose this tracker without ever awaiting done.
  done.catch(() => {});
  const source = binding?.eventSource;
  const session = binding?.session;
  const unsubscribe = [];
  let finished = false;
  let timer;
  let turn;
  let admission;
  let answer;
  let lastRevision;
  let previousError;
  let completed;
  let stopping;
  const tracker = {
    done,
    dispose,
    turnNumber() {
      if (finished || stopping || completed !== undefined) return;
      const owner = owners.get(tracker);
      try {
        if (stillOpen(binding, owner)) return owner.turn;
      } catch {
        throw Error(offline);
      }
    },
    owns() {
      return tracker.turnNumber() !== undefined;
    },
    stop() {
      if (stopping) return stopping;
      if (finished || completed !== undefined)
        return Promise.reject(Error(uncertain));
      stopping = stopOwned(binding, requestId, owners.get(tracker), current);
      return stopping;
    },
  };
  if (inherited) owners.set(tracker, inherited);

  function settle(error, text) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", dispose);
    for (const off of unsubscribe.splice(0)) {
      try {
        off();
      } catch {
        error ??= Error("会话监听未能正常关闭，请重新打开面板。");
      }
    }
    if (error) reject(error);
    else resolve({ text });
  }

  function dispose() {
    settle(stopped());
  }

  function checkSession() {
    if (finished || !session) return;
    try {
      const state = session.getSnapshot();
      if (
        state.removed ||
        (binding.sessionId && state.sessionId !== binding.sessionId) ||
        state.openState === "cold"
      )
        return settle(Error("会话已关闭或切换，请在当前会话重试。"));
      if (state.openState === "error") return settle(Error(offline));
      if (state.lastAgentError && state.lastAgentError !== previousError)
        return settle(Error(turnError()));
      previousError = state.lastAgentError;
      // turn/end and the running flag arrive on separate subscriptions.
      if (
        completed !== undefined &&
        state.running === false &&
        state.openState === "open"
      )
        settle(null, answer);
    } catch {
      settle(Error(offline));
    }
  }

  function scan() {
    if (finished) return;
    try {
      const snapshot = source.getSnapshot();
      const change = snapshot.change;
      const next =
        lastRevision !== undefined && snapshot.revision === lastRevision + 1;
      lastRevision = snapshot.revision;
      // Streaming chunks are transient. A settle or reconnect may insert a
      // durable event before an existing sequence, so rescan the ordered window.
      if (
        next &&
        change?.kind === "append" &&
        change.entries.every((e) => e.type === "transient")
      )
        return;
      let open;
      let queued;
      let claimed;
      for (const entry of snapshot.entries) {
        if (entry.type !== "event") continue;
        const { type, data, seq, surfaceOp } = entry.event;
        if (type === "turn/start") {
          if (seq > completed)
            return settle(Error("会话已开始其他任务，请核对当前对话。"));
          if (inherited && seq > inherited.seq && data.turn !== inherited.turn)
            return settle(Error(wrongTurn));
          open = data.turn;
        }
        if (type === "agent/inbox/spliced") {
          // Pre-step errors can close a claimed turn before user/message.
          const { target, start, removedCount = 0, inserted } = data;
          if (queued?.target === target && queued.index >= start) {
            if (queued.index < start + removedCount) {
              if (data.outcome === "canceled")
                return settle(Error("本轮指令已从队列移除。"));
              claimed = open;
              queued = undefined;
            } else queued.index += inserted.length - removedCount;
          }
          const i = inserted.findIndex((m) => m.source?.rpcId === requestId);
          if (i >= 0) queued = { target, index: start + i };
        }
        if (type === "user/message" && data.source?.kind === "user") {
          if (data.source.rpcId === requestId) {
            if (
              !Number.isSafeInteger(seq) ||
              !Number.isSafeInteger(open ?? turn) ||
              (open ?? turn) < 0
            )
              return settle(Error(lost));
            if (turn !== undefined && (open ?? turn) !== turn)
              return settle(Error(lost));
            turn = open ?? turn;
            admission = seq;
            if (inherited && turn !== inherited.turn)
              return settle(Error(wrongTurn));
            owners.set(tracker, { binding, turn, requestId, seq });
          } else if (
            inherited &&
            seq > inherited.seq &&
            open === inherited.turn
          ) {
            return settle(Error("本轮收到其他指令，已暂停连续对话。"));
          } else if (seq > admission && open === turn) {
            return settle(Error("本轮收到其他指令，已暂停连续对话。"));
          }
        }
        if (type === "turn/end") {
          open = undefined;
          if (inherited && data.turn === inherited.turn && turn === undefined)
            return settle(Error(wrongTurn));
          if (data.turn === claimed && turn === undefined)
            return settle(
              Error(
                data.reason?.kind === "completed"
                  ? lost
                  : turnError(data.reason),
              ),
            );
        }
        if (turn === undefined || data?.turn !== turn || !(seq > admission))
          continue;
        if (type === "assistant/message" && surfaceOp === "append") {
          const blocks = data.message?.content;
          answer =
            !data.interrupted &&
            Array.isArray(blocks) &&
            !blocks.some((b) => b.type === "tool-call")
              ? blocks
                  .filter(
                    (b) => b.type === "text" && typeof b.text === "string",
                  )
                  .map((b) => b.text)
                  .join("")
                  .trim()
              : "";
        }
        if (type === "turn/end") {
          if (data.reason?.kind !== "completed")
            return settle(Error(turnError(data.reason)));
          if (!answer)
            return settle(Error("本轮没有完整的文字回复，请查看当前对话。"));
          completed = seq;
        }
      }
      if (completed !== undefined) {
        if (session) checkSession();
        else settle(null, answer);
      }
    } catch {
      settle(Error(offline));
    }
  }

  function listen(store, callback) {
    const off = store.subscribe(callback);
    if (finished) off();
    else unsubscribe.push(off);
  }

  try {
    if (signal?.aborted) dispose();
    else if (!source || typeof requestId !== "string" || !requestId)
      settle(Error(lost));
    else {
      signal?.addEventListener("abort", dispose, { once: true });
      timer = setTimeout(
        () =>
          settle(Error("等待回复超过 3 分钟，请查看 Harness，避免重复发送。")),
        180000,
      );
      previousError = session?.getSnapshot().lastAgentError;
      listen(source, scan);
      if (!finished && session) listen(session, checkSession);
      checkSession();
      scan();
    }
  } catch {
    settle(Error(offline));
  }
  return tracker;
}

// SpeechSynthesis controls a shared queue. Never interrupt existing playback
// or use the device's default voice when a local Chinese voice is unavailable.
function readReply(text, signal, browser = globalThis) {
  return new Promise((resolve, reject) => {
    const missing = "未找到本机中文语音，请安装中文语音包或关闭朗读。";
    const failure = "本机朗读失败，请检查系统语音设置。";
    let synth, Utterance;
    let utterance;
    let speaking = false;
    let finished = false;
    let timer;
    function finish(error, cancel = false) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      try {
        synth?.removeEventListener?.("voiceschanged", start);
        if (utterance) utterance.onend = utterance.onerror = null;
        // cancel() clears the entire queue. Leave a second queued voice alone.
        if (cancel && speaking && !(synth.speaking && synth.pending))
          synth.cancel();
      } catch {
        error = Error("未能正常停止本机朗读，请检查系统语音设置。");
      }
      if (error) reject(error);
      else resolve();
    }
    function abort() {
      finish(stopped(), true);
    }
    function start() {
      if (finished || utterance) return;
      try {
        if (synth.speaking || synth.pending || synth.paused)
          return finish(Error("已有语音正在播放，请稍后重试。"));
        const voices = synth.getVoices();
        if (!voices.length) return;
        const local = voices.filter(
          (v) => v.localService === true && /^zh(?:[-_]|$)/i.test(v.lang),
        );
        const voice =
          local.find((v) => /^zh[-_](CN|Hans)(?:[-_]|$)/i.test(v.lang)) ??
          local[0];
        if (!voice) return finish(Error(missing));
        clearTimeout(timer);
        const chars = Array.from(text.trim().slice(0, 722));
        const message =
          chars.length > 360
            ? chars.slice(0, 360).join("") + "。后续内容请查看文字。"
            : chars.join("");
        utterance = new Utterance(message);
        utterance.voice = voice;
        utterance.lang = voice.lang;
        utterance.onerror = () => finish(Error(failure));
        utterance.onend = () => {
          speaking = false;
          clearTimeout(timer);
          timer = setTimeout(() => finish(), 350);
        };
        timer = setTimeout(
          () => finish(Error("本机朗读超时，请检查语音设置。"), true),
          120000,
        );
        speaking = true;
        synth.speak(utterance);
      } catch {
        finish(Error(failure));
      }
    }
    if (signal?.aborted) return abort();
    if (typeof text !== "string" || !text.trim())
      return finish(Error("没有可朗读的文字。"));
    try {
      synth = browser.speechSynthesis;
      Utterance = browser.SpeechSynthesisUtterance;
      if (!synth || typeof Utterance !== "function")
        return finish(Error(missing));
      signal?.addEventListener("abort", abort, { once: true });
      synth.addEventListener?.("voiceschanged", start);
      timer = setTimeout(() => finish(Error(missing)), 2000);
      start();
    } catch {
      finish(Error(failure));
    }
  });
}

module.exports = { watchTurn, readReply };
