// Acoustic cancellation is imperfect. Before automatic submission, hold back
// recognizer output that repeats the reply, including a short mixed-in prefix.
function possibleEcho(message, text) {
  const clean = (value) =>
    value
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, "");
  const spoken = clean(message);
  const heard = clean(text);
  if (!heard || spoken.includes(heard)) return true;
  let matches = 0;
  for (let i = 0; i + 1 < heard.length; i++) {
    if (i + 5 <= heard.length && spoken.includes(heard.slice(i, i + 5)))
      return true;
    if (spoken.includes(heard.slice(i, i + 2))) matches++;
  }
  return heard.length >= 3 && matches * 3 >= (heard.length - 1) * 2;
}

function stopPhrase(text) {
  return /^(?:停一下|先别点|停|停止|暂停一下|暂停|结束|退出)(?:连续)?(?:语音)?(?:对话|收音|录音|任务|共享)?[。！？.!?]*$/u.test(
    text.replace(/\s/g, ""),
  );
}

// Capture is sequential with inference. Only local readback may overlap
// the next recording, and only while duplex is explicitly enabled.
async function converse({
  bridge,
  provider,
  signal,
  capture,
  speak,
  duplex = false,
  indicator,
  stage,
  check,
  draft,
  reply,
  notice,
}) {
  const pinned = { ...provider };
  function verify() {
    signal.throwIfAborted();
    check?.();
    signal.throwIfAborted();
  }
  async function set(value) {
    verify();
    await indicator?.(value);
    verify();
    stage?.(value);
    signal.throwIfAborted();
  }
  async function selected() {
    verify();
    const now = await bridge.voice(signal);
    verify();
    if (
      !now ||
      !pinned.id ||
      now.id !== pinned.id ||
      now.cloud !== pinned.cloud ||
      now.language !== pinned.language
    )
      throw Error("转写设置已改变，请核对后重新开始。");
    return now;
  }
  async function transcribe(clip) {
    await set("transcribing");
    // A recognizer can change while the microphone is open. Never upload
    // that recording to a different service, including on a duplex capture.
    await selected();
    const text = await bridge.transcribe(clip, pinned, signal, { notice });
    verify();
    if (text === null) return null;
    if (typeof text !== "string" || !text.trim())
      throw Error("没有听清，请重试。");
    return text.trim();
  }
  async function listen() {
    const now = await selected();
    await set("listening");
    const clip = await capture(signal, now.maxSeconds);
    return transcribe(clip);
  }
  async function readAndListen(message) {
    const now = await selected();
    await set("speaking");
    // Open one microphone before speaking and leave it open through the end
    // of the utterance. A barge-in cancels just the local speech synthesizer.
    const mic = new AbortController();
    const speaker = new AbortController();
    const cancel = AbortSignal.any([signal, mic.signal]);
    const ready = Promise.withResolvers();
    let playing = true;
    function heard() {
      if (playing) speaker.abort();
    }
    async function playback() {
      await ready.promise;
      cancel.throwIfAborted();
      verify();
      if (!speaker.signal.aborted) {
        try {
          await speak(message, AbortSignal.any([cancel, speaker.signal]));
        } catch (error) {
          if (!speaker.signal.aborted || error.name !== "AbortError")
            throw error;
        }
      }
      playing = false;
      cancel.throwIfAborted();
      await set("listening");
    }
    const recording = capture(cancel, now.maxSeconds, heard, {
      onReady: ready.resolve,
      playing: () => playing,
    });
    const reading = playback();
    try {
      const [clip] = await Promise.all([recording, reading]);
      verify();
      const text = await transcribe(clip);
      if (text === null) return null;
      if (
        speaker.signal.aborted &&
        !stopPhrase(text) &&
        possibleEcho(message, text)
      ) {
        draft?.(text);
        throw Error(
          "检测到可能的朗读回声，未发送文字。请戴上耳机或关闭双工打断后重试。",
        );
      }
      return text;
    } finally {
      mic.abort();
      ready.resolve();
      await Promise.allSettled([recording, reading]);
    }
  }

  let text = await listen();
  for (;;) {
    if (text === null) {
      text = await listen();
      continue;
    }
    if (stopPhrase(text)) return;
    draft?.(text);
    await set("working");
    const answer = await bridge.ask(text, signal);
    verify();
    if (typeof answer !== "string" || !answer.trim())
      throw Error("未收到有效回复，请重试。");
    draft?.("");
    reply?.(answer);
    verify();
    const last = bridge.exhausted?.();
    if (speak && duplex && !last) {
      text = await readAndListen(answer);
      continue;
    }
    if (speak) {
      await set(last ? "readback" : "speaking");
      await speak(answer, signal);
      verify();
    }
    if (last) return;
    text = await listen();
  }
}
module.exports = { converse, possibleEcho, stopPhrase };
