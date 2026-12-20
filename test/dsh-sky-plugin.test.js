const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createSpeech } = require("../plugins/dsh-sky/src/session");
const { makePlugin } = require("../plugins/dsh-sky/src/panel");
const { converse } = require("../plugins/dsh-sky/src/live");

const root = path.resolve(__dirname, "../plugins/dsh-sky");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const manifest = JSON.parse(read("package.json"));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  const catalog = {
    providers: [
      {
        id: "sensevoice-local",
        location: "host-local",
        preparation: { phase: "ready" },
      },
      {
        id: "deepseek-asr",
        location: "cloud",
        preparation: { phase: "ready" },
      },
    ],
    selection: { providerId: "sensevoice-local", language: "zh" },
    maxAudioBytes: 4194304,
    maxDurationSeconds: 120,
  };
  const uploads = [];
  const state = {
    catalog,
    uploads,
    controller: new AbortController(),
    service: {
      catalog: async () => ({ ok: true, value: catalog }),
      async transcribe(request, signal) {
        uploads.push({ request, signal });
        return { ok: true, value: { text: "  打开记事本  " } };
      },
    },
  };
  // No session, composer, remote controller, credentials or tools.
  const ctx = {
    get(name) {
      assert.equal(name, "remote.speech");
      return state.service;
    },
  };
  return Object.assign(state, {
    ctx,
    signal: state.controller.signal,
    speech: createSpeech(ctx),
  });
}

test("the plugin manager resolves the DSH-Sky title in both languages", () => {
  assert.equal(manifest.name, "dsh-plugin-dsh-sky");
  assert.equal(manifest.exports["./locale/*.json"], "./locale/*.json");
  for (const locale of ["en", "zh"]) {
    const file = "locale/" + locale + ".json";
    assert.ok(manifest.files.includes(file));
    const { meta } = JSON.parse(read(file));
    assert.equal(meta.title, "DSH-Sky");
    assert.ok(meta.description.includes("Harness"));
  }
});

test("the installed host has no session dependency and stays inactive under Node", () => {
  assert.ok(read(manifest.dsh.bundle.patch).includes(manifest.name));
  for (const name of manifest.files)
    assert.ok(fs.existsSync(path.join(root, name)), name);
  assert.ok(
    !manifest.dsh.client.inject.includes(
      "@deepseek-ai/dsh-api-session-controller",
    ),
  );
  const host = require(path.join(root, manifest.main));
  assert.equal(typeof host.apply, "function");
  host.apply(Object.freeze({}));
  const chat =
    /\b(?:sessions|sessionId|watchTurn|updateQueue)\b|\.prompt\s*\(|session\/(?:prompt|cancel)/;
  assert.equal(read(manifest.exports["./client"]).match(chat)?.[0], undefined);
});

async function loadClient(t) {
  const f = fixture(),
    posts = [],
    slots = new Map(),
    cleanup = [];
  let entry, poll;
  const respond = (value) => ({
    ok: true,
    json: async () => ({ state: "ready", ...value }),
  });
  const browser = {
    crypto: globalThis.crypto,
    AbortSignal,
    AbortController,
    setTimeout,
    clearTimeout,
    location: { protocol: "dsh-app:", hostname: "app" },
    localStorage: { getItem: () => null },
    window: {
      __ModuleLoader__: {
        load(module) {
          entry = module;
        },
      },
    },
    fetch: async (url, { method, headers, signal, credentials, body }) => {
      assert.equal(url, "/dsh-sky/v4/wake");
      assert.equal(credentials, "same-origin");
      if (method === "GET") {
        const since = headers["x-dsh-sky-since"];
        if (!since) return respond({ cursor: "1", action: "none" });
        const next = Promise.withResolvers();
        poll = {
          signal,
          send: (data) =>
            next.resolve(
              respond({ cursor: String(Number(since) + 1), ...data }),
            ),
        };
        const cancel = () => next.reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        try {
          return await next.promise;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      }
      assert.equal(method, "POST");
      posts.push({ headers, body: body && JSON.parse(body) });
      return respond({});
    },
  };
  vm.runInNewContext(read(manifest.exports["./client"]), browser);
  assert.equal(entry.id, manifest.name);
  const plugin = entry.factory((name) => {
    assert.equal(name, "react");
    return {
      useState: (value) => [value, () => {}],
      createElement: (type, props, ...children) => ({ type, props, children }),
      useSyncExternalStore: (_, read) => read(),
    };
  });
  assert.deepEqual([...plugin.inject].sort(), ["remote", "slots"]);
  plugin.apply({
    ...f.ctx,
    effect(start) {
      cleanup.push(start());
    },
    slots: {
      inject: (name, fn) => fn(),
      register(meta, component) {
        assert.equal(meta.id, "dsh-sky");
        assert.equal(typeof component, "function");
        slots.set(meta.name, component);
      },
    },
  });
  function dispose() {
    while (cleanup.length) cleanup.pop()();
  }
  t.after(dispose);
  await flush();
  assert.ok(
    poll,
    "The desktop listener must start without rendering a conversation",
  );
  return {
    ...f,
    posts,
    slots,
    dispose,
    pending: () => poll.signal,
    async event(action, id = "palette", data = {}) {
      const before = poll;
      poll.send({ id, action, ...data });
      await flush();
      assert.notEqual(poll, before);
    },
    enable(value) {
      f.service = value;
    },
  };
}

test("the desktop listener works without rendering the toolbar, even when voice is disabled", async (t) => {
  const f = await loadClient(t);
  assert.equal(f.posts.length, 0);
  for (const [service, voice] of [
    [undefined, "off"],
    [f.service, "local"],
    [f.service, "cloud"],
  ]) {
    f.enable(service);
    if (voice === "cloud")
      f.catalog.selection = { providerId: "deepseek-asr", language: "auto" };
    await f.event("open");
    const { headers, body } = f.posts.at(-1);
    assert.equal(headers["x-dsh-sky-method"], "ready");
    assert.equal(headers["x-dsh-sky-id"], "palette");
    assert.equal(headers["x-dsh-sky-voice"], voice);
    assert.equal(headers["x-dsh-sky-mode"], "unified");
    assert.equal(
      headers["x-dsh-sky-provider"],
      service?.catalog && f.catalog.selection.providerId,
    );
    assert.equal(
      headers["x-dsh-sky-language"],
      service?.catalog && f.catalog.selection.language,
    );
    assert.equal(headers["x-dsh-sky-intent"], undefined);
    assert.equal(body, undefined);
  }
  assert.equal(f.posts.length, 3);
  assert.deepEqual(f.uploads, []);
  const signal = f.pending();
  f.dispose();
  assert.ok(signal.aborted);
});

test("a trusted click supplies a single-use toolbar intent, and changes of service are forwarded", async (t) => {
  const f = await loadClient(t);
  const button = f.slots.get("conversation.input.right")();
  button.props.onClick({ isTrusted: false });
  await flush();
  assert.deepEqual(f.posts, []);
  button.props.onClick({ isTrusted: true });
  await flush();
  const intent = f.posts[0].headers["x-dsh-sky-intent"];
  assert.match(intent, /^[a-f0-9-]{36}$/);
  await f.event("open", "requested", { intent });
  assert.equal(f.posts.at(-1).headers["x-dsh-sky-intent"], intent);
  await f.event("open", "replay", { intent });
  assert.equal(f.posts.at(-1).headers["x-dsh-sky-intent"], undefined);
  f.catalog.selection.providerId = "deepseek-asr";
  await f.event("open", "changed", { hotkey: true });
  assert.equal(f.posts.at(-1).headers["x-dsh-sky-provider"], "deepseek-asr");
  assert.equal(f.posts.at(-1).headers["x-dsh-sky-mode"], "unified");
  assert.deepEqual(f.uploads, []);
});
test("a proxy open with no matching toolbar gesture cannot authorize a unified media job", async (t) => {
  const f = await loadClient(t);
  await f.event("open", "unknown", { intent: crypto.randomUUID() });
  await f.event("unified", "unknown", { job: "forged" });
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].headers["x-dsh-sky-intent"], undefined);
  assert.deepEqual(f.uploads, []);
});
test("the toolbar button only asks the native palette to open", async (t) => {
  const f = await loadClient(t);
  assert.deepEqual([...f.slots.keys()].sort(), [
    "conversation.input.right",
    "settings.section",
  ]);
  const button = f.slots.get("conversation.input.right")();
  assert.equal(button.type, "button");
  button.props.onClick({ isTrusted: true });
  await flush();
  assert.deepEqual(
    f.posts.map((p) => [p.headers["x-dsh-sky-method"], p.body]),
    [["open", undefined]],
  );
  assert.deepEqual(f.uploads, []);
});

test("unloading the plugin cancels a late voice readiness update", async (t) => {
  const f = await loadClient(t),
    pending = Promise.withResolvers();
  f.service.catalog = () => pending.promise;
  await f.event("open");
  f.dispose();
  pending.resolve({ ok: true, value: f.catalog });
  await flush();
  assert.deepEqual(f.posts, []);
});

test("voice reads the optional Cordis namespace at use time and forwards only the chosen audio and language", async () => {
  const f = fixture(),
    service = f.service;
  f.service = undefined;
  await assert.rejects(f.speech.voice(f.signal), /语音输入/);
  f.service = service;
  for (const [providerId, language, cloud] of [
    ["sensevoice-local", "zh", false],
    ["deepseek-asr", "auto", true],
  ]) {
    f.catalog.selection = { providerId, language };
    const selected = await f.speech.voice(f.signal);
    assert.deepEqual(selected, {
      id: providerId,
      cloud,
      language,
      maxAudioBytes: 4194304,
      maxSeconds: 30,
    });
    assert.equal(
      await f.speech.transcribe("YQ==", selected, f.signal),
      "打开记事本",
    );
    assert.deepEqual(f.uploads.at(-1), {
      request: { providerId, language, audioBase64: "YQ==" },
      signal: f.signal,
    });
  }
  assert.equal(f.uploads.length, 2);
});

test("unavailable providers, changed routes and aborted captures cannot upload recordings", async () => {
  for (const change of [
    (f) => (f.service = undefined),
    (f) => (f.catalog.selection.providerId = "unknown"),
    (f) => (f.catalog.selection.providerId = "deepseek-asr"),
    (f) => (f.catalog.selection.language = "en"),
    (f) => (f.catalog.providers[0].location = "cloud"),
    (f) => (f.catalog.providers[0].location = "unknown"),
    (f) => (f.catalog.providers[0].preparation.phase = "failed"),
    (f) => (f.catalog.maxDurationSeconds = 0),
    (f) => (f.catalog.maxAudioBytes = 1),
    (f) => f.controller.abort(),
  ]) {
    const f = fixture();
    const selected = await f.speech.voice(f.signal);
    change(f);
    await assert.rejects(f.speech.transcribe("YWJj", selected, f.signal));
    assert.deepEqual(f.uploads, []);
  }
});

test("the current byte and duration limits apply even when base64 padding has the same length", async () => {
  const f = fixture();
  f.catalog.maxAudioBytes = 1;
  f.catalog.maxDurationSeconds = 12;
  const selected = await f.speech.voice(f.signal);
  assert.equal(selected.maxSeconds, 12);
  for (const clip of ["", "YWI=", "YWJj", "YWJjZA=="])
    await assert.rejects(f.speech.transcribe(clip, selected, f.signal), /录音/);
  assert.deepEqual(f.uploads, []);
  await f.speech.transcribe("YQ==", selected, f.signal);
  assert.equal(f.uploads.length, 1);
});

test("an RPC failure, empty transcript or late result is never retried or exposed as text", async () => {
  for (const failure of ["catalog", "transcribe", "blank", "abort"]) {
    const f = fixture();
    const chosen = await f.speech.voice(f.signal);
    let count = 0;
    const refusal = { ok: false, error: { message: "private diagnostic" } };
    if (failure === "catalog") f.service.catalog = async () => refusal;
    f.service.transcribe = async () => {
      count++;
      if (failure === "abort") f.controller.abort();
      return failure === "transcribe"
        ? refusal
        : { ok: true, value: { text: failure === "blank" ? "  " : "late" } };
    };
    await assert.rejects(
      f.speech.transcribe("YQ==", chosen, f.signal),
      {
        catalog: /语音设置/,
        transcribe: /转写失败/,
        blank: /听清/,
        abort: { name: "AbortError" },
      }[failure],
    );
    assert.equal(count, failure === "catalog" ? 0 : 1);
  }
});

test("credential, quota, invalid audio and empty results never resend the clip", async () => {
  for (const code of [
    "sign-in-required",
    "api-key-invalid",
    "quota-exceeded",
    "invalid-audio",
    "empty",
  ]) {
    const f = fixture();
    const selected = await f.speech.voice(f.signal);
    const sent = [],
      notices = [];
    f.service.transcribe = async (request) => {
      sent.push(request);
      if (code === "empty") return { ok: true, value: { text: "   " } };
      if (code === "invalid-audio")
        return { ok: false, error: { code: "speech/invalid-audio" } };
      return {
        ok: false,
        error: {
          code: "speech/transcription-failed",
          details: { code, reason: "private" },
        },
      };
    };
    assert.equal(
      await f.speech.transcribe("YQ==", selected, f.signal, {
        turn: 1,
        notice: (...args) => notices.push(args),
      }),
      null,
    );
    assert.deepEqual(notices, [[code, 0, 1]]);
    assert.equal(sent.length, 1);
  }
});

test("a recognizer change during retry backoff blocks the next upload", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const selected = await f.speech.voice(f.signal);
  let calls = 0;
  f.service.transcribe = async () => {
    calls++;
    return {
      ok: false,
      error: {
        code: "speech/transcription-failed",
        details: { code: "timeout" },
      },
    };
  };
  const blocked = assert.rejects(
    f.speech.transcribe("YQ==", selected, f.signal, {}),
    /设置已改变/,
  );
  await flush();
  f.catalog.selection.providerId = "deepseek-asr";
  t.mock.timers.tick(400);
  await blocked;
  assert.equal(calls, 1);
});

test("stopping aborts the open audio stream before standby and a new gesture starts a fresh stream", async (t) => {
  const { runUnified } = require("../plugins/dsh-sky/src/unified");
  const {
    createUnifiedAudio,
  } = require("../plugins/dsh-sky/src/unified-audio");
  const f = fixture(),
    streams = [],
    events = [];
  let receive;
  const plugin = makePlugin(
    {},
    {
      createSpeech,
      runUnified,
      createMedia: () => ({ close: () => events.push("media closed") }),
      unifiedAudio: createUnifiedAudio({
        async openStreamAudio({ signal }) {
          assert.equal(events.at(-1), "status");
          assert.ok(streams.every((s) => s.aborted));
          streams.push(signal);
          signal.addEventListener("abort", () => events.push("track stopped"), {
            once: true,
          });
          return {
            close() {
              events.push("stream closed");
            },
          };
        },
      }),
      installPreferences: () => ({
        resetQuick() {},
        getSnapshot: () => ({ mode: "unified", background: true }),
        subscribe: () => () => {},
      }),
      connectWake: (fn) => {
        receive = fn;
        return {
          dispose() {},
          async post(method) {
            events.push(method);
          },
        };
      },
    },
  );
  plugin.apply({
    ...f.ctx,
    effect: (fn) => t.after(fn()),
    slots: { inject() {} },
  });
  for (const [index, source] of ["hotkey", "restart"].entries()) {
    const id = "palette" + index,
      job = "job" + index;
    receive({ action: "open", id, [source]: true });
    await flush();
    assert.equal(events.at(-1), "ready");
    assert.equal(streams.length, index);
    receive({ action: "unified", id, job });
    await flush();
    assert.equal(streams.length, index + 1);
    assert.equal(streams[index].aborted, false);
    receive({ action: "stop" });
    assert.equal(streams[index].aborted, true);
    receive({ action: "unified", id, job });
    await flush();
    assert.deepEqual(events.slice(-4), [
      "track stopped",
      "stream closed",
      "media closed",
      "stop",
    ]);
    assert.equal(streams.length, index + 1);
  }
  assert.deepEqual(f.uploads, []);
});

test("a synthetic mic recording defaults to a draft, and only explicit direct mode calls the independent assistant", async (t) => {
  for (const mode of ["draft", "direct", "live"]) {
    const f = fixture(),
      posts = [],
      captures = [];
    let receive;
    const plugin = makePlugin(
      {},
      {
        createSpeech,
        converse,
        captureVoice: async (input) => {
          captures.push(input);
          return "YQ==";
        },
        installPreferences: () => ({
          resetQuick() {},
          getSnapshot: () => ({
            background: true,
            direct: mode === "direct",
            directId: "palette",
          }),
        }),
        connectWake: (fn) => {
          receive = fn;
          return {
            dispose() {},
            post: async (method, event, options) => {
              posts.push({ method, data: options?.data });
              return { answer: "收到" };
            },
          };
        },
      },
    );
    plugin.apply({
      ...f.ctx,
      effect: (fn) => t.after(fn()),
      slots: { inject: () => {} },
    });
    receive({ action: "open", id: "palette" });
    await flush();
    if (mode === "live") {
      const transcribe = f.service.transcribe;
      f.service.transcribe = (...args) =>
        f.uploads.length
          ? Promise.resolve({ ok: true, value: { text: "结束对话" } })
          : transcribe(...args);
    }
    receive({
      action: mode === "live" ? "live" : "mic",
      id: "palette",
      job: "job",
    });
    await flush();
    assert.equal(captures.length, mode === "live" ? 2 : 1);
    for (const capture of captures) {
      assert.ok(capture.signal instanceof AbortSignal);
      assert.equal(capture.maxSeconds, 30);
      assert.equal(capture.handsFree, true);
    }
    const draft = mode === "draft";
    assert.deepEqual(
      posts.filter((p) => p.method === "ask").map((p) => p.data),
      draft ? [] : [{ text: "打开记事本" }],
    );
    assert.deepEqual(posts.at(-1), {
      method: "finish",
      data: draft
        ? { kind: "draft", text: "打开记事本" }
        : { kind: "reply", text: "收到" },
    });
  }
});
test("realtime requires a fresh voice selection and an acknowledged share before opening a stream", async (t) => {
  for (const mode of ["allowed", "decline", "switch", "external", "suspend"]) {
    const f = fixture();
    const log = [];
    const end = Promise.withResolvers();
    if (mode === "external") {
      f.catalog.providers[1].id = "third-party";
      f.catalog.selection.providerId = "third-party";
    }
    let receive;
    let stopSignal;
    const plugin = makePlugin(
      {},
      {
        createSpeech,
        installPreferences: () => ({
          resetQuick() {},
          getSnapshot: () => ({ background: true, motion: true }),
        }),
        createMedia: async () => ({
          close() {
            log.push("free");
          },
        }),
        connectWake: (fn) => {
          receive = fn;
          return {
            dispose() {},
            async post(method, event, opts) {
              log.push(method === "status" ? opts.state : method);
              if (method === "finish") log.push(opts.data.kind);
              if (method === "ask") {
                assert.equal(opts.data.turn, 1);
                return { answer: "屏幕说明。" };
              }
              return {};
            },
          };
        },
        openView: async ({ indicator, bridge, media }) => {
          assert.ok(media);
          await indicator("choosing");
          if (mode === "decline") throw Error("已拒绝窗口");
          if (mode === "switch")
            f.catalog.selection.providerId = "deepseek-asr";
          await indicator("sharing");
          return {
            bridge,
            close() {
              log.push("release");
            },
          };
        },
        askRealtime: require("../plugins/dsh-sky/src/realtime").askRealtime,
        realtime: async ({ view, signal, indicator, reply }) => {
          stopSignal = signal;
          await indicator("realtime");
          log.push("mic");
          if (mode === "suspend") return end.promise;
          const text = await view.bridge.ask(
            "问题",
            signal,
            { turn: 1, frames: [{}] },
            (s) => log.push(s),
          );
          reply(text);
        },
      },
    );
    plugin.apply({
      ...f.ctx,
      effect: (fn) => t.after(fn()),
      slots: { inject() {} },
    });
    receive({ action: "open", id: "palette" });
    await flush();
    receive({ action: "realtime", id: "palette", job: "test" });
    await flush();
    if (mode === "suspend") {
      receive({ action: "suspend" });
      assert.ok(stopSignal.aborted);
      end.resolve();
      await flush();
      assert.ok(log.includes("release"));
      assert.ok(!log.includes("ask"));
    } else if (mode === "allowed") {
      assert.deepEqual(log, [
        "ready",
        "choosing",
        "sharing",
        "realtime",
        "mic",
        "ask",
        "屏幕说明。",
        "release",
        "free",
        "finish",
        "reply",
      ]);
    } else {
      assert.ok(!log.includes("mic"));
      assert.ok(!log.includes("ask"));
      assert.equal(log.at(-1), "error");
    }
    assert.equal(f.uploads.length, 0);
  }
});
