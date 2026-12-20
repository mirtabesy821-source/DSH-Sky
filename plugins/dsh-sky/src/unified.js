// One microphone for the whole conversation. A separately granted window
// can be attached and detached without granting control of its pixels.
async function runUnified({
  job,
  unifiedAudio,
  openView,
  post,
  signal,
  media,
  provider,
  readOut,
  motion,
  check,
  verifyVoice,
  onLevel,
  notice,
  transcribe,
  reply,
  fail,
}) {
  let window,
    choosing,
    viewExpiry,
    latest = 0,
    activeQuestion;
  let statusTail = Promise.resolve();
  const stale = { superseded: true };
  function status(state) {
    statusTail = statusTail.then(async () => {
      check();
      await post("status", { state, signal });
      check();
    });
    return statusTail;
  }
  function release() {
    clearTimeout(viewExpiry);
    activeQuestion?.abort();
    choosing?.abort();
    window?.close();
    window = undefined;
    choosing = undefined;
  }
  async function onSpeech(turn) {
    latest = turn;
    // Send the edge first, before recording any further command packets.
    const pause = post("voiceEdge", { data: { turn }, signal });
    activeQuestion?.abort();
    if (choosing) {
      release();
      await Promise.all([pause, status("unified")]);
    } else await pause;
  }
  async function submit(text, turn) {
    check();
    const result = await post("voiceTurn", { data: { text, turn }, signal });
    if (turn !== latest || result.superseded) return stale;
    if (result.release) {
      release();
      await status("unified");
      if (turn !== latest) return stale;
      return post("voiceRelease", { data: { turn }, signal });
    }
    if (!result.view) return result;
    const question = (activeQuestion = new AbortController());
    const local = AbortSignal.any([signal, question.signal]);
    try {
      if (!window) {
        const opening = (choosing = new AbortController());
        const stream = await openView({
          job,
          media,
          motion,
          check,
          fail,
          signal: AbortSignal.any([signal, opening.signal]),
          indicator: (phase) =>
            status(phase === "choosing" ? "unifiedChoosing" : "unifiedSharing"),
          bridge: {
            async ask(_text, _cancel, extra) {
              // openView's batch counter is local to one share. Voice turns
              // continue monotonically across repeated window grants.
              const id = latest;
              _cancel.throwIfAborted();
              const response = await post("voiceView", {
                data: { ...extra, turn: id },
                signal,
              });
              _cancel.throwIfAborted();
              if (response.superseded)
                throw new DOMException("已打断", "AbortError");
              return response.answer;
            },
          },
        });
        if (local.aborted || opening !== choosing) {
          stream.close();
          return stale;
        }
        window = stream;
        choosing = undefined;
        viewExpiry = setTimeout(() => {
          release();
          void status("unified").catch(fail);
        }, 119000);
      }
      const answer = await window.bridge.ask(text, local);
      local.throwIfAborted();
      if (window.bridge.exhausted()) {
        release();
        await status("unified");
      }
      return { answer };
    } catch (error) {
      if (turn !== latest && local.aborted) return stale;
      throw error;
    } finally {
      if (activeQuestion === question) activeQuestion = undefined;
    }
  }
  try {
    await status("unified");
    await verifyVoice();
    await unifiedAudio({
      provider,
      signal,
      media,
      check,
      verifyVoice,
      onLevel,
      notice,
      transcribe,
      readOut,
      onSpeech,
      submit,
      reply,
    });
  } finally {
    release();
  }
}
module.exports = { runUnified };
