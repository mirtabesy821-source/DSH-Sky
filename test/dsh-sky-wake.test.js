const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createWake, isDesktop } = require("../plugins/dsh-sky/wake.mjs");
const { connectWake } = require("../plugins/dsh-sky/src/wake.js");

function fixture(
  ask = async ({ text }) => text,
  control,
  prepare,
  appGrants,
  research,
) {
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
    control,
    prepare,
    undefined,
    appGrants,
    undefined,
    research,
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
test("an owner mode change cancels existing work but never creates an app grant", async (t) => {
  let current = "auto";
  const f = fixture(undefined, undefined, undefined, {
    list: () => [],
    controlMode: () => current,
    setControlMode(mode) {
      current = mode;
      return current;
    },
    rememberControl: assert.fail,
  });
  t.after(() => f.host.dispose());
  f.emit("ready");
  const post = (data, kind) =>
    f.fetch(
      f.host.route.path,
      {
        method: "POST",
        headers: {
          "x-dsh-sky-method": "setControlMode",
          "content-type": "application/json",
        },
        body: JSON.stringify(data),
      },
      kind,
    );
  const snapshot = async () =>
    (await f.fetch(f.host.route.path, { method: "GET", headers: {} })).json();
  assert.equal((await snapshot()).controlMode, "auto");
  assert.equal((await post({ mode: "full" }, "visitor")).status, 403);
  for (const request of [
    { mode: "invalid" },
    { mode: ["full"] },
    { mode: "full", approved: true },
    { mode: "full", app: "Example.exe" },
  ])
    assert.equal((await post(request)).status, 400);
  assert.equal(current, "auto");
  f.emit("wake");
  await flush();
  const result = await post({ mode: "full" });
  assert.equal((await result.json()).controlMode, "full");
  assert.equal(f.sent.at(-1).value, "close");
  assert.equal((await snapshot()).controlMode, "full");
  assert.equal((await post({ mode: "manual" })).status, 200);
  assert.equal(current, "manual");
});
test("only the owner can revoke a remembered app and the web bridge can never enroll it", async (t) => {
  const id = "d".repeat(64);
  const apps = [{ id, app: "chrome.exe" }];
  const grants = {
    list: () => apps,
    revoke(key) {
      assert.equal(key, id);
      apps.pop();
    },
  };
  const f = fixture(undefined, undefined, undefined, grants);
  t.after(() => f.host.dispose());
  f.emit("ready");
  const snapshots = [];
  const channel = connectWake(
    () => {},
    f.browser,
    undefined,
    (list) => snapshots.push(list),
  );
  t.after(() => channel.dispose());
  await flush();
  assert.deepEqual(snapshots.at(-1), apps);
  await assert.rejects(channel.post("rememberApp", {}, { data: { id } }));
  await assert.rejects(
    channel.post("revokeApp", {}, { data: { id, extra: true } }),
  );
  const guest = await f.fetch(
    f.host.route.path,
    {
      method: "POST",
      headers: {
        "x-dsh-sky-method": "revokeApp",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id }),
    },
    "visitor",
  );
  assert.equal(guest.status, 403);
  assert.equal(apps.length, 1);
  f.emit("wake");
  await flush();
  const response = await channel.post("revokeApp", {}, { data: { id } });
  assert.deepEqual(response.apps, []);
  assert.equal(f.sent.at(-1).value, "close");
  assert.equal(apps.length, 0);
});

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

function start(t, ask, control, prepare, research) {
  const f = fixture(ask, control, prepare, undefined, research);
  t.after(() => f.host.dispose());
  f.emit("ready");
  return f;
}
function connect(t, f, events) {
  const channel = connectWake((e) => events.push(e), f.browser);
  t.after(() => channel.dispose());
  return channel;
}
async function openControl(t, control, voice = "local", research) {
  const events = [],
    f = start(t, undefined, control, undefined, research),
    channel = connect(t, f, events);
  await flush();
  f.emit("wake");
  await flush();
  const open = events.at(-1);
  await channel.post("ready", open, { voice });
  return {
    f,
    channel,
    events,
    action: (action, text) => f.emit("action", { id: open.id, action, text }),
  };
}
test("opening the palette reserves a blank CUA connection only for its next control task", async (t) => {
  const created = [],
    used = [],
    closed = [];
  const f = start(
    t,
    undefined,
    async ({ prepared }) => {
      used.push(prepared);
      return "完成";
    },
    () => {
      const item = { close: () => closed.push(item) };
      created.push(item);
      return item;
    },
  );
  const open = () => {
    f.emit("wake");
    return f.sent.at(-1).id;
  };
  const action = (id, action) => f.emit("action", { action, id, text: "目标" });
  assert.equal(created.length, 0);
  const first = open();
  assert.equal(created.length, 1);
  assert.deepEqual(used, []);
  action(first, "control");
  await flush();
  action(first, "control");
  await flush();
  assert.deepEqual(used, [created[0], undefined]);
  action(first, "close");
  const second = open();
  action(second, "send");
  await flush();
  assert.ok(closed.includes(created[1]));
  action(second, "control");
  await flush();
  assert.equal(used[2], undefined);
  action(second, "close");
  open();
  f.emit("suspend");
  assert.ok(closed.includes(created[2]));
});

test("an unused handshake expires after 25 seconds without closing the palette", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let closed = 0;
  const calls = [];
  const f = start(
    t,
    undefined,
    async ({ prepared }) => {
      calls.push(prepared);
      return "完成";
    },
    () => ({ close: () => closed++ }),
  );
  f.emit("wake");
  const id = f.sent.at(-1).id;
  t.mock.timers.tick(24999);
  assert.equal(closed, 0);
  t.mock.timers.tick(1);
  assert.equal(closed, 1);
  f.emit("action", { id, action: "control", text: "目标" });
  await flush();
  assert.deepEqual(calls, [undefined]);
  assert.equal(closed, 1);
});

test("only progress from the active desktop task renews palette idle expiry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const completed = Promise.withResolvers();
  let task;
  const f = start(t, undefined, (options) => {
    task = options;
    return completed.promise;
  });
  f.emit("wake");
  const id = f.sent.at(-1).id;
  f.emit("action", { id, action: "control", text: "连续查看分页" });
  await flush();
  const receipt = { stepMs: 240000, modelMs: 500 };
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(240000);
    assert.equal(task.signal.aborted, false);
    task.onTiming(receipt);
  }
  completed.resolve("完成");
  await flush();
  assert.match(f.sent.at(-1).text, /完成\n3 步/);
  t.mock.timers.tick(599999);
  task.onTiming(receipt);
  assert.equal(f.sent.at(-1).value, "reply");
  t.mock.timers.tick(1);
  assert.equal(f.sent.at(-1).value, "close");
});

test("invalid step timing cannot keep an idle control job alive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let task;
  const f = start(t, undefined, (options) => {
    task = options;
    return new Promise((resolve) =>
      task.signal.addEventListener("abort", () => resolve("已停止")),
    );
  });
  f.emit("wake");
  const id = f.sent.at(-1).id;
  f.emit("action", { id, action: "control", text: "查看下一页" });
  await flush();
  t.mock.timers.tick(599999);
  assert.throws(() => task.onTiming({ stepMs: NaN, modelMs: -1 }), TypeError);
  t.mock.timers.tick(1);
  assert.equal(task.signal.aborted, true);
  await flush();
  assert.equal(f.sent.at(-1).value, "close");
});

test("typed native control is independent of speech and the ordinary ask route", async (t) => {
  const calls = [];
  const { f, channel, events, action } = await openControl(
    t,
    async ({ text, confirm, caption }) => {
      calls.push(text);
      caption("准备中");
      return (await confirm("操作？")) ? "完成" : "取消";
    },
    "off",
  );
  action("send", "问题");
  await flush();
  assert.equal(f.sent.at(-1).text, "问题");
  assert.equal(calls.length, 0);
  action("control", "打开 GitHub");
  await flush();
  assert.equal(f.sent.at(-1).text, "打开 GitHub");
  assert.equal(calls.length, 0);
  action("control", "查看下一页");
  await flush();
  assert.deepEqual(calls, ["查看下一页"]);
  assert.equal(events.length, 1);
  assert.equal(f.sent.at(-1).value, "confirm");
  await assert.rejects(channel.post("approve", events[0]));
  action("approve");
  await flush();
  assert.equal(f.sent.at(-1).text, "完成");
});
test("price comparisons need a one-use review and cannot borrow a desktop or visual grant", async (t) => {
  const runs = [];
  const { f, action } = await openControl(
    t,
    () => assert.fail("desktop"),
    "off",
    async (opts) => {
      runs.push(opts);
      return "独立报告";
    },
  );
  const text = "比较 RTX 4070 显卡报价";
  action("send", text);
  await flush();
  const first = f.sent.at(-1);
  assert.equal(first.value, "confirm");
  assert.match(first.text, /RTX 4070.*中关村.*宽泛.*算力之光.*计费.*保存/);
  assert.ok(first.approvalId);
  assert.equal(first.offerVisual, undefined);
  action("approve");
  await flush();
  assert.equal(runs.length, 0);
  f.emit("action", {
    action: "decline",
    id: first.id,
    approvalId: first.approvalId,
  });
  await flush();
  assert.equal(runs.length, 0);
  action("control", text);
  await flush();
  const second = f.sent.at(-1);
  assert.notEqual(second.approvalId, first.approvalId);
  f.emit("action", {
    action: "approve",
    id: first.id,
    approvalId: first.approvalId,
  });
  await flush();
  assert.equal(runs.length, 0);
  f.emit("action", {
    action: "approve",
    id: second.id,
    approvalId: second.approvalId,
  });
  await flush();
  assert.deepEqual(
    runs.map((r) => r.text),
    [text],
  );
  assert.equal(f.sent.at(-1).text, "独立报告");
});
test("a task-wide review and each risky action have separate one-use identifiers", async (t) => {
  const replies = [];
  const { f, action } = await openControl(t, async ({ confirm }) => {
    replies.push(
      await confirm("自主操控任务", {
        appGrant: true,
        taskGrant: true,
        offerVisual: true,
      }),
    );
    replies.push(await confirm("发送？", { taskGrant: true }));
    return "结束";
  });
  action("control", "自主操控，发送");
  await flush();
  const first = f.sent.at(-1);
  assert.ok(first.approvalId);
  assert.equal(first.rememberApp, undefined);
  action("approve");
  await flush();
  assert.deepEqual(replies, []);
  f.emit("action", {
    id: first.id,
    action: "approveVisual",
    approvalId: first.approvalId,
  });
  await flush();
  const high = f.sent.at(-1);
  assert.ok(high.approvalId);
  assert.notEqual(high.approvalId, first.approvalId);
  f.emit("action", {
    id: first.id,
    action: "approve",
    approvalId: first.approvalId,
  });
  await flush();
  assert.deepEqual(replies, ["visual"]);
  f.emit("action", {
    id: high.id,
    action: "decline",
    approvalId: high.approvalId,
  });
  await flush();
  assert.deepEqual(replies, ["visual", false]);
});
test("only a native visual grant is valid and it applies to a single app review", async (t) => {
  const replies = [];
  const { channel, f, action, events } = await openControl(
    t,
    async ({ confirm, onTiming }) => {
      replies.push(await confirm("授权「示例」", { offerVisual: true }));
      replies.push(await confirm("单独批准？"));
      onTiming({ stepMs: 1234, modelMs: 600 });
      return "结束";
    },
  );
  action("control", "查看目标");
  await flush();
  assert.equal(f.sent.at(-1).offerVisual, true);
  await assert.rejects(channel.post("approveVisual", events[0]));
  action("approveVisual");
  await flush();
  assert.deepEqual(replies, ["visual"]);
  action("approveVisual");
  await flush();
  assert.deepEqual(replies, ["visual", false]);
  assert.match(f.sent.at(-1).text, /1.23 秒/);
});
test("only a live native voice control job with an acknowledged listening indicator can submit one goal", async (t) => {
  const calls = [];
  const { channel, events, action } = await openControl(t, async ({ text }) => {
    calls.push(text);
    return "完成";
  });
  const submit = (event, data = { text: "目标" }) =>
    channel.post("control", event, { data });
  await assert.rejects(submit(events.at(-1)));
  action("mic");
  await flush();
  await assert.rejects(submit(events.at(-1)));
  await assert.rejects(
    channel.post("status", events.at(-1), { state: "controlling" }),
  );
  await channel.post("finish", events.at(-1), {
    data: { kind: "draft", text: "试试" },
  });
  action("controlMic");
  await flush();
  const job = events.at(-1);
  assert.equal(job.action, "controlMic");
  await assert.rejects(submit(job));
  for (const state of ["listening", "transcribing", "controlling"])
    await channel.post("status", job, { state });
  await assert.rejects(
    channel.post("ask", job, { data: { text: "打开微信" } }),
  );
  await assert.rejects(submit({ ...job, job: "other" }));
  const answers = await Promise.allSettled([submit(job), submit(job)]);
  assert.equal(answers.filter((r) => r.value?.answer === "完成").length, 1);
  await assert.rejects(submit(job));
  await channel.post("finish", job, { data: { kind: "reply", text: "完成" } });
  await assert.rejects(submit(job));
  assert.deepEqual(calls, ["目标"]);
});
test("disconnect during a voice task revokes it, including pending approval", async (t) => {
  let hostSignal;
  const { channel, events, action, f } = await openControl(
    t,
    async ({ signal, confirm }) => {
      hostSignal = signal;
      await confirm("允许？");
      return "迟到";
    },
  );
  action("controlMic");
  await flush();
  const job = events.at(-1);
  for (const state of ["listening", "transcribing", "controlling"])
    await channel.post("status", job, { state });
  const ctl = new AbortController();
  const pending = channel.post("control", job, {
    signal: ctl.signal,
    data: { text: "目标" },
  });
  await flush();
  assert.ok(hostSignal && !hostSignal.aborted);
  ctl.abort();
  await assert.rejects(pending);
  await flush();
  assert.equal(hostSignal.aborted, true);
  assert.equal(f.sent.at(-1).value, "close");
});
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
  assert.equal(open.hotkey, true);
  assert.deepEqual(
    f.sent.map((e) => e.value),
    ["open"],
  );
  await channel.post("ready", open, { voice: "cloud" });
  assert.equal(f.sent.at(-1).value, "ready");
  assert.equal(events.length, 1);
  f.emit("wake");
  await flush();
  assert.equal(f.cleared(), 1);
  assert.equal(events.at(-1).action, "stop");
  await assert.rejects(channel.post("ready", open, { voice: "cloud" }));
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
test("only confirmed continuous transcription phases accept a notice with turn zero", async (t) => {
  const { f, channel, events, action } = await openControl(t);
  for (const [mode, phases] of [
    ["live", { listening: false, transcribing: true, working: false }],
    ["chat", { choosing: false, seeing: false, sharing: true }],
    ["realtime", { choosing: false, sharing: false, realtime: true }],
    ["mic", { listening: false, transcribing: false }],
    [
      "controlMic",
      { listening: false, transcribing: false, controlling: false },
    ],
  ]) {
    action(mode);
    await flush();
    const event = events.at(-1);
    assert.equal(event.action, mode);
    const send = (turn = 0, code = "rate-limited") =>
      channel.post("voiceNotice", event, { data: { turn, code, attempt: 0 } });
    await assert.rejects(send());
    for (const [state, allowed] of Object.entries(phases)) {
      await channel.post("status", event, { state });
      const count = f.sent.length;
      await assert.rejects(send(1));
      if (!allowed) {
        await assert.rejects(send());
        assert.equal(f.sent.length, count);
        continue;
      }
      await send(0, "clear");
      assert.equal(f.sent.length, count);
      await send();
      assert.equal(f.sent.at(-1).value, "caption");
      assert.match(f.sent.at(-1).text, /请求过多.*再说/);
      await send(0, "clear");
      assert.equal(f.sent.at(-1).text, "");
      assert.equal(f.sent.length, count + 2);
    }
    await channel.post("finish", event, {
      data: { kind: "reply", text: "完成" },
    });
    await assert.rejects(send());
  }
});

test("the native meter follows capture phases across ordinary voice modes", async (t) => {
  const { f, channel, events, action } = await openControl(t);
  for (const [mode, phases] of [
    [
      "live",
      {
        listening: true,
        transcribing: false,
        working: false,
        sending: false,
        speaking: false,
        duplex: true,
      },
    ],
    [
      "chat",
      { choosing: false, sharing: false, seeing: true, sharingDuplex: true },
    ],
    ["realtime", { realtime: true }],
    ["controlMic", { listening: true, transcribing: false, controlling: true }],
  ]) {
    action(mode);
    await flush();
    const event = events.at(-1);
    assert.equal(event.action, mode);
    const level = (headers = {}) =>
      f.fetch(f.host.route.path, {
        method: "POST",
        headers: {
          "x-dsh-sky-method": "level",
          "x-dsh-sky-id": event.id,
          "x-dsh-sky-job": event.job,
          "x-dsh-sky-level": "14",
          ...headers,
        },
      });
    assert.equal((await level()).status, 409);
    for (const [state, enabled] of Object.entries(phases)) {
      await channel.post("status", event, { state });
      const count = f.sent.length;
      if (enabled)
        assert.equal((await level({ "content-length": "1024" })).status, 400);
      assert.equal((await level()).status, enabled ? 200 : 409);
      assert.deepEqual(
        f.sent.slice(count),
        enabled ? [{ type: "level", id: event.id, level: 14 }] : [],
      );
    }
    await channel.post("finish", event, {
      data: { kind: "reply", text: "完成" },
    });
    assert.equal((await level()).status, 409);
  }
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
  assert.equal(open.hotkey, false);
  await channel.post("ready", open, { voice: "local" });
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
  await channel.post("ready", events[0], { voice: "cloud", mode: "live" });
  f.emit("action", { action: "live", id: events[0].id });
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
