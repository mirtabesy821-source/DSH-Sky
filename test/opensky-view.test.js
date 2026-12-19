const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const {
  createVision,
  resolveViewModel,
} = require("../plugins/opensky/vision.mjs");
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
  const target = { hwnd: 34n, pid: 1234 };
  const events = [];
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
      clear: () => events.push("clear"),
      dispose: () => events.push("off"),
    },
    () => accept,
  );
  return {
    viewer,
    events,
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

function host(allow = true, switchDuringCapture = false) {
  const f = fixture(allow),
    worker = new EventEmitter(),
    token = randomUUID();
  let model = { provider: "p", model: "m" };
  const agent = { model: { current: () => model } };
  const scope = {
    get: (name) =>
      name === "agents"
        ? { get: (id) => (id === "s" ? agent : null) }
        : { resolveModelInfo: () => ({ inputModalities: ["text", "image"] }) },
  };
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
    (id) => resolveViewModel(scope, id),
    () => worker,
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
              "x-opensky-session": "s",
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
    changeModel: () => {
      model = { provider: "p", model: "other" };
    },
  };
}
test("owner, confirmed status, capability, token, model pin and hotkey stop all gate capture", async (t) => {
  const f = host();
  t.after(() => f.service.dispose());
  assert.equal((await f.call("start")).status, 409);
  f.service.status("choosing");
  assert.equal((await f.call("start", {}, "visitor")).status, 403);
  assert.equal(
    (await f.call("start", { "x-opensky-session": "wrong" })).status,
    422,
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
      assert.equal(path, "/opensky/v3/view");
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
    current() {},
    async desktop() {},
    async send(...args) {
      prompts.push((await args[6]()).frames);
      args[4]();
      if (late) f.change();
      return {
        done: Promise.resolve({ text: "右上方\n[[box:110,125,80,40]]" }),
      };
    },
  };
  const view = await openView({
    sessionId: "s",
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
  const first = await view.bridge.send("哪里", "queue", control.signal);
  assert.deepEqual(await first.done, { text: "右上方" });
  assert.equal(prompts[0].length, 2);
  assert.deepEqual(f.events.at(-1).marks, [mark]);
  assert.equal(view.changed(), false);
  late = true;
  const second = await view.bridge.send("然后呢", "queue", control.signal);
  await second.done;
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
      async send() {
        assert.equal(busy, false);
        busy = true;
        sent++;
        return {
          done: Promise.resolve({ text: "变化" }),
          dispose() {
            busy = false;
            disposed++;
          },
        };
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
