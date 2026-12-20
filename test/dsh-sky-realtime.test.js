const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createReader } = require("../plugins/dsh-sky/src/stream-speech.js");
const { stopPhrase, possibleEcho } = require("../plugins/dsh-sky/src/live.js");
const { encodePcm } = require("../plugins/dsh-sky/src/recorder.js");
const { createMedia } = require("../plugins/dsh-sky/src/media.js");
const { keyframes, openView } = require("../plugins/dsh-sky/src/view.js");
const {
  askRealtime,
  createRealtime,
} = require("../plugins/dsh-sky/src/realtime.js");
const wasm = fs.readFileSync(require.resolve("../plugins/dsh-sky/media.wasm"));
const processor = () => createMedia(wasm.toString("base64"));
const flush = () => new Promise((resolve) => setImmediate(resolve));
const quiet = new Uint8Array(1024);
function tone(hz = 400) {
  const pcm = new Int16Array(512);
  for (let i = 0; i < 512; i++)
    pcm[i] = 6000 * Math.sin((2 * Math.PI * hz * i) / 16000);
  return new Uint8Array(pcm.buffer);
}
test("the packaged Rust media module has no imports, correctly handles silence, impulses and local speech timing", async () => {
  assert.deepEqual(
    WebAssembly.Module.imports(new WebAssembly.Module(wasm)),
    [],
  );
  const m = await processor();
  const impulse = new Uint8Array(1024);
  impulse.fill(98, 10, 18);
  for (let n = 0; n < 50; n++) assert.equal(m.detect(impulse, false), 0);
  for (const playing of [true, false]) {
    for (let i = 1; i < (playing ? 4 : 3); i++)
      assert.equal(m.detect(tone(), playing), 0);
    assert.equal(m.detect(tone(), playing), 1);
    for (let n = 0; n < 13; n++) assert.equal(m.detect(quiet, false), 0);
    assert.equal(m.detect(quiet, false), 2);
  }
  assert.throws(() => m.detect(quiet.slice(1), false), /不完整/);
  m.close();
  assert.throws(() => m.detect(quiet, false));
  await assert.rejects(createMedia("invalid"), /音视频模块/);
});
test("Rust motion scores preserve the peak transition and the newest keyframe", async () => {
  const media = await processor();
  const cache = keyframes(() => "jpeg", media);
  for (const [i, v] of [0, 255, 240, 230, 230].entries()) {
    const bytes = new Uint8Array(12 + 64 * 64 * 4);
    new Uint32Array(bytes.buffer, 0, 3).set([i + 1, 64, 64]);
    bytes.fill(v, 12);
    cache.accept(bytes.buffer, i * 200);
  }
  assert.deepEqual(
    cache.take().map((f) => f.seq),
    [1, 2, 5],
  );
  assert.equal(cache.take()[1].score, 10000);
  assert.throws(() => media.motion(0, 0, quiet), /图像/);
  media.close();
});
test("in-flight text starts readback before completion, terminal reply is not repeated", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const complete = Promise.withResolvers(),
    signal = new AbortController().signal,
    spoken = [];
  const post = async (method, { data }) => {
    if (method === "ask") return complete.promise;
    assert.equal(method, "partial");
    assert.equal(data.turn, 1);
    return { delta: data.offset ? "" : "正在加载。" };
  };
  const job = askRealtime(post, { turn: 1 }, signal, (part) =>
    spoken.push(part),
  );
  t.mock.timers.tick(145);
  await flush();
  assert.deepEqual(spoken, ["正在加载。"]);
  complete.resolve({ answer: "正在加载。完成了。" });
  assert.equal(await job, "正在加载。完成了。");
  assert.equal(spoken.join(""), "正在加载。完成了。");
});
test("interrupt is tied to the original host generation even if fetch has not returned", async () => {
  const ctl = new AbortController(),
    calls = [];
  const promise = askRealtime(
    async (method, { signal, data }) => {
      calls.push([method, data.turn]);
      if (method === "ask")
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        );
      return {};
    },
    { turn: 2 },
    ctl.signal,
    assert.fail,
  );
  ctl.abort();
  await assert.rejects(promise, { name: "AbortError" });
  assert.deepEqual(calls, [
    ["ask", 2],
    ["interrupt", 2],
  ]);
});
async function setup(
  t,
  {
    questions = ["第一个问题", "第二个问题", "停止"],
    ask,
    speak,
    connectView,
    indicator,
    limit = 8,
  } = {},
) {
  const m = await processor(),
    ctl = new AbortController(),
    calls = [],
    spoken = [],
    replies = [],
    uploads = [],
    signals = [];
  let time = 1000,
    closed = 0,
    send;
  const bridge = {
    exhausted: () => calls.length >= limit,
    transcribe: async (clip) => {
      uploads.push(Buffer.from(clip, "base64"));
      return questions.shift();
    },
    ask: async (text, signal, push) => {
      calls.push(text);
      signals.push(signal);
      if (ask) return ask(calls.length, signal, push);
      push("窗口显示结果。");
      return "窗口显示结果。";
    },
  };
  const view = connectView
    ? await connectView(bridge, m, ctl.signal)
    : { bridge };
  const realtime = createRealtime({
    openStreamAudio: async ({ onAudio }) => {
      send = onAudio;
      return {
        close() {
          closed++;
        },
      };
    },
    readReply: async (text, signal) => {
      spoken.push(text);
      await speak?.(signal);
    },
    createReader,
    encodePcm,
    possibleEcho,
    stopPhrase,
  });
  const result = realtime({
    provider: { maxSeconds: 30, maxAudioBytes: 1048576 },
    view,
    signal: ctl.signal,
    media: m,
    indicator: indicator || (() => {}),
    check() {},
    reply: (text) => replies.push(text),
    now: () => time,
  });
  result.catch(() => {});
  await flush();
  t.after(async () => {
    ctl.abort();
    await result.catch(() => {});
    m.close();
  });
  function chunks(bytes, n) {
    for (let i = 0; i < n; i++) {
      time += 32;
      send(bytes);
    }
  }
  return {
    calls,
    spoken,
    uploads,
    signals,
    replies,
    result,
    ctl,
    closed: () => closed,
    hasMic: () => !!send,
    say() {
      chunks(quiet, 6);
      chunks(tone(), 12);
      chunks(quiet, 15);
    },
    silence() {
      chunks(quiet, 6);
      t.mock.timers.tick(192);
    },
  };
}
const untilStopped = (signal) =>
  new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    }),
  );
test("continuous PCM during inference cancels stale work, sends just the new utterance and supports spoken stop", async (t) => {
  const h = await setup(t, {
    ask: async (n, signal, push) => {
      if (n === 1) return untilStopped(signal);
      push("这是新的答复。");
      return "这是新的答复。";
    },
  });
  h.say();
  await flush();
  assert.deepEqual(h.calls, ["第一个问题"]);
  h.say();
  await flush();
  assert.ok(h.signals[0].aborted);
  assert.deepEqual(h.calls, ["第一个问题", "第二个问题"]);
  assert.deepEqual(h.spoken, ["这是新的答复。"]);
  assert.deepEqual(h.replies, h.spoken);
  h.say();
  await h.result;
  assert.equal(h.closed(), 1);
  assert.equal(h.uploads.length, 3);
  assert.equal(h.calls.length, 2);
  for (const bytes of h.uploads) {
    assert.equal(bytes.readUInt32LE(24), 16000);
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
  }
});
test("a failed video transcript drops the partial question and keeps the stream", async (t) => {
  const h = await setup(t, { questions: ["前半句", null, "下一句", "停止"] });
  h.say();
  h.say();
  await flush();
  assert.equal(h.closed(), 0);
  h.say();
  await flush();
  assert.deepEqual(h.calls, ["下一句"]);
  h.say();
  await h.result;
  assert.equal(h.closed(), 1);
});

test("near-end speech preempts local TTS without reopening the microphone", async (t) => {
  const playing = [];
  const h = await setup(t, {
    speak: (s) => {
      playing.push(s);
      return untilStopped(s);
    },
  });
  h.say();
  await flush();
  assert.equal(playing.length, 1);
  h.say();
  await flush();
  assert.equal(playing.length, 2);
  assert.ok(playing[0].aborted);
  h.say();
  await h.result;
  assert.equal(h.closed(), 1);
  assert.ok(playing[1].aborted);
});
test("a playback echo cannot generate another visual call", async (t) => {
  const h = await setup(t, {
    questions: ["第一问", "窗口显示结果。"],
    speak: untilStopped,
  });
  h.say();
  await flush();
  h.say();
  await assert.rejects(h.result, /回声/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.closed(), 1);
});
test("moving frames stay local during silence and only a spoken question submits keyframes", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  let seq = 0;
  const requests = [];
  const browser = {
    location: { protocol: "dsh-app:", hostname: "app" },
    fetch: async (_, { headers }) => {
      const action = headers["x-dsh-sky-action"];
      if (action === "start" || action === "stop") return { ok: true };
      assert.equal(action, "frame");
      const bytes = new Uint8Array(12 + 64 * 64 * 4);
      new Uint32Array(bytes.buffer, 0, 3).set([++seq, 64, 64]);
      bytes.fill(seq % 2 ? 0 : 255, 12);
      return { ok: true, arrayBuffer: async () => bytes.buffer };
    },
  };
  const h = await setup(t, {
    connectView: (bridge, media, signal) =>
      openView({
        job: "test",
        browser,
        bridge: {
          ...bridge,
          ask(text, cancel, extra, push) {
            requests.push(extra);
            return bridge.ask(text, cancel, push);
          },
        },
        media,
        signal,
        check() {},
        indicator() {},
        fail: assert.fail,
        delay: async () => {},
        encode: () => "jpeg",
      }),
  });
  for (let i = 0; i < 500; i++) {
    h.silence();
    await flush();
  }
  assert.ok(seq >= 500);
  assert.equal(h.uploads.length, 0);
  assert.equal(requests.length, 0);
  assert.deepEqual(h.spoken, []);
  h.say();
  await flush();
  assert.equal(h.uploads.length, 1);
  assert.deepEqual(h.calls, ["第一个问题"]);
  assert.equal(requests[0].turn, 1);
  assert.equal(requests[0].frames.at(-1).seq, seq);
  for (let i = 0; i < 80; i++) {
    h.silence();
    await flush();
  }
  assert.equal(requests.length, 1);
  assert.deepEqual(h.spoken, ["窗口显示结果。"]);
});
test("permission or indicator failure never opens a microphone, session stop cancels active work", async (t) => {
  const h = await setup(t, {
    indicator() {
      throw Error("浮条不可用");
    },
  });
  await assert.rejects(h.result, /浮条/);
  assert.equal(h.hasMic(), false);
});
test("the final answer releases capture even without a spoken stop", async (t) => {
  const h = await setup(t, { limit: 1 });
  h.say();
  await h.result;
  assert.equal(h.closed(), 1);
  assert.equal(h.spoken.length, 1);
});
test("external stop cancels speech and prevents later buffered audio from submitting", async (t) => {
  const h = await setup(t, { speak: untilStopped });
  h.say();
  await flush();
  h.ctl.abort();
  await assert.rejects(h.result, { name: "AbortError" });
  h.say();
  await flush();
  assert.equal(h.uploads.length, 1);
  assert.equal(h.closed(), 1);
});
