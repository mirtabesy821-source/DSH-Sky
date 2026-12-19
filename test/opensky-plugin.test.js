const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.resolve(__dirname, "../plugins/opensky");
const { createBridge } = require("../plugins/opensky/src/session");
const { watchTurn } = require("../plugins/opensky/src/turn");

function harness() {
  const state = {
    sessionId: "primary",
    openState: "open",
    removed: false,
    subagent: null,
    running: false,
    pendingSubmissions: [],
    awaitingFirstTurn: false,
  };
  const main = {
    retainedBy: { mainView: 1 },
    projectionValues: { agentPreset: "standard" },
  };
  const received = [];
  const inbox = { "next-turn": [], "next-step": [] };
  const session = {
    getSnapshot: () => state,
    projections: {
      faceOf: (name) => ({
        getSnapshot: () =>
          name === "inbox" ? inbox : main.projectionValues[name],
      }),
    },
    async prompt(...args) {
      received.push(args);
      return { ok: true, value: { accepted: true } };
    },
    async cancel() {
      received.push("cancel");
      return { ok: true, value: { accepted: true } };
    },
  };
  const binding = { session };
  const catalog = {
    providers: [
      {
        id: "sensevoice-local",
        location: "host-local",
        preparation: { phase: "ready" },
      },
    ],
    selection: { providerId: "sensevoice-local", language: "zh" },
    maxAudioBytes: 4194304,
    maxDurationSeconds: 120,
  };
  const entries = [
    {
      moduleName: "@deepseek-ai/dsh-cua-windows",
      enabled: true,
      fiberPhase: "active",
    },
  ];
  const ctx = {
    get(name) {
      return this.remote[name.split(".")[1]];
    },
    sessions: {
      binding: (id) => (id === "primary" ? binding : undefined),
      list: { getSnapshot: () => ({ byId: { primary: main } }) },
      retainInfo: () => ({ getSnapshot: () => main }),
    },
    remote: {
      pluginInventory: { list: async () => ({ ok: true, value: { entries } }) },
      speech: {
        catalog: async () => ({ ok: true, value: catalog }),
        async transcribe(req) {
          received.push(req);
          return { ok: true, value: { text: "  打开记事本  " } };
        },
      },
    },
  };
  const bridge = createBridge(ctx, "primary");
  const signal = new AbortController().signal;
  return {
    state,
    main,
    received,
    session,
    inbox,
    catalog,
    entries,
    ctx,
    bridge,
    signal,
  };
}

test("Cordis exposes optional namespaces through ctx.get without a static injection", async () => {
  const f = harness();
  const speech = f.ctx.remote.speech;
  f.ctx.get = (name) =>
    name === "remote.speech"
      ? speech
      : { composed: async () => ({ ok: true, value: "standard" }) };
  delete f.main.projectionValues.agentPreset;
  for (const property of ["speech", "agentPresets"]) {
    Object.defineProperty(f.ctx.remote, property, {
      get() {
        throw Error("cannot get property without inject");
      },
    });
  }
  const voice = await f.bridge.voice(f.signal);
  assert.equal(
    await f.bridge.transcribe("YQ==", voice, f.signal),
    "打开记事本",
  );
  await f.bridge.desktop(f.signal);
});

test("native plugin submits text to this session without touching the composer or credentials", async () => {
  const { bridge, received, signal } = harness();
  await bridge.send("打开记事本", "queue", signal);
  assert.equal(received.length, 1);
  const [parts, mode, cancellation] = received[0];
  assert.equal(mode, "queue");
  assert.equal(cancellation, signal);
  assert.match(received[0][3], /^opensky:[a-f0-9-]{36}$/);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].type, "text");
  assert.match(parts[0].text, /电脑操作/);
  assert.match(parts[0].text, /打开记事本$/);
});

test("active turns accept explicit steering and stop, never a queued second instruction", async () => {
  const { bridge, state, received, signal } = harness();
  await assert.rejects(bridge.send("改成蓝色", "steer", signal));
  state.running = true;
  await assert.rejects(bridge.send("追加", "queue", signal));
  await bridge.send("改成蓝色", "steer", signal);
  assert.equal(received[0][1], "steer");
  assert.match(received[0][3], /^opensky:[a-f0-9-]{36}$/);
  await bridge.cancel();
  assert.equal(received[1], "cancel");
  state.running = false;
  await assert.rejects(bridge.cancel());
});

function trackedHarness(t) {
  const f = harness();
  const observers = new Set();
  const entries = [];
  const binding = f.ctx.sessions.binding("primary");
  binding.sessionId = "primary";
  binding.eventSource = {
    getSnapshot: () => ({ entries }),
    subscribe(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
  };
  f.session.subscribe = () => () => {};
  const send = async (active, beforeSubmit) => {
    const tracker = await f.bridge.send(
      "打开记事本",
      active ? "steer" : "queue",
      f.signal,
      watchTurn,
      beforeSubmit,
      active,
    );
    t.after(() => tracker.dispose());
    return tracker;
  };
  function admit(turn) {
    f.state.running = true;
    entries.push(
      { type: "event", event: { type: "turn/start", seq: 1, data: { turn } } },
      {
        type: "event",
        event: {
          type: "user/message",
          seq: 2,
          data: { source: { kind: "user", rpcId: f.received[0][3] } },
        },
      },
    );
    for (const fn of observers) fn();
  }
  return { ...f, send, admit };
}

test("live steering identifies the admitted turn, including turn zero, and retains stop ownership", async (t) => {
  for (const turn of [0, 31]) {
    const f = trackedHarness(t);
    const initial = await f.send();
    assert.equal(initial.turnNumber(), undefined);
    f.admit(turn);
    assert.equal(initial.turnNumber(), turn);
    const next = await f.send(initial);
    initial.dispose();
    const id = f.received[1][3];
    assert.match(id, new RegExp("^opensky:steer:" + turn + ":[a-f0-9-]{36}$"));
    assert.equal(next.turnNumber(), turn);
    f.inbox["next-step"].push({
      id: "queued",
      source: { kind: "user", rpcId: id },
    });
    f.session.updateQueue = async (...args) => {
      f.received.push(args);
      return { ok: true, value: { accepted: true } };
    };
    await next.stop();
    assert.deepEqual(f.received.slice(2), [
      ["queued", { kind: "remove" }],
      "cancel",
    ]);
  }
});

test("automatic steering rejects an unknown or unsafe turn before submitting", async (t) => {
  const f = trackedHarness(t);
  f.state.running = true;
  await assert.rejects(
    f.bridge.send("改成蓝色", "steer", f.signal, watchTurn),
    /未发送插话/,
  );
  for (const turn of [undefined, -1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      f.send({ owns: () => true, turnNumber: () => turn }),
      /未发送插话/,
    );
  }
  assert.deepEqual(f.received, []);
});

test("late submission and cancellation are never redirected to a replacement session", async (t) => {
  const f = trackedHarness(t);
  const initial = await f.send();
  f.admit(5);
  await assert.rejects(
    f.send(initial, () => {
      f.main.retainedBy.mainView = 0;
    }),
    /会话已切换/,
  );
  await assert.rejects(initial.stop(), /核对/);
  assert.equal(f.received.length, 1);
});

test("no prompt when computer use is off, chat-only, busy, hidden, cancelled or replaced", async () => {
  for (const change of [
    (f) => {
      f.entries[0].enabled = false;
    },
    (f) => {
      f.entries[0].fiberPhase = "failed";
    },
    (f) => {
      f.main.projectionValues.agentPreset = "chat";
    },
    (f) => {
      f.state.removed = true;
    },
    (f) => {
      f.state.subagent = {};
    },
    (f) => {
      f.inbox["next-turn"].push({});
    },
    (f) => {
      f.state.pendingSubmissions.push({});
    },
    (f) => {
      f.state.openState = "loading";
    },
    (f) => {
      f.main.retainedBy.mainView = 0;
    },
    (f) => {
      f.signal = AbortSignal.abort();
    },
    (f) => {
      f.ctx.sessions.binding = () => ({ session: f.session });
    },
  ]) {
    const f = harness();
    change(f);
    await assert.rejects(f.bridge.send("test", "queue", f.signal));
    assert.equal(f.received.length, 0);
  }
});

test("session change during inventory lookup prevents a late send", async () => {
  const f = harness();
  const send = f.bridge.send("test", "queue", f.signal);
  f.main.retainedBy.mainView = 0;
  await assert.rejects(send);
  assert.deepEqual(f.received, []);
});

test("a failed host receipt is surfaced without retry", async () => {
  const f = harness();
  let attempts = 0;
  f.session.prompt = async () => {
    attempts++;
    return { ok: false, error: { message: "secret diagnostic" } };
  };
  await assert.rejects(
    f.bridge.send("read", "queue", f.signal),
    (e) => !e.message.includes("secret"),
  );
  assert.equal(attempts, 1);
});

test("voice uses the chosen provider and yields an editable transcript without submitting it", async () => {
  const f = harness();
  const voice = await f.bridge.voice(f.signal);
  assert.equal(voice.cloud, false);
  assert.equal(
    await f.bridge.transcribe("YQ==", voice, f.signal),
    "打开记事本",
  );
  assert.deepEqual(f.received, [
    { providerId: "sensevoice-local", audioBase64: "YQ==", language: "zh" },
  ]);
});

test("a recognizer switch, missing service, oversized clip or stopped session cannot upload audio", async () => {
  for (const change of [
    (f) => {
      f.catalog.selection.providerId = "deepseek-asr";
    },
    (f) => {
      f.ctx.remote.speech = undefined;
    },
    (f) => {
      f.catalog.maxAudioBytes = 1;
    },
    (f) => {
      f.signal = AbortSignal.abort();
    },
    (f) => {
      f.main.retainedBy.mainView = 0;
    },
  ]) {
    const f = harness();
    const voice = await f.bridge.voice(f.signal);
    change(f);
    await assert.rejects(f.bridge.transcribe("YWJj", voice, f.signal));
    assert.equal(f.received.length, 0);
  }
});

test("a visual turn submits chronological JPEGs in the session attachment format", async () => {
  const f = harness();
  f.main.projectionValues.imageLimits = {
    mediaTypes: ["image/jpeg"],
    maxImagesPerMessage: 3,
    maxImageBytes: 8,
    maxMessageImageBytes: 12,
    maxImagePixels: 60,
    maxImageDimension: 12,
  };
  const binding = f.ctx.sessions.binding("primary");
  binding.eventSource = { subscribe() {}, getSnapshot() {} };
  f.session.subscribe = () => {};
  const frames = [100, 560, 970].map((at) => ({
    at,
    width: 8,
    height: 6,
    data: "YWJj",
  }));
  const ask = () =>
    f.bridge.send(
      "指出入口",
      "queue",
      f.signal,
      () => ({}),
      null,
      null,
      async () => ({
        frames,
      }),
    );
  await ask();
  const [parts, mode, , id] = f.received[0];
  assert.equal(mode, "queue");
  assert.match(id, /^opensky:view:/);
  assert.equal(parts.length, 7);
  assert.match(parts[0].text, /只读/);
  assert.match(parts[5].text, /970/);
  assert.deepEqual(parts[6], {
    type: "image",
    mediaType: "image/jpeg",
    data: "YWJj",
  });
  f.main.projectionValues.imageLimits.maxMessageImageBytes = 8;
  await assert.rejects(ask(), /附件/);
  assert.equal(f.received.length, 1);
});

test("installable bundle registers a session toolbar control via the DSH loader", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const patch = fs.readFileSync(
    path.join(root, manifest.dsh.bundle.patch),
    "utf8",
  );
  assert.ok(patch.includes(manifest.name));
  const client = fs.readFileSync(
    path.join(root, manifest.exports["./client"]),
    "utf8",
  );
  let definition, slot, command, dispose, section;
  vm.runInNewContext(client, {
    AbortController,
    window: {
      __ModuleLoader__: {
        load: (module) => {
          definition = module;
        },
      },
    },
  });
  assert.equal(definition.id, manifest.name);
  const plugin = definition.factory((name) => {
    assert.ok(["react", "react-dom"].includes(name));
    return {};
  });
  plugin.apply({
    effect(start) {
      dispose = start();
    },
    shortcuts: {
      register(entry) {
        command = entry;
        return () => {
          command = null;
        };
      },
    },
    slots: {
      inject: (name, fn) => fn(),
      register: (meta, component) => {
        if (meta.name === "conversation.input.right")
          slot = { meta, component };
        if (meta.name === "settings.section") section = meta;
      },
    },
  });
  assert.equal(slot.meta.name, "conversation.input.right");
  assert.equal(section.id, "opensky");
  assert.equal(typeof slot.component, "function");
  assert.ok(plugin.inject.includes("shortcuts"));
  assert.equal(command.id, "opensky.toggle");
  const binding = command.defaults["desktop:windows"];
  assert.equal(binding.code, "KeyL");
  assert.deepEqual([...binding.modifiers], ["primary", "shift"]);
  // No open conversation means that the command has no target.
  assert.equal(
    command.resolve({ region: "editable", modal: null }).status,
    "pass",
  );
  dispose();
  assert.equal(command, null);
});
