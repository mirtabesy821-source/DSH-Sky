// A single invocation owns one explicitly started conversation. Capture,
// submission, playback and the next capture share the same abort signal.
async function converse({
  bridge,
  provider,
  signal,
  capture,
  watch,
  speak,
  indicator,
  stage,
  check,
  draft,
  reply,
  own = () => {},
  interruptAfter = 1800,
}) {
  let active;
  function verify() {
    signal.throwIfAborted();
    check();
    return bridge.current(signal);
  }
  async function set(value) {
    verify();
    await indicator(value);
    verify();
    stage(value);
  }
  async function listen(cancel, started) {
    const now = await bridge.voice(cancel);
    cancel.throwIfAborted();
    if (
      now.id !== provider.id ||
      now.cloud !== provider.cloud ||
      now.language !== provider.language
    )
      throw Error("转写设置已改变，请核对后重新开始。");
    await set("listening");
    cancel.throwIfAborted();
    const clip = await capture(cancel, now.maxSeconds, started);
    cancel.throwIfAborted();
    started();
    await set("transcribing");
    cancel.throwIfAborted();
    const text = (await bridge.transcribe(clip, provider, cancel)).trim();
    cancel.throwIfAborted();
    verify();
    return text;
  }
  async function waitOrInterrupt() {
    const result = active.done;
    let timer;
    try {
      const early = await Promise.race([
        result,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), interruptAfter);
        }),
      ]);
      if (early) return early;
    } finally {
      clearTimeout(timer);
    }
    // Do not send a stale interruption to the next turn. If the original
    // task ends during speech, preserve the transcript for manual review.
    if (!verify().running || !active.owns()) return result;
    const mic = new AbortController();
    let heard = false;
    const next = listen(AbortSignal.any([signal, mic.signal]), () => {
      heard = true;
    });
    try {
      const outcome = await Promise.race([result, next]);
      if (typeof outcome === "string") return { interruption: outcome };
      if (heard) {
        draft(await next);
        throw Error("上一轮刚刚结束，插话已保留，请核对后再发。");
      }
      return outcome;
    } catch (error) {
      if (error.code !== "NO_SPEECH") throw error;
      await set("working");
      return result;
    } finally {
      mic.abort();
      // Wait until even a partially prepared microphone has been released.
      await Promise.allSettled([next]);
    }
  }
  try {
    if (verify().running) throw Error("请等当前任务结束再开始连续对话。");
    await bridge.desktop(signal);
    for (;;) {
      verify();
      let text;
      if (active) {
        const result = await waitOrInterrupt();
        verify();
        if (result.interruption === undefined) {
          active.dispose();
          active = undefined;
          own(null);
          reply(result.text);
          if (speak) {
            await set("speaking");
            await speak(result.text, signal);
          }
          continue;
        }
        text = result.interruption;
      } else {
        if (verify().running)
          throw Error("会话已开始其他任务，已停止连续对话。");
        text = await listen(signal, () => {});
      }
      if (
        /^(?:停止|暂停|结束|退出)(?:连续)?(?:语音)?(?:对话|收音|录音|任务)?[。！？.!?]*$/u.test(
          text,
        )
      ) {
        if (active) await active.stop();
        return;
      }
      draft(text);
      await set("sending");
      function checkTurn() {
        if (verify().running !== !!active || (active && !active.owns()))
          throw Error("任务状态已改变，已保留文字，请核对后再发。");
      }
      checkTurn();
      const next = await bridge.send(
        text,
        active ? "steer" : "queue",
        signal,
        watch,
        checkTurn,
        active,
      );
      active?.dispose();
      active = next;
      own(active);
      verify();
      draft("");
      await set("working");
    }
  } finally {
    active?.dispose();
    own(null);
  }
}
module.exports = { converse };
