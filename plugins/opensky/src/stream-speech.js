function createReader({ speak, signal, onSpeaking, onError }) {
  const own = new AbortController();
  const cancel = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
  let pending = "",
    spoken = "";
  let remaining = 360,
    length = 0;
  let tail = Promise.resolve();
  let failure;
  async function play(text) {
    if (cancel.aborted) return;
    try {
      await onSpeaking?.(true);
      if (cancel.aborted) return;
      spoken += text;
      await speak(text, cancel);
    } finally {
      await onSpeaking?.(false);
    }
  }
  // A speaker can fail before the model finishes. Surface that immediately
  // and retain the error for finish() without rejecting an unattended queue.
  async function fail(error) {
    if (cancel.aborted && error?.name === "AbortError") return;
    stop();
    failure = error ?? Error("本机朗读失败，请检查系统语音设置。");
    try {
      await onError?.(failure);
    } catch (callbackError) {
      failure = callbackError;
    }
  }
  function flush() {
    const text = pending.trim();
    pending = "";
    length = 0;
    if (!text || /^\p{P}+$/u.test(text)) return;
    tail = tail.then(async () => {
      const previous = spoken;
      try {
        await play(text);
      } catch (error) {
        if (!cancel.aborted) spoken = previous;
        await fail(error);
      }
    });
  }
  function append(char) {
    if (!remaining || (!length && !char.trim())) return;
    pending += char;
    remaining--;
    length++;
    if (
      !remaining ||
      length >= 40 ||
      /[。！？!?；;\n]/u.test(char) ||
      (char === "." && !/\d\.$/.test(pending)) ||
      (length >= 12 && /[，,：:]/u.test(char))
    )
      flush();
  }
  // Reserve double brackets for screen coordinates. A marker may span
  // several chunks; even a truncated marker must never reach the speaker.
  let marker = false,
    bracket = false,
    carry = "";
  function push(delta) {
    if (cancel.aborted || !remaining) return;
    if (typeof delta !== "string") throw TypeError("朗读内容必须是文字。");
    const input = carry + delta;
    carry = /[\ud800-\udbff]$/u.test(input) ? input.at(-1) : "";
    for (const char of input
      .slice(0, input.length - carry.length)
      .toWellFormed()) {
      if (!remaining) return;
      if (char === (marker ? "]" : "[")) {
        if (bracket) marker = !marker;
        bracket = !bracket;
        continue;
      }
      if (bracket && !marker) append("[");
      bracket = false;
      if (!marker) append(char);
    }
  }
  async function finish() {
    remaining = 0;
    flush();
    await tail;
    if (failure) throw failure;
  }
  function stop() {
    pending = "";
    own.abort();
  }
  return { push, finish, stop, spoken: () => spoken };
}

module.exports = { createReader };
