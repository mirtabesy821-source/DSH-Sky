// Only full speech segments cross the existing DSH recognizer boundary.
// The microphone stays in one graph through model inference and local playback.
async function askRealtime(post, data, signal, push) {
  const { turn } = data;
  const life = new AbortController();
  const cancel = AbortSignal.any([signal, life.signal]);
  let read = "",
    timer,
    error;
  async function partial() {
    try {
      const next = await post("partial", {
        data: { turn, offset: read.length },
        signal: cancel,
      });
      if (cancel.aborted) return;
      if (
        typeof next.delta !== "string" ||
        next.delta.length + read.length > 8192
      )
        throw Error("增量回复无效。");
      if (next.delta) {
        read += next.delta;
        push(next.delta);
      }
      timer = setTimeout(partial, 130);
    } catch (e) {
      if (!cancel.aborted) {
        error = e;
        life.abort();
      }
    }
  }
  signal.throwIfAborted();
  timer = setTimeout(partial, 140);
  try {
    const answer = (await post("ask", { data, signal: cancel })).answer;
    cancel.throwIfAborted();
    const prefix = read.trimStart();
    if (
      typeof answer !== "string" ||
      !answer.trim() ||
      !answer.startsWith(prefix.trimEnd())
    )
      throw Error("实时回复不完整，请重新开始。");
    push(answer.slice(prefix.length));
    return answer;
  } catch (e) {
    // A cancelled renderer fetch alone cannot guarantee cancellation inside
    // the desktop host. This acknowledgement is ordered before the next ask.
    life.abort();
    if (signal.aborted || error) await post("interrupt", { data: { turn } });
    throw error || e;
  } finally {
    clearTimeout(timer);
    life.abort();
  }
}
function createRealtime({
  openStreamAudio,
  createReader,
  encodePcm,
  stopPhrase,
  possibleEcho,
  readReply,
}) {
  return async function realtime({
    view,
    provider,
    signal,
    media,
    indicator,
    check,
    reply,
    now = () => performance.now(),
  }) {
    signal.throwIfAborted();
    const session = new AbortController();
    const life = AbortSignal.any([session.signal, signal]);
    const done = Promise.withResolvers();
    const { bridge } = view;
    const limit = Math.floor(
      Math.min(provider.maxSeconds * 32000, provider.maxAudioBytes - 44) / 1024,
    );
    if (!Number.isSafeInteger(limit) || limit < 24)
      throw Error("实时语音时限过短，请检查转写服务。");
    let stream,
      timer,
      turn,
      active = false,
      frames = [],
      echo = "",
      speaking = false,
      tailUntil = 0;
    let briefings = 0,
      nextBriefing = 0,
      changedAt = 0,
      lastSeq = 0;
    let processing = Promise.resolve(),
      queued = 0,
      settled = false,
      accumulated = "";
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (error) done.reject(error);
      else done.resolve();
      session.abort();
    };
    const stop = () => finish(signal.reason);
    function interrupt() {
      if (turn) {
        turn.controller.abort();
        turn.reader.stop();
      }
    }
    function verify() {
      life.throwIfAborted();
      check();
    }
    async function answer(text) {
      verify();
      if (bridge.exhausted()) return finish();
      const controller = new AbortController();
      const local = AbortSignal.any([life, controller.signal]);
      const reader = createReader({
        signal: local,
        speak: (message, stop) => readReply(message, stop, globalThis, 45),
        onSpeaking: (on) => {
          speaking = on;
          if (!on) {
            tailUntil = now() + 320;
            lastSpeech = reader.spoken();
          }
        },
        onError: finish,
      });
      const current = (turn = { controller, reader });
      try {
        const result = await bridge.ask(text, local, reader.push);
        local.throwIfAborted();
        reply(result);
        await reader.finish();
      } catch (e) {
        if (
          !life.aborted &&
          !(controller.signal.aborted && e.name === "AbortError")
        )
          throw e;
      } finally {
        reader.stop();
        if (turn === current) turn = null;
        if (bridge.exhausted()) finish();
      }
    }
    function serial(work) {
      processing = processing
        .then(async () => {
          if (!life.aborted) await work();
        })
        .catch(finish);
    }
    function segment(packets, spoken) {
      if (++queued > 3)
        return finish(Error("转写速度跟不上讲话，已停止收音，请稍后重试。"));
      serial(async () => {
        try {
          verify();
          const mono = new Float32Array(packets.length * 512);
          for (let i = 0; i < packets.length; i++) {
            const samples = new DataView(
              packets[i].buffer,
              packets[i].byteOffset,
              1024,
            );
            for (let j = 0; j < 512; j++)
              mono[512 * i + j] = samples.getInt16(2 * j, true) / 32768;
          }
          const clip = encodePcm(mono);
          const text = (await bridge.transcribe(clip, provider, life)).trim();
          verify();
          if (stopPhrase(text)) return finish();
          if (spoken && possibleEcho(spoken, text))
            throw Error("检测到可能的回声，已停止。请戴耳机后重试。");
          if (!text) throw Error("没有听清，请再试一次。");
          accumulated += text;
          if (accumulated.length > 2000) throw Error("语音过长，请分段提问。");
          if (active || queued > 1) return;
          const question = accumulated;
          accumulated = "";
          await answer(question);
        } finally {
          queued--;
        }
      });
    }
    function onAudio(frame) {
      if (life.aborted) return false;
      try {
        verify();
        const playing = speaking || now() < tailUntil;
        const edge = media.detect(frame, playing);
        frames.push(frame);
        if (!active && frames.length > 10) frames.shift();
        if (edge === 1) {
          active = true;
          echo = playing ? turn?.reader.spoken() || lastSpeech : "";
          interrupt();
        }
        if (active && frames.length > limit)
          return finish(Error("这段语音太长，请缩短后再试。"));
        if (edge === 2) {
          active = false;
          nextBriefing = now() + 8000;
          const packets = frames.slice(0, -8);
          frames = [];
          segment(packets, echo);
          echo = "";
        }
      } catch (error) {
        finish(error);
      }
    }
    let lastSpeech = "";
    function tick() {
      if (life.aborted) return;
      try {
        verify();
        const time = now(),
          seq = view.latest();
        if (seq !== lastSeq) {
          lastSeq = seq;
          changedAt = time;
        }
        if (
          turn ||
          active ||
          queued ||
          briefings >= 3 ||
          time < nextBriefing ||
          !view.changed() ||
          view.remaining() <= 2
        )
          return;
        // Wait for a quiet frame when possible, without starving continuously
        // moving windows. User speech takes precedence even during generation.
        if (time - changedAt < 550 && time < nextBriefing + 1500) return;
        briefings++;
        nextBriefing = time + 8000;
        serial(async () => {
          if (!active && !queued)
            await answer(
              briefings === 1
                ? "用一句话描述当前窗口最重要的内容，直接给出重点。"
                : "只用一句话说明最近的关键变化，必要时标出位置。",
            );
        });
      } catch (error) {
        finish(error);
      }
    }
    try {
      await indicator("realtime");
      verify();
      signal.addEventListener("abort", stop, { once: true });
      // Attach an error consumer before initializing the capture device.
      done.promise.catch(() => {});
      stream = await openStreamAudio({
        signal: life,
        onAudio,
        onError: finish,
      });
      if (!settled) {
        nextBriefing = now() + 1600;
        timer = setInterval(tick, 200);
      }
      return await done.promise;
    } finally {
      clearInterval(timer);
      signal.removeEventListener("abort", stop);
      interrupt();
      session.abort();
      stream?.close();
      frames = [];
    }
  };
}
module.exports = { askRealtime, createRealtime };
