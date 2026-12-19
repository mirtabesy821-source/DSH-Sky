const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const { createVision } = require("../plugins/opensky/vision.mjs");
const { createViewer } = require("../plugins/opensky/view-worker.mjs");
const {
  openView,
  keyframes,
  cleanReply,
  observe,
} = require("../plugins/opensky/src/view.js");

function fixture(accept = true) {
  let value = 0,
    frames = 0;
  const target = { hwnd: 34n, pid: 1234, app: "Demo.exe" };
  const events = [];
  const dialogs = [];
  const viewer = createViewer(
    {
      select() {
        return target;
      },
      frame(current) {
        assert.equal(target, current);
        frames++;
        const rgba = new Uint8Array(160 * 96 * 4);
        for (let y = 16; y < 38; y++)
          rgba.fill(value, 4 * (160 * y + 32), 4 * (160 * y + 64));
        return { width: 160, height: 96, rgba };
      },
      dispose() {
        events.push("closed");
      },
    },
    {
      show(current, marks, ms) {
        assert.equal(target, current);
        events.push({ marks, ms });
        return true;
      },
      isVisible: () => true,
      clear: () => events.push("clear"),
      dispose: () => events.push("off"),
    },
    (window, model, mode) => {
      dialogs.push({ window, model, mode });
      return typeof accept === "function" ? accept() : accept;
    },
    { click: (_, target) => events.push({ clicked: target }) },
  );
  return {
    viewer,
    events,
    dialogs,
    change: () => {
      value = 255 - value;
    },
    frames: () => frames,
  };
}
const start = { type: "start", motion: true };
const sample = { type: "frame" };
const mark = { x: 110, y: 125, w: 80, h: 40 };
test("only a local approval admits frames; refuse late use after denial", () => {
  const f = fixture(false);
  assert.throws(() => f.viewer.handle(sample));
  assert.equal(f.viewer.handle(start).ok, false);
  assert.throws(() => f.viewer.handle(sample));
  assert.equal(f.frames(), 0);
});
test("repeat suppression, live change highlight and stale model geometry", () => {
  const f = fixture();
  f.viewer.handle(start);
  assert.equal(f.viewer.handle(sample).bytes.length, 12 + 160 * 96 * 4);
  assert.equal(f.viewer.handle(sample).bytes.length, 12);
  f.change();
  f.viewer.handle(sample);
  assert.equal(f.events.at(-1).ms, 650);
  f.viewer.handle({ type: "mark", seq: 1, marks: [mark] });
  assert.equal(f.events.at(-1).ms, 650);
  f.viewer.handle({ type: "mark", seq: 2, marks: [mark] });
  assert.deepEqual(f.events.at(-1), { marks: [mark], ms: 3800 });
  f.viewer.dispose();
  assert.throws(() => f.viewer.handle(sample));
});

test("coordinates must be entire lines, bounded integers and never actions", () => {
  const text = "点击右上角";
  const good = "[[box:110,125,80,40]]";
  assert.deepEqual(cleanReply(text + "\n" + good), { text, marks: [mark] });
  for (const input of [
    "[[box:-1,0,3,4]]",
    "[[box:100,5,901,4]]",
    "[[box:1,1,0,1]]",
    "[[box:2,4,3,2]] click",
    "<script>",
    "see " + good,
  ])
    assert.deepEqual(cleanReply(input).marks, []);
  assert.equal(cleanReply((good + "\n").repeat(8)).marks.length, 3);
});
test("memory holds a bounded window and sends oldest/middle/newest with actual timestamps", () => {
  const f = fixture();
  f.viewer.handle(start);
  const cache = keyframes(() => "/9j/");
  for (let t = 0; t < 30; t++) {
    f.change();
    cache.accept(f.viewer.handle(sample).bytes.buffer, t * 500);
  }
  assert.deepEqual(
    cache.take().map((k) => k.at),
    [6000, 10500, 14500],
  );
  cache.accept(f.viewer.handle(sample).bytes.buffer, 14600);
  assert.equal(cache.latest(), 30);
  cache.accept(f.viewer.handle(sample).bytes.buffer, 45000);
  assert.deepEqual(
    cache.take().map((k) => k.seq),
    [30],
  );
  assert.throws(() => cache.accept(new ArrayBuffer(4), 0));
  cache.clear();
  assert.throws(() => cache.take());
});

function host(allow = true, switchDuringCapture = false, options = {}) {
  const f = fixture(allow),
    worker = new EventEmitter(),
    token = randomUUID();
  const id = randomUUID();
  let model = { provider: options.provider ?? "p", model: "m", vision: true };
  let rejected = false;
  worker.postMessage = (message) => {
    if (message.type === "dispose") {
      f.viewer.dispose();
      queueMicrotask(() => worker.emit("exit"));
      return;
    }
    const result = f.viewer.handle(message);
    if (switchDuringCapture && message.type === "frame")
      model = { provider: "other", model: "m" };
    worker.emit("message", result);
  };
  const service = createVision(
    () => model,
    () => worker,
    (key) => key === id,
    (app) => {
      assert.equal(app, "Demo.exe");
      if (rejected) throw Error("拒绝访问");
    },
    () => model,
    options.describe &&
      ((key) => {
        assert.equal(key, id);
        return options.describe();
      }),
  );
  const call = (
    action,
    headers = {},
    owner = "owner",
    signal = new AbortController().signal,
  ) =>
    new Promise((resolve, reject) => {
      let status;
      const res = {
        writeHead(code) {
          status = code;
        },
        end(data) {
          resolve(new Response(data ?? null, { status }));
        },
      };
      service.route
        .handler(
          {
            method: "POST",
            headers: {
              "x-opensky-token": token,
              "x-opensky-job": id,
              "x-opensky-action": action,
              ...headers,
            },
          },
          res,
          { principal: { kind: owner }, signal },
        )
        .catch(reject);
    });
  return {
    ...f,
    call,
    service,
    id,
    token,
    block: () => {
      rejected = true;
    },
    changeModel: () => {
      model = { provider: "p", model: "other" };
    },
  };
}
test("realtime requires DeepSeek and a known transcription route before any capture dialog", async (t) => {
  for (const [provider, voice] of [
    ["p", "local"],
    ["deepseek-official", "off"],
    ["deepseek-account", "other"],
    ["deepseek-account", undefined],
  ]) {
    const f = host(true, false, {
      provider,
      describe: () => ({ realtime: true, voice }),
    });
    t.after(() => f.service.dispose());
    f.service.status("choosing");
    const response = await f.call("start", {
      "x-opensky-realtime": "0",
      "x-opensky-voice": "local",
    });
    assert.equal(response.status, 415);
    assert.deepEqual(f.dialogs, []);
    assert.equal(f.frames(), 0);
  }
});

test("only the host identifies realtime mode and the voice named in the native prompt", async (t) => {
  for (const [provider, voice] of [
    ["deepseek-account", "local"],
    ["deepseek-official", "cloud"],
  ]) {
    const mode = { realtime: true, voice };
    const f = host(true, false, { provider, describe: () => mode });
    t.after(() => f.service.dispose());
    f.service.status("choosing");
    assert.equal(
      (
        await f.call("start", {
          "x-opensky-realtime": "0",
          "x-opensky-voice": "off",
        })
      ).status,
      200,
    );
    assert.equal(f.dialogs[0].model, provider + " / m");
    assert.deepEqual(f.dialogs[0].mode, mode);
    assert.equal(f.frames(), 0);
    f.service.status("realtime");
    assert.equal((await f.call("frame")).status, 200);
    mode.voice = voice === "cloud" ? "local" : "cloud";
    assert.equal((await f.call("frame")).status, 412);
    assert.equal(f.frames(), 1);
    assert.ok(f.events.includes("closed"));
  }
});

test("a changed realtime route while confirming closes the source before it returns a single frame", async (t) => {
  const mode = { realtime: true, voice: "local" };
  const f = host(
    () => {
      mode.voice = "cloud";
      return true;
    },
    false,
    { provider: "deepseek-official", describe: () => mode },
  );
  t.after(() => f.service.dispose());
  f.service.status("choosing");
  assert.equal((await f.call("start")).status, 412);
  assert.equal(f.dialogs[0].mode.voice, "local");
  assert.equal(f.frames(), 0);
  assert.ok(f.events.includes("closed"));
});

test("request headers cannot turn an ordinary share into a realtime session", async (t) => {
  const f = host(true, false, {
    describe: () => ({ realtime: false, voice: "off" }),
  });
  t.after(() => f.service.dispose());
  f.service.status("choosing");
  assert.equal(
    (
      await f.call("start", {
        "x-opensky-realtime": "1",
        "x-opensky-voice": "cloud",
      })
    ).status,
    200,
  );
  assert.deepEqual(f.dialogs[0].mode, { realtime: false, voice: "off" });
  f.service.status("sharing");
  assert.equal((await f.call("frame")).status, 200);
});

test("owner, confirmed status, capability, token, model pin and hotkey stop all gate capture", async (t) => {
  const f = host();
  t.after(() => f.service.dispose());
  assert.equal((await f.call("start")).status, 409);
  f.service.status("choosing");
  assert.equal((await f.call("start", {}, "visitor")).status, 403);
  assert.equal(
    (await f.call("start", { "x-opensky-job": randomUUID() })).status,
    400,
  );
  assert.equal((await f.call("start")).status, 200);
  assert.equal((await f.call("frame")).status, 409);
  f.service.status("sharing");
  assert.equal(
    (await f.call("frame", { "x-opensky-token": randomUUID() })).status,
    403,
  );
  assert.equal((await f.call("frame")).status, 200);
  f.changeModel();
  assert.equal((await f.call("frame")).status, 412);
  assert.equal(f.frames(), 1);
  assert.equal(f.events.at(-1), "closed");
});
test("realtime marks can explain a target but never ask for or dispatch a click", async (t) => {
  const f = host(true, false, {
    provider: "deepseek-account",
    describe: () => ({ realtime: true, voice: "local" }),
  });
  t.after(() => f.service.dispose());
  f.service.status("choosing");
  assert.equal((await f.call("start")).status, 200);
  f.service.status("realtime");
  assert.equal((await f.call("frame")).status, 200);
  const view = f.service.context(f.token, f.id);
  view.remember(1, "示例\n[[box:110,125,80,40]]");
  assert.equal((await f.call("mark", { "x-opensky-seq": "1" })).status, 200);
  assert.deepEqual(f.events.at(-1), { marks: [mark], ms: 3800 });
  const reply = await view.click(
    -1,
    () => assert.fail("Unexpected click prompt"),
    new AbortController().signal,
  );
  assert.match(reply, /只读/);
  assert.ok(!f.events.some((e) => e.clicked));
});

test("a model switch during capture releases the source and withholds the image", async (t) => {
  const f = host(true, true);
  t.after(() => f.service.dispose());
  f.service.status("choosing");
  assert.equal((await f.call("start")).status, 200);
  f.service.status("sharing");
  const reply = await f.call("frame");
  assert.equal(reply.status, 412);
  assert.equal((await reply.arrayBuffer()).byteLength, 0);
  assert.equal(f.events.at(-1), "closed");
});
test("decline in native dialog releases all resources without a frame", async (t) => {
  const f = host(false);
  t.after(() => f.service.dispose());
  f.service.status("choosing");
  assert.equal((await f.call("start")).status, 406);
  assert.equal(f.frames(), 0);
});
test("renderer through owner route and worker: voice sends only on request, replies annotate current frames only", async (t) => {
  const f = host();
  t.after(() => f.service.dispose());
  const control = new AbortController(),
    prompts = [];
  const browser = {
    location: { protocol: "dsh-app:", hostname: "app" },
    fetch: async (path, opts) => {
      assert.equal(path, "/opensky/v4/view");
      return f.call(
        opts.headers["x-opensky-action"],
        opts.headers,
        "owner",
        opts.signal,
      );
    },
  };
  let late = false;
  const bridge = {
    async ask(text, signal, { frames, seq, token }) {
      prompts.push(frames);
      const reply = "右上方\n[[box:110,125,80,40]]";
      if (late) f.change();
      f.service.context(token, f.id).remember(seq, reply);
      return reply;
    },
  };
  const view = await openView({
    job: f.id,
    browser,
    bridge,
    check() {},
    fail: assert.fail,
    stage() {},
    indicator: f.service.status,
    signal: control.signal,
    motion: false,
    delay: async () => {},
    encode: () => "/9j/",
  });
  t.after(() => view.close());
  assert.equal(prompts.length, 0);
  f.change();
  const first = await view.bridge.ask("哪里", control.signal);
  assert.equal(first, "右上方");
  assert.equal(prompts[0].length, 2);
  assert.deepEqual(f.events.at(-1).marks, [mark]);
  assert.equal(view.changed(), false);
  late = true;
  await view.bridge.ask("然后呢", control.signal);
  assert.equal(view.changed(), true);
  assert.equal(f.events.at(-1), "clear");
  f.service.status("idle");
  assert.equal(f.events.at(-1), "closed");
  control.abort();
  assert.equal((await f.call("frame")).status, 403);
});
test("narration serializes model calls, waits when static and enforces the eight-turn cap", async () => {
  let sent = 0,
    paused = 0,
    busy = false,
    disposed = 0;
  const view = {
    changed: () => paused > 0,
    bridge: {
      async ask() {
        assert.equal(busy, false);
        busy = true;
        sent++;
        await Promise.resolve();
        busy = false;
        disposed++;
        return "变化";
      },
    },
  };
  await observe({
    view,
    signal: new AbortController().signal,
    check() {},
    stage() {},
    own() {},
    reply() {},
    delay: async (_, ms) => {
      if (ms === 500) paused++;
    },
  });
  assert.equal(paused, 1);
  assert.equal(sent, 8);
  assert.equal(disposed, 8);
});
async function offered(t) {
  const f = host();
  t.after(() => f.service.dispose());
  f.service.status("choosing");
  assert.equal((await f.call("start")).status, 200);
  f.service.status("sharing");
  assert.equal((await f.call("frame")).status, 200);
  const context = f.service.context(f.token, f.id);
  context.remember(1, "右上方\n[[box:110,125,80,40]]");
  return { ...f, context, signal: new AbortController().signal };
}
test("a mark belongs to the model and window, only one approved click can use it", async (t) => {
  const f = await offered(t);
  assert.equal(
    (
      await f.call("mark", {
        "x-opensky-mark": JSON.stringify({ seq: 1, marks: [mark] }),
      })
    ).status,
    400,
  );
  assert.equal((await f.call("click")).status, 400);
  let seen = 0;
  const approve = (msg) => {
    assert.match(msg, /Demo.exe/);
    seen++;
    return true;
  };
  assert.match(await f.context.click(-1, approve, f.signal), /投递/);
  assert.match(await f.context.click(-1, approve, f.signal), /请先/);
  assert.equal(seen, 1);
  assert.deepEqual(
    f.events.filter((e) => e.clicked),
    [{ clicked: mark }],
  );
});
test("changed frames and changed permission during the approval block a click", async (t) => {
  for (const change of ["pixels", "policy"]) {
    const f = await offered(t);
    await assert.rejects(
      f.context.click(
        -1,
        async () => {
          if (change === "pixels") {
            f.change();
            await f.call("frame");
          } else f.block();
          return true;
        },
        f.signal,
      ),
      /改变|拒绝/,
    );
    assert.ok(!f.events.some((e) => e.clicked));
  }
});
test("rejection and stop never deliver input", async (t) => {
  const f = await offered(t);
  assert.match(await f.context.click(0, () => false, f.signal), /取消/);
  assert.equal(f.events.at(-1), "clear");
  f.context.remember(1, "[[box:110,125,80,40]]");
  await assert.rejects(
    f.context.click(
      0,
      () => {
        f.service.status("idle");
        return true;
      },
      f.signal,
    ),
    /改变/,
  );
  assert.ok(!f.events.some((e) => e.clicked));
});
