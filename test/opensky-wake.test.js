const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createWake, isDesktop } = require("../plugins/opensky/wake.mjs");
const { connectWake } = require("../plugins/opensky/src/wake.js");

function fixture() {
  const worker = new EventEmitter();
  const sent = [];
  let focused = 0;
  worker.postMessage = (msg) => {
    sent.push(msg);
    if (msg.type === "status")
      queueMicrotask(() =>
        worker.emit("message", { type: "shown", value: msg.value }),
      );
  };
  const host = createWake(worker, () => {
    focused++;
  });
  function fetch(path, { method, headers, signal }, kind = "owner") {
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
    host.route.handler({ method, headers }, res, {
      principal: { kind },
      signal,
    });
    return pair.promise;
  }
  return { host, worker, sent, fetch, focused: () => focused };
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
test("authenticated control path accepts no commands, text, or arbitrary state", async () => {
  const f = fixture();
  const req = {
    method: "POST",
    headers: { "x-opensky-state": "listening" },
    signal: new AbortController().signal,
  };
  assert.equal(f.host.route.auth, "required");
  assert.equal((await f.fetch(f.host.route.path, req, "guest")).status, 403);
  for (const bad of ["wake", "hello", "SHELL", "listening\n"]) {
    const res = await f.fetch(f.host.route.path, {
      ...req,
      headers: { "x-opensky-state": bad },
    });
    assert.equal(res.status, 400);
  }
  assert.equal(f.sent.length, 0);
  f.host.dispose();
});
test("wake is native-only, never replayed, and stop interrupts a live conversation", async () => {
  const f = fixture();
  f.worker.emit("message", { type: "ready" });
  f.worker.emit("message", { type: "wake" });
  const actions = [];
  const channel = connectWake((action) => actions.push(action), {
    fetch: f.fetch,
    location: { protocol: "dsh-app:", hostname: "app" },
  });
  try {
    await flush();
    assert.equal(channel.getSnapshot(), "ready");
    assert.deepEqual(actions, []);
    f.worker.emit("message", { type: "wake" });
    await flush();
    assert.deepEqual(actions, ["wake"]);
    await channel.status("listening");
    assert.deepEqual(f.sent.at(-1), { type: "status", value: "listening" });
    f.worker.emit("message", { type: "wake" });
    await flush();
    assert.equal(actions.at(-1), "stop");
    assert.equal(f.focused(), 2);
    f.worker.emit("message", { type: "suspend" });
    await flush();
    assert.equal(actions.at(-1), "suspend");
    f.worker.emit("exit", 1);
    await flush();
    assert.equal(channel.getSnapshot(), "unsupported");
    await assert.rejects(channel.status("listening"));
  } finally {
    channel.dispose();
    f.host.dispose();
  }
});
test("non desktop contexts never request native services", () => {
  const c = connectWake(() => assert.fail(), {
    location: { protocol: "https:", hostname: "app" },
    fetch: () => assert.fail(),
  });
  assert.equal(c.getSnapshot(), "unsupported");
  c.dispose();
});
