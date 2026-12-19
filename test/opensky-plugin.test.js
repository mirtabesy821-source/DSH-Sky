const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.resolve(__dirname, "../plugins/opensky");
const { createBridge } = require("../plugins/opensky/src/session");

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
  await bridge.cancel();
  assert.equal(received[1], "cancel");
  state.running = false;
  await assert.rejects(bridge.cancel());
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
  let definition, slot, command, dispose;
  vm.runInNewContext(client, {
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
        slot = { meta, component };
      },
    },
  });
  assert.equal(slot.meta.name, "conversation.input.right");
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
