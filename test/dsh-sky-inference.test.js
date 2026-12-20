const { test } = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const { infer, resolveModel } = require("../plugins/dsh-sky/inference.mjs");

const finish = (kind = "stop", code) => ({
  type: "finish",
  reason: { kind, failure: { code, message: "private provider diagnostic" } },
});
const delta = (text) => ({ type: "text-delta", index: 1, text });
const end = (text) => ({
  type: "block-end",
  index: 1,
  block: { type: "text", text },
});
// Only the host attachment service decodes image content. This fixture
// represents an encoded JPEG at the service boundary, not a real window.
const frame = { data: "/9j/4AD/2Q==", width: 320, height: 200, at: 12 };
function host() {
  const state = {
    choice: {
      provider: "deepseek-account",
      model: "demo",
      reasoningEffort: "off",
    },
    authorized: true,
    vision: true,
    chunks: [delta("你好"), finish()],
    calls: [],
    auth: [],
    batches: [],
  };
  const services = {
    agentDefaultModel: { currentSelection: () => ({ ...state.choice }) },
    deepseekAuth: {
      candidates(request) {
        state.auth.push(request);
        return [
          {
            configured: async () => state.authorized,
            resolve: () => assert.fail("no credential access"),
          },
        ];
      },
    },
    llm: {
      async resolveModelInfo(provider, id, signal) {
        signal.throwIfAborted();
        return {
          provider,
          id,
          inputModalities: state.vision ? ["text", "image"] : ["text"],
        };
      },
      async prepareCall(config, signal) {
        signal.throwIfAborted();
        return {
          config: { ...config, reasoningEffort: "off" },
          inputModalities: state.vision ? ["text", "image"] : ["text"],
          async *stream(options) {
            state.calls.push(options);
            for (const chunk of state.chunks) yield chunk;
          },
        };
      },
    },
    attachments: {
      async admitPromptContent(content) {
        state.batches.push(content);
        return content.map((part, i) =>
          part.type === "image"
            ? { type: "image", attachment: { attachmentId: "mock-" + i } }
            : part,
        );
      },
    },
  };
  const scope = {
    get(name) {
      assert.ok(Object.hasOwn(services, name), "unexpected host API: " + name);
      return services[name];
    },
  };
  return { scope, state, services };
}

test("the isolated action planner sees only bounded structured text on the configured DeepSeek route", async () => {
  const { scope, state } = host();
  const model = await resolveModel(scope);
  await infer(scope, { model, control: true, text: "x".repeat(4400) });
  assert.match(state.calls[0].system, /scrollable/);
  assert.equal(state.batches.length, 0);
  await assert.rejects(
    infer(scope, { model, control: true, frames: [frame], text: "x" }),
  );
  assert.equal(state.calls.length, 1);
});

test("semantic button selection cannot plan completion, typing or switching", async () => {
  const { scope, state } = host();
  const model = await resolveModel(scope);
  const options = {
    model,
    text: "选择表示展开的按钮",
    control: true,
    navigation: true,
  };
  await infer(scope, options);
  assert.match(state.calls[0].system, /Button/);
  assert.match(state.calls[0].system, /TabItem/);
  assert.match(state.calls[0].system, /"click"/);
  assert.match(state.calls[0].system, /"stop"/);
  assert.doesNotMatch(state.calls[0].system, /"done"|"type"|"switch"/);
  await assert.rejects(
    infer(scope, { ...options, visual: true, frames: [frame] }),
  );
  await assert.rejects(infer(scope, { ...options, control: false }));
  assert.equal(state.calls.length, 1);
});

test("only control requests choose the fastest supported effort and one approved visual frame", async () => {
  const { state, scope, services } = host();
  state.choice.reasoningEffort = "high";
  const info = services.llm.resolveModelInfo;
  services.llm.resolveModelInfo = async (...args) => ({
    ...(await info(...args)),
    reasoning: { efforts: [{ id: "high" }, { id: "off" }] },
  });
  const configs = [];
  const prepare = services.llm.prepareCall;
  services.llm.prepareCall = (config, ...args) => {
    configs.push(config);
    return prepare(config, ...args);
  };
  const model = await resolveModel(scope, undefined, true);
  const windowFrame = {
    mediaType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    width: 1,
    height: 1,
    at: 0,
  };
  const options = {
    control: true,
    model,
    text: "{}",
    frames: [windowFrame],
    visual: true,
  };
  await infer(scope, options);
  assert.equal(configs[0].reasoningEffort, "off");
  assert.equal(configs[0].maxTokens, 512);
  assert.match(state.calls[0].system, /point/);
  assert.equal(state.batches[0].at(-1).mediaType, "image/png");
  for (const patch of [
    { visual: false },
    { frames: [] },
    { frames: [windowFrame, windowFrame] },
    { frames: [{ ...windowFrame, data: "file:///private" }] },
  ])
    await assert.rejects(infer(scope, { ...options, ...patch }));
  assert.equal(state.calls.length, 1);
  await infer(scope, { model, text: "普通问答" });
  assert.equal(configs[1].reasoningEffort, "high");
  assert.equal(configs[1].maxTokens, 4096);
  let checks = 0;
  await assert.rejects(
    infer(scope, {
      ...options,
      beforeSubmit: () => {
        if (++checks === 2)
          throw Error("authorization revoked during attachment admission");
      },
    }),
  );
  assert.equal(checks, 2);
  assert.equal(state.calls.length, 2);
});
test("uses only the configured default model and supplied text history, streaming visible deltas once", async () => {
  const { scope, state } = host();
  const model = await resolveModel(scope);
  assert.deepEqual(model, {
    provider: "deepseek-account",
    model: "demo",
    vision: true,
  });
  assert.deepEqual(state.auth[0].accepts, ["account"]);
  state.chunks = [
    { type: "reasoning-delta", index: 0, text: "hidden" },
    delta("第一"),
    delta("步"),
    end("第一步"),
    { type: "block-end", index: 2, block: { type: "text", text: "完成" } },
    finish(),
  ];
  const streamed = [];
  const history = [
    { role: "user", text: "之前的问题" },
    { role: "assistant", text: "之前的回复" },
  ];
  assert.equal(
    await infer(scope, {
      model,
      text: "继续",
      history,
      onText: (text) => streamed.push(text),
    }),
    "第一步完成",
  );
  assert.deepEqual(streamed, ["第一", "步", "完成"]);
  const [call] = state.calls;
  assert.deepEqual(
    call.messages.map((m) => m.role),
    ["user", "assistant", "user"],
  );
  assert.deepEqual(
    call.messages.map((m) => m.content[0].text),
    ["之前的问题", "之前的回复", "继续"],
  );
  assert.deepEqual(call.messages[1].source, {
    kind: "model",
    provider: model.provider,
    model: model.model,
  });
  assert.equal(call.reasoningEffort, "off");
  assert.ok(!call.tools?.length);
  assert.ok(!("sessionId" in call));
  assert.ok(call.maxTokens > 0 && call.maxTokens <= 4096);
  assert.equal(state.batches.length, 0);
  await infer(scope, { model, text: "独立问题" });
  assert.equal(state.calls[1].messages.length, 1);
});

test("selects no alternate provider when the default is missing or not authorized", async () => {
  for (const [provider, kind, error] of [
    ["deepseek-account", "account", /登录/],
    ["deepseek-official", "api-key", /API Key/],
  ]) {
    const { scope, state } = host();
    state.authorized = false;
    state.choice.provider = provider;
    await assert.rejects(resolveModel(scope), error);
    assert.equal(state.auth.length, 1);
    assert.equal(state.auth[0].billing, kind);
  }
  const { scope, state } = host();
  state.choice = null;
  await assert.rejects(resolveModel(scope), /默认模型/);
});

test("vision uses the host's ordered attachment admission only for the current request", async () => {
  const { scope, state } = host();
  const model = await resolveModel(scope);
  const frames = [frame, { ...frame, at: 42 }, { ...frame, at: 89 }];
  assert.equal(
    await infer(scope, { model, text: "有什么变化？", frames }),
    "你好",
  );
  assert.equal(state.batches.length, 1);
  assert.deepEqual(
    state.batches[0].filter((p) => p.type === "image"),
    frames.map((f) => ({
      type: "image",
      mediaType: "image/jpeg",
      data: f.data,
    })),
  );
  const [call] = state.calls;
  assert.equal(call.messages.length, 1);
  const images = call.messages[0].content.filter((p) => p.type === "image");
  assert.equal(images.length, 3);
  assert.ok(images.every((p) => p.attachment?.attachmentId && !p.data));
  assert.match(call.system, /\[\[box:/);
  state.vision = false;
  await assert.rejects(infer(scope, { model, text: "看看", frames }), /图片/);
  assert.equal(state.batches.length, 1);
  assert.equal(state.calls.length, 1);
});

test("reject malformed or oversized inputs before storing images or starting the stream", async () => {
  const { scope, state } = host();
  const model = await resolveModel(scope);
  for (const bad of [
    { text: " " },
    { text: "a".repeat(5000) },
    { history: [{ role: "system", text: "unexpected" }] },
    { history: Array(100).fill({ role: "user", text: "many" }) },
    { frames: [frame, frame, frame, frame] },
    { frames: [{ ...frame, data: "not jpeg" }] },
    { frames: [{ ...frame, data: "/9j/4AD/2Q==  " }] },
    { frames: [{ ...frame, width: 1281 }] },
    { frames: [{ ...frame, height: 0 }] },
    { frames: [frame, { ...frame, at: 1 }] },
  ])
    await assert.rejects(infer(scope, { text: "看看", model, ...bad }));
  assert.equal(state.calls.length, 0);
  assert.equal(state.batches.length, 0);
});

test("default routing is checked again after asynchronous image admission", async () => {
  const { scope, services, state } = host();
  const model = await resolveModel(scope);
  const admit = services.attachments.admitPromptContent;
  services.attachments.admitPromptContent = (parts) => {
    state.choice.model = "changed";
    return admit(parts);
  };
  await assert.rejects(
    infer(scope, { model, text: "看看", frames: [frame] }),
    /模型/,
  );
  assert.equal(state.calls.length, 0);
});

test("six complete exchanges fit the conversation engine's history budget", async () => {
  const { scope, state } = host();
  const model = await resolveModel(scope);
  const history = Array.from({ length: 6 }, () => [
    { role: "user", text: "问".repeat(2000) },
    { role: "assistant", text: "答".repeat(4000) },
  ]).flat();
  await infer(scope, { model, text: "继续", history });
  assert.equal(state.calls[0].messages.length, 13);
  history[0].text += "？";
  await assert.rejects(
    infer(scope, { model, text: "继续", history }),
    /上下文/,
  );
});

test("a lower model token limit survives preparation", async () => {
  const { scope, services, state } = host();
  const model = await resolveModel(scope);
  const prepare = services.llm.prepareCall;
  services.llm.prepareCall = (config, signal, configure) => {
    const { provider, model, ...controls } = config;
    const next = configure(controls, { defaultMaxTokens: 768 });
    return prepare({ provider, model, ...next }, signal);
  };
  await infer(scope, { model, text: "建议" });
  assert.equal(state.calls[0].maxTokens, 768);
});

test("an interrupted attachment write never proceeds to model dispatch", async () => {
  const { scope, services, state } = host();
  const model = await resolveModel(scope);
  const entered = Promise.withResolvers(),
    pending = Promise.withResolvers();
  services.attachments.admitPromptContent = () => {
    entered.resolve();
    return pending.promise;
  };
  const controller = new AbortController();
  const call = infer(scope, {
    model,
    text: "看看",
    frames: [frame],
    signal: controller.signal,
  });
  await entered.promise;
  controller.abort();
  await assert.rejects(call, { name: "AbortError" });
  pending.resolve([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.calls.length, 0);
});

test("truncated streams, provider diagnostics, tool calls and hidden output never become replies", async () => {
  const { scope, services, state } = host();
  const model = await resolveModel(scope);
  for (const chunks of [
    [delta("partial")],
    [finish()],
    [delta("x".repeat(30000)), finish()],
    [delta("text"), finish("max-tokens")],
    [delta("text"), finish("tool-calls")],
    [{ type: "tool-call-delta", name: "shell" }, finish()],
    [{ type: "reasoning-delta", index: 0, text: "secret" }, finish()],
    [finish("error", "ACCOUNT_SIGN_IN_REQUIRED")],
    [finish("error", "MISSING_CREDENTIAL")],
    [finish("error", "other")],
  ]) {
    state.chunks = chunks;
    await assert.rejects(
      infer(scope, { text: "test", model }),
      (err) => !err.message.includes("private"),
    );
  }
  services.llm.prepareCall = () => {
    throw Error("private diagnostic");
  };
  await assert.rejects(
    infer(scope, { text: "test", model }),
    (err) => !err.message.includes("private"),
  );
});

test("abort settles promptly, signals the adapter, and never emits a late delta", async () => {
  const { scope, services } = host();
  const model = await resolveModel(scope);
  const pending = Promise.withResolvers(),
    entered = Promise.withResolvers();
  services.llm.prepareCall = async (config) => ({
    config,
    async *stream({ signal }) {
      entered.resolve(signal);
      await pending.promise;
      yield delta("late");
      yield finish();
    },
  });
  const control = new AbortController();
  const emitted = [];
  const reply = infer(scope, {
    text: "test",
    model,
    signal: control.signal,
    onText: (t) => emitted.push(t),
  });
  const adapter = await entered.promise;
  control.abort();
  await assert.rejects(reply, { name: "AbortError" });
  assert.ok(adapter.aborted);
  assert.equal(getEventListeners(control.signal, "abort").length, 0);
  pending.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(emitted, []);
});

test("timeout applies even if a provider never settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { scope, services } = host();
  services.llm.resolveModelInfo = () => new Promise(() => {});
  const lookup = resolveModel(scope);
  t.mock.timers.tick(70000);
  await assert.rejects(lookup, /超时/);
});
