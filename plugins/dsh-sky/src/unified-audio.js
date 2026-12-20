// The desktop host owns action cancellation. The audio loop only pauses it
// at speech onset and sends the new instruction after the end of the segment.
function createUnifiedAudio({
  openStreamAudio,
  encodePcm,
  possibleEcho,
  readReply,
}) {
  return async function unifiedAudio({
    provider,
    signal,
    media,
    check,
    verifyVoice,
    transcribe,
    readOut,
    onSpeech,
    onLevel,
    notice,
    submit,
    reply,
    now = () => performance.now(),
  }) {
    signal.throwIfAborted();
    check();
    const limit = Math.floor(
      Math.min(provider.maxSeconds * 32000, provider.maxAudioBytes - 44) / 1024,
    );
    if (!Number.isSafeInteger(limit) || limit < 24)
      throw Error("语音操控时限过短，请检查转写服务。");

    const session = new AbortController();
    const life = session.signal;
    const done = Promise.withResolvers();
    let stream, capture, playback, recognition;
    let frames = [],
      turn = 0,
      pending = 0;
    let tailUntil = 0,
      lastSpeech = "";

    function finish(error) {
      if (life.aborted) return;
      session.abort();
      done.resolve(error);
    }
    const stop = () => finish(signal.reason);
    function current(id) {
      if (life.aborted || turn !== id) return false;
      check();
      return true;
    }
    async function speak(answer) {
      const speaker = new AbortController();
      playback = speaker;
      lastSpeech = answer;
      const cancel = AbortSignal.any([life, speaker.signal]);
      try {
        await readReply(answer, cancel, globalThis, 45);
      } catch (e) {
        if (!cancel.aborted || e.name !== "AbortError") throw e;
      } finally {
        if (playback === speaker) {
          playback = undefined;
          tailUntil = now() + 320;
        }
      }
    }
    async function dispatch(text, id) {
      // Do not serialize host work with recognition. In particular, the
      // next turn must be able to correct an action that is still pending.
      const result = await submit(text, id);
      if (!current(id) || result?.superseded === true) return;
      if (typeof result?.answer !== "string" || !result.answer.trim())
        throw Error("语音操控没有返回结果，请检查后台服务。");
      reply(result.answer);
      if (result.ended === true) return finish();
      if (readOut && current(id)) await speak(result.answer);
    }
    async function recognize({ id, paused, echo }, packets) {
      try {
        await paused;
        if (!current(id)) return;
        await verifyVoice();
        if (!current(id)) return;
        const mono = new Float32Array(packets.length * 512);
        for (const [i, frame] of packets.entries()) {
          const samples = new DataView(frame.buffer, frame.byteOffset, 1024);
          for (let j = 0; j < 512; j++)
            mono[i * 512 + j] = samples.getInt16(2 * j, true) / 32768;
        }
        const controller = (recognition = new AbortController());
        const segment = AbortSignal.any([life, controller.signal]);
        let text;
        try {
          text = await transcribe(encodePcm(mono), provider, segment, {
            notice,
            turn: id,
          });
        } catch (error) {
          if (segment.aborted) return;
          throw error;
        } finally {
          if (recognition === controller) recognition = undefined;
        }
        if (segment.aborted || text === null) return;
        await verifyVoice();
        // A correction may have arrived during cloud transcription. Never
        // execute the superseded text or join it to the new command.
        if (!current(id)) return;
        if (typeof text !== "string" || !text.trim())
          throw Error("没有听清，请重新说出指令。");
        if (echo && possibleEcho(echo, text))
          throw Error("检测到可能的回声，已停止。请戴耳机后重试。");
        void dispatch(text.trim(), id).catch(finish);
      } finally {
        pending--;
      }
    }
    function onAudio(frame) {
      if (life.aborted) return false;
      try {
        check();
        const playing = !!playback || now() < tailUntil;
        const edge = media.detect(frame, playing);
        frames.push(frame);
        if (!capture && frames.length > 10) frames.shift();
        if (edge === 1) {
          playback?.abort();
          recognition?.abort();
          // Attach a rejection handler immediately. An early failure must
          // also end the session when the user is still speaking.
          const paused = Promise.resolve(onSpeech(++turn)).catch(finish);
          if (capture || ++pending > 3)
            throw Error("转写速度跟不上讲话，已停止收音，请稍后重试。");
          capture = { id: turn, paused, echo: playing ? lastSpeech : "" };
        }
        if (capture && frames.length > limit)
          throw Error("这段语音太长，请缩短后再试。");
        if (edge === 2) {
          if (!capture) throw Error("语音起点丢失，已停止收音。");
          void recognize(capture, frames.slice(0, -8)).catch(finish);
          frames = [];
          capture = undefined;
        }
      } catch (error) {
        finish(error);
        return false;
      }
    }
    signal.addEventListener("abort", stop, { once: true });
    try {
      stream = await openStreamAudio({
        signal: life,
        onAudio,
        onLevel,
        onError: finish,
      });
      const error = await done.promise;
      if (error) throw error;
    } finally {
      signal.removeEventListener("abort", stop);
      session.abort();
      frames = [];
      capture = undefined;
      await stream?.close();
    }
  };
}
module.exports = { createUnifiedAudio };
