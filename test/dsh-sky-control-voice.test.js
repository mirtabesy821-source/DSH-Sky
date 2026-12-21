const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { makePlugin } = require("../plugins/dsh-sky/src/panel.js");
const { createMedia } = require("../plugins/dsh-sky/src/media.js");
const { stopPhrase } = require("../plugins/dsh-sky/src/live.js");
const {
  createControlVoice,
} = require("../plugins/dsh-sky/src/control-voice.js");
const { connectWake } = require("../plugins/dsh-sky/src/wake.js");
const wasm = fs.readFileSync(
  require.resolve("../plugins/dsh-sky/media.wasm"),
  "base64",
);
const flush = () => new Promise((resolve) => setImmediate(resolve));
const id = "palette";
const job = "one-task";

async function setup(t, options = {}) {
  const media = await createMedia(wasm);
  const log = [];
  let emit,
    mic,
    provider = {
      id: "deepseek-asr",
      cloud: true,
      language: "auto",
      maxSeconds: 30,
    };
  const reply = Promise.withResolvers();
  let onSettingsChanged;
  const plugin = makePlugin(
    {},
    {
      createMedia: async () => media,
      createSpeech: () => ({
        voice: async () => provider,
        async transcribe(clip) {
          assert.equal(clip, "one-utterance");
          log.push("upload");
          if (options.switchAfter) provider = { ...provider, cloud: false };
          return options.transcript ?? "翻到下一页";
        },
      }),
      captureVoice: async ({ signal, maxSeconds }) => {
        signal.throwIfAborted();
        assert.equal(maxSeconds, 30);
        log.push("record");
        if (options.switchBefore) provider = { ...provider, language: "zh" };
        return "one-utterance";
      },
      controlVoice: createControlVoice({
        stopPhrase,
        async openStreamAudio(config) {
          log.push("vad");
          mic = config;
          if (options.failAudio) throw Error("麦克风不可用。");
          return {
            close() {
              log.push("closed");
            },
          };
        },
      }),
      installPreferences: () => ({
        resetQuick() {},
        getSnapshot: () => ({ background: options.background ?? true }),
        subscribe(fn) {
          onSettingsChanged = fn;
          return () => {
            onSettingsChanged = undefined;
          };
        },
      }),
      connectWake: (receive) => {
        emit = receive;
        return {
          dispose() {},
          async post(method, event, opts) {
            assert.equal(event.id, id);
            if (method !== "ready") assert.equal(event.job, job);
            if (method === "status") {
              log.push(opts.state);
              if (opts.state === options.failStatus)
                throw Error("无法显示状态");
            } else if (method === "control") {
              log.push(["control", opts.data]);
              opts.signal.addEventListener(
                "abort",
                () => reply.reject(opts.signal.reason),
                { once: true },
              );
              return reply.promise;
            } else if (method === "finish") log.push(opts.data);
            else log.push(method);
            return {};
          },
        };
      },
    },
  );
  plugin.apply({ effect: (fn) => t.after(fn()), slots: { inject() {} } });
  emit({ action: "open", id });
  await flush();
  log.length = 0;
  return {
    log,
    disableBackground() {
      options.background = false;
      onSettingsChanged?.();
    },
    get mic() {
      return mic;
    },
    reply,
    async begin(action = "controlMic", palette = id, task = job) {
      emit({ id: palette, job: task, action });
      await flush();
    },
  };
}

test("one deliberate voice control records one goal and keeps only local VAD until the result", async (t) => {
  const f = await setup(t);
  await f.begin();
  assert.deepEqual(f.log, [
    "listening",
    "record",
    "transcribing",
    "upload",
    "controlling",
    "vad",
    ["control", { text: "翻到下一页" }],
  ]);
  for (let n = 0; n < 20; n++) f.mic.onAudio(new Uint8Array(1024));
  f.reply.resolve({ answer: "已完成" });
  await flush();
  assert.deepEqual(f.log.slice(-2), [
    "closed",
    { kind: "reply", text: "已完成" },
  ]);
  assert.equal(f.log.filter((x) => x === "upload").length, 1);
  assert.ok(f.mic.signal.aborted);
});

test("only a new voice-control job for the open palette can send a goal", async (t) => {
  const f = await setup(t);
  await f.begin("control");
  await f.begin("controlMic", "stale-palette");
  await f.begin("controlMic", id, "");
  assert.deepEqual(f.log, []);
  await f.begin();
  await f.begin();
  f.reply.resolve({ answer: "任务已完成。" });
  await flush();
  await f.begin();
  assert.equal(f.log.filter((x) => x === "record").length, 1);
  assert.equal(f.log.filter((x) => x?.[0] === "control").length, 1);
});

test("Rust VAD or device loss sends stop before aborting control and ignores late frames and answers", async (t) => {
  for (const mode of ["voice", "disconnect"]) {
    const f = await setup(t);
    await f.begin();
    if (mode === "voice") {
      const pcm = new Int16Array(512);
      for (let i = 0; i < pcm.length; i++)
        pcm[i] = 6000 * Math.sin((2 * Math.PI * 400 * i) / 16000);
      const packet = new Uint8Array(pcm.buffer);
      f.mic.onAudio(packet);
      f.mic.onAudio(packet);
      assert.equal(f.mic.signal.aborted, false);
      f.mic.onAudio(packet);
    } else f.mic.onError(Error("设备失联"));
    assert.equal(f.log.at(-1), "stop");
    assert.ok(f.mic.signal.aborted);
    f.reply.resolve({ answer: "过期结果" });
    await flush();
    f.mic.onAudio(new Uint8Array(1024));
    f.mic.onError(Error("设备失联"));
    assert.deepEqual(f.log.slice(-2), ["stop", "closed"]);
    assert.equal(f.log.filter((x) => x === "upload").length, 1);
  }
});

test("provider changes, denied indicators and missing VAD devices prevent task submission", async (t) => {
  for (const [options, upload] of [
    [{ failStatus: "listening" }, false],
    [{ switchBefore: true }, false],
    [{ switchAfter: true }, true],
    [{ failStatus: "controlling" }, true],
    [{ failAudio: true }, true],
  ]) {
    const f = await setup(t, options);
    await f.begin();
    if (options.failStatus === "listening")
      assert.ok(!f.log.includes("record"));
    if (options.failStatus === "controlling") assert.ok(!f.log.includes("vad"));
    assert.equal(f.log.includes("upload"), upload);
    assert.ok(!f.log.some(Array.isArray));
    assert.equal(f.log.at(-1).kind, "error");
  }
});

test("empty, unsafe and stop utterances never enter computer control", async (t) => {
  for (const transcript of [
    " ",
    "打开\u202E程序",
    "新\u2028行",
    "请".repeat(501),
    "停止任务。",
  ]) {
    const f = await setup(t, { transcript });
    await f.begin();
    assert.ok(!f.log.includes("vad"));
    assert.ok(!f.log.some(Array.isArray));
    assert.equal(
      f.log.at(-1).kind,
      transcript === "停止任务。" ? "reply" : "error",
    );
  }
});

test("foreground-only control refuses background capture and sends stop on blur", async (t) => {
  let focused = false;
  const events = new EventTarget();
  Object.assign(globalThis, {
    document: { hasFocus: () => focused },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  t.after(() => {
    delete globalThis.document;
    delete globalThis.addEventListener;
    delete globalThis.removeEventListener;
  });
  const blocked = await setup(t, { background: false });
  await blocked.begin();
  assert.ok(!blocked.log.includes("record"));
  assert.match(blocked.log.at(-1).text, /前台/);
  focused = true;
  const f = await setup(t, { background: false });
  await f.begin();
  focused = false;
  events.dispatchEvent(new Event("blur"));
  assert.ok(f.mic.signal.aborted);
  await flush();
  assert.deepEqual(f.log.slice(-2), ["stop", "closed"]);

  const active = await setup(t);
  await active.begin();
  active.disableBackground();
  assert.ok(active.mic.signal.aborted);
  await flush();
  assert.deepEqual(active.log.slice(-2), ["stop", "closed"]);
});

test("a single control POST has no total deadline and still aborts on stop or disconnect", async (t) => {
  let first = true;
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  const wake = connectWake(assert.fail, {
    location: { protocol: "dsh-app:", hostname: "app" },
    async fetch(url, { method, headers, body, signal }) {
      if (method === "GET" && first) {
        first = false;
        return { ok: true, json: () => ({ state: "ready", cursor: "1" }) };
      }
      if (method === "POST") {
        assert.equal(headers["x-dsh-sky-method"], "control");
        assert.equal(headers["x-dsh-sky-id"], id);
        assert.equal(headers["x-dsh-sky-job"], job);
        assert.deepEqual(JSON.parse(body), { text: "翻到下一页" });
      }
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    },
  });
  t.after(() => wake.dispose());
  await flush();
  assert.deepEqual(timeouts, [11000, 11000]);
  const submit = (signal) =>
    wake.post("control", { id, job }, { data: { text: "翻到下一页" }, signal });
  const ctl = new AbortController();
  const pending = submit(ctl.signal);
  ctl.abort();
  await assert.rejects(pending, { name: "AbortError" });
  const disconnected = submit();
  wake.dispose();
  await assert.rejects(disconnected, { name: "AbortError" });
  assert.deepEqual(timeouts, [11000, 11000]);
});
