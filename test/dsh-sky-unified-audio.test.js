const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createMedia } = require("../plugins/dsh-sky/src/media.js");
const { encodePcm } = require("../plugins/dsh-sky/src/recorder.js");
const { createSpeech } = require("../plugins/dsh-sky/src/session.js");
const { possibleEcho } = require("../plugins/dsh-sky/src/live.js");
const {
  createUnifiedAudio,
} = require("../plugins/dsh-sky/src/unified-audio.js");

const wasm = readFileSync(
  require.resolve("../plugins/dsh-sky/media.wasm"),
  "base64",
);
const audio = new Uint8Array(
  Int16Array.from({ length: 512 }, (_, i) =>
    Math.round(6000 * Math.sin((2 * Math.PI * i) / 40)),
  ).buffer,
);
const silence = new Uint8Array(1024);
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function fixture(t, overrides = {}) {
  const media = await createMedia(wasm);
  const ctl = new AbortController();
  const calls = [],
    spoken = [],
    replies = [],
    request = [],
    clips = [];
  let device,
    closed = 0,
    time = 1000;
  const loop = createUnifiedAudio({
    encodePcm,
    possibleEcho,
    openStreamAudio(options) {
      device = options;
      return {
        close() {
          closed++;
        },
      };
    },
    readReply: async (answer, signal) => {
      spoken.push({ answer, signal });
      if (overrides.holdSpeech)
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        );
    },
  });
  const result = loop({
    signal: ctl.signal,
    provider: { maxSeconds: 30, maxAudioBytes: 1024 * 1024 },
    media,
    now: () => time,
    check() {},
    readOut: true,
    onSpeech(turn) {
      calls.push(["pause", turn]);
      return overrides.pause?.(turn);
    },
    verifyVoice() {
      calls.push(["verify"]);
    },
    transcribe(clip, provider, signal) {
      calls.push(["asr"]);
      clips.push({ data: Buffer.from(clip, "base64"), signal });
      return overrides.recognize?.(clips.length) ?? "搜索张三";
    },
    submit(text, turn) {
      request.push([text, turn]);
      return overrides.host?.(turn) ?? { answer: "已经完成操作。" };
    },
    reply: (text) => replies.push(text),
    ...overrides.options,
  });
  result.catch(() => {});
  await tick();
  t.after(async () => {
    ctl.abort();
    await result.catch(() => {});
    media.close();
  });
  function frames(frame, count) {
    for (let i = 0; i < count; i++) {
      time += 32;
      device.onAudio(frame);
    }
  }
  return {
    calls,
    spoken,
    replies,
    request,
    clips,
    result,
    ctl,
    device,
    frames,
    closed: () => closed,
    say() {
      frames(silence, 3);
      frames(audio, 12);
      frames(silence, 14);
    },
  };
}

async function recognizer(transcribe) {
  const service = {
    catalog: async () => ({
      ok: true,
      value: {
        providers: [
          {
            id: "deepseek-asr",
            location: "cloud",
            preparation: { phase: "ready" },
          },
        ],
        selection: { providerId: "deepseek-asr", language: "auto" },
        maxDurationSeconds: 30,
        maxAudioBytes: 1048576,
      },
    }),
    transcribe,
  };
  const speech = createSpeech({ get: () => service });
  return { provider: await speech.voice(), transcribe: speech.transcribe };
}

test("continuous listening survives a rejected transcript and only acts on the next sentence", async (t) => {
  let calls = 0;
  const notices = [];
  const options = await recognizer(async () =>
    ++calls === 1
      ? { ok: false, error: { message: "private diagnostic" } }
      : { ok: true, value: { text: "打开记事本" } },
  );
  const f = await fixture(t, {
    options: { ...options, notice: (...args) => notices.push(args) },
  });
  f.say();
  await tick();
  assert.equal(f.closed(), 0);
  assert.deepEqual(f.request, []);
  assert.deepEqual(notices, [["unknown", 0, 1]]);
  assert.deepEqual(f.replies, []);
  f.say();
  await tick();
  assert.deepEqual(f.request, [["打开记事本", 2]]);
  assert.equal(calls, 2);
});

function refusal(code) {
  return {
    ok: false,
    error: {
      code: "speech/transcription-failed",
      details: { code, reason: "private" },
    },
  };
}

test("temporary ASR failures retry the same clip twice with backoff and submit exactly once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const uploads = [],
    notices = [];
  const options = await recognizer(async ({ audioBase64 }) => {
    uploads.push(audioBase64);
    if (uploads.length === 1) return refusal("timeout");
    if (uploads.length === 2) return refusal("service-error");
    return { ok: true, value: { text: "下一页" } };
  });
  const f = await fixture(t, {
    options: { ...options, notice: (...args) => notices.push(args) },
  });
  f.say();
  await tick();
  assert.deepEqual(notices, [["timeout", 1, 1]]);
  t.mock.timers.tick(399);
  await tick();
  assert.equal(uploads.length, 1);
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(notices.at(-1), ["service-error", 2, 1]);
  t.mock.timers.tick(1200);
  await tick();
  assert.equal(uploads.length, 3);
  assert.equal(new Set(uploads).size, 1);
  assert.deepEqual(notices.at(-1), ["clear", 0, 1]);
  assert.deepEqual(f.request, [["下一页", 1]]);
  assert.equal(f.closed(), 0);
});

for (const interruption of ["correction", "stop"])
  test(
    "a " + interruption + " cancels pending recognition retries",
    async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const signals = [],
        notices = [];
      const options = await recognizer(async (_, signal) => {
        signals.push(signal);
        return signals.length === 1
          ? refusal("rate-limited")
          : { ok: true, value: { text: "改成下一页" } };
      });
      const f = await fixture(t, {
        options: { ...options, notice: (...args) => notices.push(args) },
      });
      f.say();
      await tick();
      assert.deepEqual(notices, [["rate-limited", 1, 1]]);
      if (interruption === "correction") f.say();
      else f.ctl.abort();
      assert.equal(signals[0].aborted, true);
      await tick();
      t.mock.timers.tick(6000);
      await tick();
      assert.equal(signals.length, interruption === "correction" ? 2 : 1);
      assert.deepEqual(
        f.request,
        interruption === "correction" ? [["改成下一页", 2]] : [],
      );
      assert.equal(f.closed(), Number(interruption === "stop"));
    },
  );

test("late ASR rejections cannot close the microphone on a newer turn", async (t) => {
  const old = Promise.withResolvers();
  const f = await fixture(t, {
    recognize: (n) => (n === 1 ? old.promise : "下一页"),
  });
  f.say();
  await tick();
  f.say();
  await tick();
  old.reject(Error("late cancellation"));
  await tick();
  assert.equal(f.closed(), 0);
  assert.deepEqual(f.request, [["下一页", 2]]);
});

test("an unavailable service retries twice, then retires that sentence and accepts another", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const notices = [];
  const options = await recognizer(async () =>
    ++calls <= 3
      ? refusal("service-unavailable")
      : { ok: true, value: { text: "第二句" } },
  );
  const f = await fixture(t, {
    options: { ...options, notice: (...args) => notices.push(args) },
  });
  f.say();
  await tick();
  for (const ms of [400, 1200, 5000]) {
    t.mock.timers.tick(ms);
    await tick();
  }
  assert.equal(calls, 3);
  assert.deepEqual(
    notices,
    [1, 2, 0].map((n) => ["service-unavailable", n, 1]),
  );
  assert.equal(f.closed(), 0);
  assert.deepEqual(f.request, []);
  f.say();
  await tick();
  assert.deepEqual(f.request, [["第二句", 2]]);
});

test("a TLS verification failure is classified locally and a verified retry can succeed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const notices = [];
  const failed = refusal("service-unavailable");
  failed.error.details.reason =
    "Cloud recognition failed: request failed: fetch failed (self-signed certificate in certificate chain)";
  let n = 0;
  const options = await recognizer(async () =>
    ++n === 1 ? failed : { ok: true, value: { text: "第二页" } },
  );
  const f = await fixture(t, {
    options: { ...options, notice: (...args) => notices.push(args) },
  });
  f.say();
  await tick();
  assert.deepEqual(notices, [["certificate", 1, 1]]);
  t.mock.timers.tick(400);
  await tick();
  assert.deepEqual(f.request, [["第二页", 1]]);
  assert.equal(f.closed(), 0);
});

test("the recognizer can reject a request promise without leaking details or ending capture", async (t) => {
  const options = await recognizer(async () => {
    throw Error("private details");
  });
  const notices = [];
  const f = await fixture(t, {
    options: { ...options, notice: (...args) => notices.push(args) },
  });
  f.say();
  await tick();
  assert.equal(f.closed(), 0);
  assert.deepEqual(notices, [["unknown", 0, 1]]);
  assert.deepEqual(f.request, []);
});

test("unified VAD pauses at onset and keeps PCM until the host acknowledges", async (t) => {
  const wait = Promise.withResolvers();
  const f = await fixture(t, { pause: () => wait.promise });
  f.frames(silence, 80);
  assert.deepEqual(f.calls, []);
  f.frames(audio, 3);
  assert.deepEqual(f.calls, [["pause", 1]]);
  f.frames(audio, 9);
  f.frames(silence, 14);
  await tick();
  assert.equal(f.request.length, 0);
  wait.resolve();
  await tick();
  assert.deepEqual(f.calls, [["pause", 1], ["verify"], ["asr"], ["verify"]]);
  assert.deepEqual(f.request, [["搜索张三", 1]]);
  const wav = f.clips[0].data;
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), (7 + 12 + 6) * 1024);
  assert.deepEqual(f.replies, ["已经完成操作。"]);
});

test("a held action never blocks a correction or leaks its late answer into readback", async (t) => {
  const old = Promise.withResolvers();
  const f = await fixture(t, {
    recognize: (n) => ["搜索张三", "换成李四", "停止"][n - 1],
    host: (n) =>
      [
        old.promise,
        { answer: "已改目标。" },
        { ended: true, answer: "已停止。" },
      ][n - 1],
  });
  f.say();
  await tick();
  f.say();
  await tick();
  assert.deepEqual(f.request, [
    ["搜索张三", 1],
    ["换成李四", 2],
  ]);
  assert.equal(f.clips[0].signal.aborted, false);
  old.resolve({ answer: "过期回复。" });
  await tick();
  assert.deepEqual(f.replies, ["已改目标。"]);
  assert.deepEqual(
    f.spoken.map((x) => x.answer),
    f.replies,
  );
  f.say();
  await f.result;
  assert.deepEqual(f.request.at(-1), ["停止", 3]);
  assert.equal(f.closed(), 1);
  assert.ok(f.device.signal.aborted);
  assert.equal(f.spoken.length, 1);
});

test("new onset supersedes a transcript still being recognized before dispatch", async (t) => {
  const old = Promise.withResolvers();
  const f = await fixture(t, {
    recognize: (n) => (n === 1 ? old.promise : "改为下一页"),
    options: { readOut: false },
  });
  f.say();
  await tick();
  f.say();
  old.resolve("过时的指令");
  await tick();
  assert.deepEqual(f.request, [["改为下一页", 2]]);
  assert.equal(f.spoken.length, 0);
});

test("barge-in interrupts local playback immediately and keeps the microphone open", async (t) => {
  const f = await fixture(t, { holdSpeech: true });
  f.say();
  await tick();
  f.frames(audio, 4);
  assert.ok(f.spoken[0].signal.aborted);
  assert.deepEqual(f.calls.at(-1), ["pause", 2]);
  assert.equal(f.closed(), 0);
  f.frames(silence, 14);
  await tick();
  assert.equal(f.spoken.length, 2);
  f.ctl.abort();
  await assert.rejects(f.result, { name: "AbortError" });
  assert.ok(f.spoken[1].signal.aborted);
});

test("possible playback echo cannot issue a fresh action", async (t) => {
  const f = await fixture(t, {
    holdSpeech: true,
    recognize: (n) => (n === 1 ? "搜索张三" : "已经完成操作"),
  });
  f.say();
  await tick();
  f.say();
  await assert.rejects(f.result, /回声/);
  assert.equal(f.request.length, 1);
  assert.equal(f.closed(), 1);
});

test("external stop retires pending recognition and buffered audio", async (t) => {
  const old = Promise.withResolvers();
  const f = await fixture(t, { recognize: () => old.promise });
  f.say();
  await tick();
  f.ctl.abort();
  await assert.rejects(f.result, { name: "AbortError" });
  assert.ok(f.clips[0].signal.aborted);
  old.resolve("下一页");
  f.say();
  await tick();
  assert.equal(f.request.length, 0);
  assert.equal(f.closed(), 1);
});

test("a failed pause closes capture before any recognition or action", async (t) => {
  const f = await fixture(t, {
    pause: async () => {
      throw Error("暂停失败");
    },
  });
  f.frames(audio, 3);
  await assert.rejects(f.result, /暂停失败/);
  assert.equal(f.clips.length, 0);
  assert.equal(f.request.length, 0);
  assert.equal(f.closed(), 1);
});

test("host failures and device errors stop the session with a diagnostic", async (t) => {
  const f = await fixture(t, {
    host: async () => {
      throw Error("任务失败");
    },
  });
  f.say();
  await assert.rejects(f.result, /任务失败/);
  assert.equal(f.closed(), 1);
  const g = await fixture(t);
  g.device.onError(Error("录音中断"));
  await assert.rejects(g.result, /录音中断/);
  assert.equal(g.closed(), 1);
});

test("changed recognition providers cannot forward a transcript", async (t) => {
  let verified = 0;
  const f = await fixture(t, {
    options: {
      verifyVoice: async () => {
        if (++verified === 2) throw Error("转写设置改变");
      },
    },
  });
  f.say();
  await assert.rejects(f.result, /转写设置改变/);
  assert.equal(f.clips.length, 1);
  assert.equal(f.request.length, 0);
});

test("invalid speech limits never open capture and oversized commands never leave the device", async (t) => {
  const f = await fixture(t, {
    options: { provider: { maxSeconds: 30, maxAudioBytes: 44 } },
  });
  await assert.rejects(f.result, /时限/);
  assert.equal(f.device, undefined);
  const g = await fixture(t, {
    options: { provider: { maxSeconds: 1, maxAudioBytes: 1024 * 1024 } },
  });
  g.frames(audio, 40);
  await assert.rejects(g.result, /太长/);
  assert.equal(g.clips.length, 0);
});

test("an overloaded recognizer stops after the fourth pause without sending stale commands", async (t) => {
  const deferred = Promise.withResolvers();
  const f = await fixture(t, { recognize: () => deferred.promise });
  for (let n = 0; n < 4; n++) {
    f.say();
    await tick();
  }
  await assert.rejects(f.result, /转写速度/);
  assert.deepEqual(f.calls.at(-1), ["pause", 4]);
  assert.equal(f.clips.length, 3);
  assert.ok(f.clips.every((c) => c.signal.aborted));
  deferred.resolve("点击下一页");
  await tick();
  assert.equal(f.request.length, 0);
  assert.equal(f.closed(), 1);
});

test("a VAD edge holds dispatch through slow ASR and only the corrected target runs", async (t) => {
  const { createDialogue } = require("../plugins/dsh-sky/dialogue.mjs");
  const host = new AbortController();
  const barrier = Promise.withResolvers();
  const correction = Promise.withResolvers();
  const dispatched = [];
  const dialogue = createDialogue({
    signal: host.signal,
    cancelApproval: () => false,
    async perform(plan, { beforeAction, signal }) {
      await barrier.promise;
      await beforeAction(signal);
      dispatched.push(plan.text);
      return "已收到回执。";
    },
  });
  t.after(() => {
    host.abort();
    barrier.resolve();
    correction.resolve("换成李四");
  });
  const f = await fixture(t, {
    recognize: (n) =>
      ["在微信里搜索张三", correction.promise, "然后向下滚动", "停止"][n - 1],
    options: {
      onSpeech: (turn) => dialogue.edge(turn),
      submit: (text, turn) => dialogue.submit(turn, text),
      readOut: false,
    },
  });
  f.say();
  await tick();
  f.say();
  barrier.resolve();
  await tick();
  assert.deepEqual(dispatched, []);
  correction.resolve("换成李四");
  await tick();
  assert.deepEqual(dispatched, ["在微信里搜索李四"]);
  f.say();
  await tick();
  assert.deepEqual(dispatched, ["在微信里搜索李四", "向下滚动"]);
  f.say();
  await f.result;
  assert.equal(f.closed(), 1);
});
