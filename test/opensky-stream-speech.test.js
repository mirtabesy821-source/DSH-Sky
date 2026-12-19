const test = require("node:test");
const assert = require("node:assert/strict");
const { createReader } = require("../plugins/opensky/src/stream-speech");

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a split Unicode character stays intact at a forced phrase boundary", async () => {
  const audio = [];
  const reader = createReader({ speak: (s) => audio.push(s) });
  const prefix = "试".repeat(39);
  reader.push(prefix + "\ud83d");
  reader.push("\ude03后半句。");
  await reader.finish();
  assert.equal(audio.join(""), prefix + "😃后半句。");
  assert.ok(audio.every((s) => s.isWellFormed()));
});

test("late text after completion, pre-cancelled streams and empty readings never start playback", async () => {
  for (const signal of [undefined, AbortSignal.abort()]) {
    const audio = [];
    const reader = createReader({ signal, speak: (s) => audio.push(s) });
    reader.push(" \n...[[box:1,1,1,1]]");
    if (signal) reader.push("取消。");
    const finished = reader.finish();
    reader.push("旧回复。");
    await finished;
    await reader.finish();
    assert.deepEqual(audio, []);
  }
});

test("speaker errors stop the queue and propagate once even when streaming continues", async () => {
  const busy = Error("已有语音正在播放，请稍后重试。");
  const requests = [],
    errors = [],
    states = [];
  const reader = createReader({
    speak: async (text) => {
      requests.push(text);
      throw busy;
    },
    onError: (error) => errors.push(error),
    onSpeaking: (active) => states.push(active),
  });
  reader.push("读我。不要继续。");
  await settle();
  assert.deepEqual(errors, [busy]);
  reader.push("后续。");
  await assert.rejects(reader.finish(), busy);
  assert.deepEqual(requests, ["读我。"]);
  assert.deepEqual(states, [true, false]);
  assert.equal(reader.spoken(), "");
});

test("a barge-in or parent cancellation releases playback without clearing someone else's queue", async () => {
  const { readReply } = require("../plugins/opensky/src/turn");
  for (const stop of ["reader", "abort", "shared"]) {
    const parent = new AbortController(),
      events = [],
      failures = [];
    const synth = {
      getVoices: () => [{ lang: "zh-CN", localService: true }],
      speak(item) {
        this.speaking = true;
        events.push(item.text);
      },
      cancel() {
        events.push("cancel");
      },
    };
    const browser = {
      speechSynthesis: synth,
      SpeechSynthesisUtterance: class {
        constructor(text) {
          this.text = text;
        }
      },
    };
    const reader = createReader({
      signal: parent.signal,
      speak: (text, signal) => readReply(text, signal, browser),
      onSpeaking: (active) => events.push(active),
      onError: (e) => failures.push(e),
    });
    reader.push("第一句。第二句。未完成");
    await settle();
    assert.deepEqual(events, [true, "第一句。"]);
    synth.pending = stop === "shared";
    if (stop === "abort") parent.abort();
    else reader.stop();
    reader.stop();
    reader.push("晚到。");
    await reader.finish();
    assert.deepEqual(events, [
      true,
      "第一句。",
      ...(synth.pending ? [] : ["cancel"]),
      false,
    ]);
    assert.equal(reader.spoken(), "第一句。");
    assert.deepEqual(failures, []);
    assert.equal(parent.signal.aborted, stop === "abort");
  }
});

test("long speech starts before a full stop and the 360-character budget spans all deltas", async () => {
  const audio = [];
  const reader = createReader({ speak: async (s) => audio.push(s) });
  const intro = "第一步请检查当前窗口的标题，";
  reader.push(intro);
  await settle();
  assert.deepEqual(audio, [intro]);
  const long = "😀".repeat(402);
  reader.push(long);
  await settle();
  assert.ok(audio.length > 1);
  reader.push("这句不应被读出。");
  await reader.finish();
  const expected = intro + "😀".repeat(360 - intro.length);
  assert.equal(audio.join(""), expected);
  assert.equal(reader.spoken(), expected);
  assert.ok(audio.every((s) => s.isWellFormed()));
});

test("screen markers stay silent even if a delta splits a bracket, label or coordinate", async () => {
  const content =
    "按[保存]。[[box:100,50,30,80]]\n确认。[[box:1,2,3,4]][[box:999,";
  for (let i = 0; i <= content.length; i++) {
    const audio = [];
    const r = createReader({ speak: async (s) => audio.push(s) });
    r.push(content.slice(0, i));
    r.push(content.slice(i));
    await r.finish();
    assert.deepEqual(audio, ["按[保存]。", "确认。"]);
    assert.equal(r.spoken(), "按[保存]。确认。");
  }
});

test("the first sentence plays before completion and the rest waits in order", async () => {
  const first = Promise.withResolvers(),
    playing = [],
    phrases = [];
  const reader = createReader({
    speak: async (text) => {
      phrases.push(text);
      if (phrases.length === 1) await first.promise;
    },
    onSpeaking: (active) => playing.push(active),
  });
  reader.push("看向");
  await settle();
  assert.deepEqual(phrases, []);
  reader.push("左边。再看");
  await settle();
  assert.deepEqual(phrases, ["看向左边。"]);
  assert.equal(playing.at(-1), true);
  reader.push("右边！最后一项");
  const finished = reader.finish();
  await settle();
  assert.equal(reader.spoken(), "看向左边。");
  first.resolve();
  await finished;
  assert.deepEqual(phrases, ["看向左边。", "再看右边！", "最后一项"]);
  assert.equal(reader.spoken(), "看向左边。再看右边！最后一项");
  assert.equal(playing.at(-1), false);
});
