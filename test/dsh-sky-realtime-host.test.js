const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createWake } = require("../plugins/dsh-sky/wake.mjs");

const input = (turn) => ({
  turn,
  text: "看一下当前窗口",
  frames: [{ data: "synthetic" }],
  seq: 1,
  token: "confirmed",
});

async function fixture(t, voice = "local") {
  const worker = new EventEmitter(),
    sent = [],
    calls = [];
  const emit = (type, data) => worker.emit("message", { type, ...data });
  worker.postMessage = (message) => sent.push(message);
  const host = createWake(
    worker,
    {
      ask(options) {
        // Deliberately permit results after abort to exercise the host boundary.
        const result = Promise.withResolvers();
        calls.push({ ...options, answer: result.resolve });
        return result.promise;
      },
      clear() {},
    },
    {
      status() {},
      context(token, job) {
        return token === "confirmed" && host.active(job) ? { job } : null;
      },
    },
  );
  t.after(() => host.dispose());
  async function request(method, job, data, options = {}) {
    const req = {
      method: method === "poll" ? "GET" : "POST",
      headers: {
        "x-dsh-sky-since": "previous",
        "x-dsh-sky-method": method,
        "x-dsh-sky-id": job?.id,
        "x-dsh-sky-job": job?.job,
        "x-dsh-sky-voice": options.voice,
      },
      async *[Symbol.asyncIterator]() {
        if (options.delay) await options.delay;
        if (data) yield Buffer.from(JSON.stringify(data));
      },
    };
    let status, body;
    await host.route.handler(
      req,
      {
        writeHead(code) {
          status = code;
        },
        end(json) {
          body = JSON.parse(json);
        },
      },
      {
        principal: { kind: options.kind ?? "owner" },
        signal: new AbortController().signal,
      },
    );
    return { status, ...body };
  }
  function action(action) {
    emit("action", { id, action });
    return request("poll");
  }
  async function begin(job, turn) {
    const count = calls.length;
    const response = request("ask", job, input(turn));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, count + 1);
    return { ...calls.at(-1), response };
  }
  emit("ready");
  emit("wake");
  const { id } = await request("poll");
  assert.equal((await request("ready", { id }, null, { voice })).status, 200);
  return { host, sent, calls, request, action, begin };
}

test("the removed share action cannot start a task or block a voice question", async (t) => {
  const { action, calls } = await fixture(t);
  const ignored = await action("share");
  assert.equal(ignored.job, undefined);
  assert.equal(calls.length, 0);
  const job = await action("chat");
  assert.equal(job.action, "chat");
  assert.ok(job.job);
});

test("realtime requires an approved window, frames and valid turn numbers", async (t) => {
  const { request, action, calls } = await fixture(t);
  const job = await action("realtime");
  for (const turn of [undefined, null, -1, 0, 1.5, "1", 9]) {
    assert.equal((await request("ask", job, input(turn))).status, 422);
    for (const method of ["partial", "interrupt"])
      assert.equal(
        (await request(method, job, { turn, offset: 0 })).status,
        400,
      );
  }
  for (const patch of [
    { frames: [] },
    { frames: undefined },
    { token: "wrong" },
  ]) {
    const result = await request("ask", job, { ...input(1), ...patch });
    assert.equal(result.status, 422);
  }
  assert.equal(calls.length, 0);
});

test("at most eight increasing requests can generate replies, including interrupted turns", async (t) => {
  const { request, action, begin, calls } = await fixture(t);
  const job = await action("realtime");
  for (let turn = 1; turn <= 8; turn++) {
    const pending = await begin(job, turn);
    if (turn === 4) await request("interrupt", job, { turn });
    pending.answer("完成");
    assert.equal((await pending.response).status, turn === 4 ? 422 : 200);
    assert.equal((await request("ask", job, input(turn))).status, 422);
  }
  for (const turn of [2, 7, 9])
    assert.equal((await request("ask", job, input(turn))).status, 422);
  assert.equal(calls.length, 8);
});

test("an interrupted turn can finish late without publishing captions or releasing the replacement", async (t) => {
  const { host, request, action, begin, sent } = await fixture(t);
  const job = await action("realtime");
  const first = await begin(job, 1);
  first.onText("第一轮");
  assert.equal((await request("interrupt", job, { turn: 1 })).status, 200);
  assert.ok(first.signal.aborted);
  assert.ok(host.active(job.job));
  assert.equal(sent.at(-1).text, "");
  assert.equal((await request("ask", job, input(1))).status, 422);
  const next = await begin(job, 2);
  next.onText("新字幕");
  const count = sent.length;
  assert.equal((await request("interrupt", job, { turn: 1 })).status, 200);
  first.onText("迟到的字幕");
  first.answer("迟到的回答");
  assert.equal((await first.response).status, 422);
  assert.equal(sent.length, count);
  assert.equal(next.signal.aborted, false);
  assert.equal(
    (await request("partial", job, { turn: 1, offset: 0 })).delta,
    "",
  );
  assert.equal(
    (await request("partial", job, { turn: 2, offset: 0 })).delta,
    "新字幕",
  );
  next.answer("新回复");
  assert.equal((await next.response).answer, "新回复");
  assert.equal(sent.at(-1).text, "新回复");
});

test("an interrupt that wins a race with its own upload retires only that turn", async (t) => {
  const { request, action, begin, calls } = await fixture(t);
  const job = await action("realtime");
  const upload = Promise.withResolvers();
  const late = request("ask", job, input(1), { delay: upload.promise });
  assert.equal((await request("interrupt", job, { turn: 1 })).status, 200);
  upload.resolve();
  assert.equal((await late).status, 422);
  assert.equal(calls.length, 0);
  const next = await begin(job, 2);
  next.answer("有效");
  assert.equal((await next.response).answer, "有效");
});

test("a stopped job cannot leak text or control a new job, even inside the same palette", async (t) => {
  const { host, request, action, begin, sent } = await fixture(t);
  const job = await action("realtime");
  const old = await begin(job, 1);
  const delay = Promise.withResolvers();
  const delayed = request(
    "interrupt",
    job,
    { turn: 1 },
    { delay: delay.promise },
  );
  await request("finish", job, { kind: "reply", text: "结束" });
  assert.ok(old.signal.aborted);
  const next = await action("realtime");
  assert.equal(next.id, job.id);
  assert.notEqual(next.job, job.job);
  const active = await begin(next, 1);
  active.onText("当前");
  delay.resolve();
  assert.equal((await delayed).status, 409);
  const count = sent.length;
  old.onText("失效");
  old.answer("旧回复");
  assert.equal((await old.response).status, 422);
  assert.equal(sent.length, count);
  for (const method of ["partial", "interrupt", "stop"]) {
    const body = { turn: 1, offset: 0 };
    assert.equal((await request(method, job, body)).status, 409);
    assert.equal(
      (await request(method, next, body, { kind: "guest" })).status,
      403,
    );
  }
  assert.equal(active.signal.aborted, false);
  assert.equal((await request("stop", next)).status, 200);
  assert.ok(active.signal.aborted);
  assert.equal(host.describe(next.job), null);
  const closed = sent.length;
  active.onText("过期");
  active.answer("过期");
  assert.equal((await active.response).status, 422);
  assert.equal(sent.length, closed);
});

test("only native controls can start realtime, and the voice route stays pinned to the job", async (t) => {
  const muted = await fixture(t, "off");
  const failed = await muted.action("realtime");
  assert.equal(failed.action, "open");
  assert.equal(muted.sent.at(-1).value, "error");
  assert.equal(
    (await muted.request("ready", failed, null, { voice: "cloud" })).status,
    409,
  );
  assert.equal((await muted.action("realtime")).job, undefined);
  const { host, request, action } = await fixture(t, "cloud");
  const open = await request("poll");
  assert.equal((await request("realtime", open)).status, 409);
  const job = await action("realtime");
  assert.equal(job.action, "realtime");
  assert.ok(host.active(job.job));
  assert.equal(host.describe("stale"), null);
  assert.deepEqual(host.describe(job.job), { realtime: true, voice: "cloud" });
  assert.equal(
    (await request("ready", open, null, { voice: "local" })).status,
    409,
  );
  assert.deepEqual(host.describe(job.job), { realtime: true, voice: "cloud" });
  assert.equal((await action("realtime")).job, job.job);
  await request("finish", job, { kind: "reply", text: "结束" });
  assert.equal(host.describe(job.job), null);
  assert.equal(host.active(job.job), false);
});

test("partial reads are repeatable and only expose the requested turn's unread suffix", async (t) => {
  const { request, action, begin, calls } = await fixture(t);
  const job = await action("realtime");
  const pending = await begin(job, 1);
  assert.equal(pending.readOnly, true);
  assert.equal(pending.screen.job, job.job);
  assert.deepEqual(pending.frames, input(1).frames);
  const read = (turn, offset) => request("partial", job, { turn, offset });
  assert.equal((await read(1, 0)).delta, "");
  pending.onText("好😀");
  const first = await read(1, 0);
  assert.equal(first.delta, "好😀");
  pending.onText("，在左边。");
  for (let attempt = 0; attempt < 2; attempt++)
    assert.equal((await read(1, first.delta.length)).delta, "，在左边。");
  assert.equal((await read(2, 0)).delta, "");
  assert.equal((await read(1, 8192)).delta, "");
  for (const offset of [-1, 0.5, "1", 8193, undefined])
    assert.equal((await read(1, offset)).status, 400);
  assert.equal((await request("ask", job, input(1))).status, 422);
  assert.equal((await request("ask", job, input(2))).status, 422);
  assert.equal(calls.length, 1);
  pending.answer("好😀，在左边。");
  assert.equal((await pending.response).answer, "好😀，在左边。");
  assert.equal((await read(1, 0)).delta, "");
});

test("realtime controls cannot interrupt or monitor another mode", async (t) => {
  const { host, request, action, begin } = await fixture(t);
  const job = await action("chat");
  assert.deepEqual(host.describe(job.job), { realtime: false, voice: "local" });
  const active = await begin(job, undefined);
  assert.equal(active.readOnly, false);
  active.onText("普通对话");
  for (const method of ["partial", "interrupt"]) {
    const result = await request(method, job, { turn: 1, offset: 0 });
    assert.equal(result.status, 400);
    assert.equal(result.delta, undefined);
  }
  assert.equal(active.signal.aborted, false);
  active.answer("普通对话");
  assert.equal((await active.response).answer, "普通对话");
});

test("a future interrupt cannot skip a turn or retire the rest of the sharing budget", async (t) => {
  const { request, action, begin } = await fixture(t);
  const job = await action("realtime");
  assert.equal((await request("interrupt", job, { turn: 8 })).status, 409);
  const first = await begin(job, 1);
  for (const turn of [2, 8]) {
    assert.equal((await request("interrupt", job, { turn })).status, 409);
    assert.equal(first.signal.aborted, false);
  }
  first.answer("一");
  assert.equal((await first.response).answer, "一");
  const second = await begin(job, 2);
  second.answer("二");
  assert.equal((await second.response).answer, "二");
});
