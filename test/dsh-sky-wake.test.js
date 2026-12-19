const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createWake, isDesktop } = require("../plugins/dsh-sky/wake.mjs");
const { connectWake } = require("../plugins/dsh-sky/src/wake.js");

function fixture(ask = async ({ text }) => text) {
  const worker = new EventEmitter();
  const sent = [];
  let cleared = 0;
  worker.postMessage = (msg) => {
    sent.push(msg);
    if (msg.type === "status")
      queueMicrotask(() =>
        worker.emit("message", { type: "shown", value: msg.value }),
      );
  };
  const host = createWake(
    worker,
    { ask, clear: () => cleared++ },
    {
      status() {},
      context() {
        return null;
      },
    },
  );
  function fetch(
    path,
    { method, headers, signal = new AbortController().signal, body },
    kind = "owner",
  ) {
    assert.equal(path, host.route.path);
    const res = new EventEmitter();
    const pair = Promise.withResolvers();
    res.writeHead = (code) => {
      res.statusCode = code;
    };
    res.end = (body) => {
      res.writableEnded = true;
      pair.resolve(new Response(body, { status: res.statusCode }));
    };
    signal.addEventListener(
      "abort",
      () => {
        res.emit("close");
        pair.reject(signal.reason);
      },
      { once: true },
    );
    host.route.handler(
      {
        method,
        headers,
        async *[Symbol.asyncIterator]() {
          if (body) yield Buffer.from(body);
        },
      },
      res,
      {
        principal: { kind },
        signal,
      },
    );
    return pair.promise;
  }
  return {
    host,
    worker,
    sent,
    fetch,
    cleared: () => cleared,
    emit: (type, data = {}) => worker.emit("message", { type, ...data }),
    browser: { location: { protocol: "dsh-app:", hostname: "app" }, fetch },
  };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
test("never install global shortcuts for a CLI, test or another app", () => {
  const p = {
    platform: "win32",
    connected: true,
    execPath: "D:\\Apps\\DeepSeek Harness.exe",
    argv: [
      "exe",
      "D:\\Apps\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js",
    ],
  };
  assert.equal(isDesktop(p), true);
  for (const patch of [
    { platform: "linux" },
    { argv: ["exe", "dsh.cmd"] },
    { connected: false },
    { execPath: "node.exe" },
  ])
    assert.equal(isDesktop({ ...p, ...patch }), false);
});

function start(t, ask) {
  const f = fixture(ask);
  t.after(() => f.host.dispose());
  f.emit("ready");
  return f;
}
function connect(t, f, events) {
  const channel = connectWake((e) => events.push(e), f.browser);
  t.after(() => channel.dispose());
  return channel;
}
test("opening from the OS requests only the palette, no focus or chat interface", async (t) => {
  const f = start(t),
    events = [];
  const channel = connect(t, f, events);
  await flush();
  assert.equal(channel.getSnapshot(), "ready");
  f.emit("wake");
  await flush();
  const open = events.at(-1);
  assert.equal(open.action, "open");
  assert.equal(open.quick, true);
  assert.deepEqual(
    f.sent.map((e) => e.value),
    ["open"],
  );
  await channel.post("ready", open, { voice: "cloud", quick: "0" });
  assert.equal(f.sent.at(-1).value, "ready");
  assert.equal(events.length, 1);
  f.emit("wake");
  await flush();
  assert.equal(f.cleared(), 1);
  assert.equal(events.at(-1).action, "stop");
  await assert.rejects(
    channel.post("ready", open, { voice: "cloud", quick: "1" }),
  );
});
test("typed invocation works without a renderer or any chat, approvals only via current native controls", async (t) => {
  const f = start(t, async ({ confirm, text, onText }) => {
    assert.equal(text, "打开微信");
    onText("processing");
    return (await confirm("打开微信？")) ? "allowed" : "blocked";
  });
  f.emit("wake");
  const id = f.sent[0].id;
  f.emit("action", { id, action: "send", text: "打开微信" });
  await flush();
  assert.equal(f.sent.at(-1).value, "confirm");
  const r = await f.fetch(f.host.route.path, {
    method: "POST",
    headers: { "x-dsh-sky-method": "approve", "x-dsh-sky-id": id },
  });
  assert.equal(r.status, 409);
  f.emit("action", { id: "expired", action: "approve" });
  await flush();
  assert.equal(f.sent.at(-1).value, "confirm");
  f.emit("action", { id, action: "decline" });
  await flush();
  assert.equal(f.sent.at(-1).text, "blocked");
  f.emit("action", { id, action: "send", text: "打开微信" });
  await flush();
  f.emit("action", { id, action: "approve" });
  await flush();
  assert.equal(f.sent.at(-1).text, "allowed");
});
test("owner-bound media operations require a native job and matching identity", async (t) => {
  const f = start(t),
    events = [];
  const channel = connect(t, f, events);
  await flush();
  const r = await f.fetch(
    f.host.route.path,
    { method: "POST", headers: { "x-dsh-sky-method": "open" } },
    "guest",
  );
  assert.equal(r.status, 403);
  await channel.post("open");
  await flush();
  const open = events[0];
  assert.equal(open.quick, false);
  await channel.post("ready", open, { voice: "local", quick: "1" });
  await assert.rejects(channel.post("ask", open, { data: { text: "no" } }));
  f.emit("action", { action: "live", id: open.id });
  await flush();
  const job = events.at(-1);
  assert.equal(job.action, "live");
  await channel.post("status", job, { state: "listening" });
  assert.equal(f.sent.at(-1).value, "listening");
  await assert.rejects(channel.post("status", job, { state: "invalid" }));
  const data = await channel.post("ask", job, { data: { text: "问题" } });
  assert.equal(data.answer, "问题");
  await channel.post("finish", job, { data: { kind: "reply" } });
  assert.equal(f.sent.at(-1).text, "问题");
  await assert.rejects(channel.post("ask", job, { data: { text: "late" } }));
});
test("hotkey interruption aborts only DSH-Sky, drops late output and clears short-term context", async (t) => {
  const late = Promise.withResolvers();
  let signal;
  const f = start(t, async (args) => {
    signal = args.signal;
    return late.promise;
  });
  f.emit("wake");
  const id = f.sent[0].id;
  f.emit("action", { action: "send", id, text: "hello" });
  await flush();
  assert.equal(signal.aborted, false);
  f.emit("wake");
  late.resolve("old");
  await flush();
  assert.equal(signal.aborted, true);
  assert.equal(f.sent.at(-1).value, "close");
  assert.equal(f.cleared(), 1);
});
test("connecting after capture began never replays it, session lock always closes the palette", async (t) => {
  const f = start(t),
    events = [];
  const channel = connect(t, f, events);
  await flush();
  f.emit("wake");
  await flush();
  await channel.post("ready", events[0], { voice: "cloud", quick: "1" });
  await flush();
  assert.equal(events.at(-1).action, "live");
  const next = [];
  connect(t, f, next);
  await flush();
  assert.equal(next.length, 0);
  f.emit("suspend");
  await flush();
  assert.equal(next[0].action, "suspend");
});
test("non-desktop pages do not connect", async () => {
  const channel = connectWake(assert.fail, {
    location: { protocol: "https:", hostname: "app" },
    fetch: assert.fail,
  });
  assert.equal(channel.getSnapshot(), "unsupported");
  await assert.rejects(channel.post("open"));
  channel.dispose();
});
