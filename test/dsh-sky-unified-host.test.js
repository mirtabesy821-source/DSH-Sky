const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createWake } = require("../plugins/dsh-sky/wake.mjs");
const { runUnified } = require("../plugins/dsh-sky/src/unified");

const tick = () => new Promise((resolve) => setImmediate(resolve));
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const frame = (turn) => ({
  turn,
  token: "approved",
  seq: 1,
  frames: [{ data: "synthetic" }],
});

async function fixture(t, { voice = "local", run, ask } = {}) {
  const worker = new EventEmitter();
  const sent = [],
    controls = [],
    questions = [],
    visible = [];
  const emit = (type, data) => worker.emit("message", { type, ...data });
  worker.postMessage = (message) => sent.push(message);
  const host = createWake(
    worker,
    {
      ask(options) {
        questions.push(options);
        return ask ? ask(options) : "模型回答中包含点击下一页。";
      },
      clear() {},
    },
    {
      status(label) {
        visible.push(label);
      },
      context(token, job) {
        return token === "approved" &&
          host.active(job) &&
          visible.at(-1) === "sharing"
          ? { job }
          : null;
      },
    },
    async (options) => {
      controls.push(options);
      return run ? run(options) : "动作已完成。";
    },
  );
  t.after(() => host.dispose());
  let id, job;
  async function request(method, data, options = {}) {
    const req = {
      method: method === "poll" ? "GET" : "POST",
      headers: {
        "x-dsh-sky-since": options.since ?? "previous",
        "x-dsh-sky-method": method,
        "x-dsh-sky-id": id,
        "x-dsh-sky-job": options.job ?? job,
        "x-dsh-sky-voice": voice,
        "x-dsh-sky-state": options.state,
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
        principal: { kind: options.principal ?? "owner" },
        signal: options.signal ?? new AbortController().signal,
      },
    );
    return { status, ...body };
  }
  const action = (action, approvalId) =>
    emit("action", { action, id, approvalId });
  const approval = () =>
    sent.findLast((m) => m.type === "palette" && m.value === "confirm");
  const shown = (value) => emit("shown", { value });
  async function status(state) {
    const response = request("status", null, { state });
    shown(state);
    return response;
  }
  async function start() {
    action("unified");
    const grant = approval();
    assert.match(grant.approvalId, uuid);
    action("approve", grant.approvalId);
    await tick();
    const event = await request("poll");
    assert.equal(event.action, "unified");
    job = event.job;
    assert.match(job, uuid);
    return job;
  }
  const edge = (turn) => request("voiceEdge", { turn });
  const turn = (turn, text) => request("voiceTurn", { turn, text });
  async function say(id, text) {
    assert.equal((await edge(id)).status, 200);
    return turn(id, text);
  }
  async function begin() {
    const key = await start();
    assert.equal((await status("unified")).status, 200);
    return key;
  }
  emit("ready");
  emit("wake");
  id = (await request("poll")).id;
  assert.equal((await request("ready")).status, 200);
  return {
    host,
    sent,
    controls,
    questions,
    visible,
    request,
    action,
    approval,
    status,
    shown,
    start,
    begin,
    edge,
    turn,
    say,
  };
}

test("a single listening loop can ask, share twice, mark and return to navigation", async (t) => {
  const h = await fixture(t);
  const job = await h.start();
  let opened = 0,
    closed = 0,
    loops = 0;
  await runUnified({
    job,
    signal: new AbortController().signal,
    check() {},
    verifyVoice() {},
    fail: assert.fail,
    async post(method, { state, data }) {
      const res =
        method === "status"
          ? await h.status(state)
          : await h.request(method, data);
      assert.equal(res.status, 200, JSON.stringify(res));
      return res;
    },
    async openView({ indicator, bridge }) {
      opened++;
      await indicator("choosing");
      await indicator("sharing");
      let batches = 0;
      return {
        close() {
          closed++;
        },
        bridge: {
          exhausted: () => batches === 8,
          ask: (text, signal) => bridge.ask(text, signal, frame(++batches)),
        },
      };
    },
    async unifiedAudio({ onSpeech, submit }) {
      loops++;
      let turn = 0;
      async function say(text) {
        await onSpeech(++turn);
        const result = await submit(text, turn);
        assert.ok(result.answer, text);
        return result;
      }
      await say("怎么切换窗口？");
      await say("共享窗口");
      await say("请框出搜索按钮");
      await say("点击标注");
      assert.equal(h.questions.at(-1).readOnly, false);
      await say("结束共享");
      assert.equal(h.host.active(job), false);
      assert.equal(closed, 1);
      await say("向下滚动");
      await say("看看这个窗口");
      await say("点击下一页");
      assert.equal(h.host.active(job), false);
      assert.equal(closed, 2);
      assert.equal((await say("停止")).ended, true);
    },
  });
  assert.equal(loops, 1);
  assert.equal(opened, 2);
  assert.deepEqual(
    h.controls.map((c) => c.text),
    ["向下滚动", "点击下一页"],
  );
  assert.equal(h.questions.length, 5);
});

test("only a native consent for the current prompt and a visible listening bar enable voice turns", async (t) => {
  const h = await fixture(t, { voice: "cloud" });
  h.action("unified");
  const prompt = h.approval();
  assert.match(prompt.approvalId, uuid);
  assert.match(prompt.text, /云端/);
  assert.match(prompt.text, /计费/);
  h.action("approve");
  h.action("approve", "stale");
  assert.notEqual(
    (await h.request("approve", { approvalId: prompt.approvalId })).status,
    200,
  );
  await tick();
  assert.equal((await h.request("poll")).action, "open");
  h.action("decline", prompt.approvalId);
  await tick();
  assert.equal((await h.request("poll")).job, undefined);
  const job = await h.start();
  assert.notEqual(h.approval().approvalId, prompt.approvalId);
  assert.equal((await h.request("poll", null, { since: "" })).action, "none");
  assert.equal((await h.edge(1)).status, 409);
  const listening = h.request("status", null, { state: "unified" });
  h.shown("working");
  assert.equal((await h.edge(1)).status, 409);
  h.shown("unified");
  assert.equal((await listening).status, 200);
  assert.equal(
    (await h.request("voiceEdge", { turn: 1 }, { principal: "guest" })).status,
    403,
  );
  assert.equal(
    (await h.request("voiceEdge", { turn: 1 }, { job: job + "x" })).status,
    409,
  );
  for (const method of ["ask", "control", "interrupt", "partial", "approve"]) {
    assert.equal(
      (await h.request(method, { turn: 1, text: "点击下一页" })).status,
      400,
    );
  }
  assert.equal(
    (await h.request("voiceEdge", { turn: 1, approve: true })).status,
    400,
  );
  assert.ok((await h.turn(1, "点击下一页")).status >= 400);
  assert.equal((await h.edge(1)).status, 200);
  assert.equal(
    (await h.request("voiceTurn", { turn: 1, text: "点击下一页", frames: [] }))
      .status,
    400,
  );
  assert.equal(h.controls.length, 0);
  assert.equal(h.questions.length, 0);
});

test("voice control cannot start without a provider or from an ordinary voice job", async (t) => {
  const muted = await fixture(t, { voice: "off" });
  muted.action("unified");
  assert.equal(muted.approval(), undefined);
  assert.equal((await muted.request("poll")).job, undefined);
  const h = await fixture(t);
  h.action("live");
  const { job } = await h.request("poll");
  assert.ok(job);
  assert.equal(
    (await h.request("status", null, { job, state: "unified" })).status,
    400,
  );
  for (const method of [
    "voiceEdge",
    "voiceTurn",
    "voiceView",
    "voiceRelease",
  ]) {
    assert.equal((await h.request(method, { turn: 1 }, { job })).status, 400);
  }
  assert.equal(h.controls.length, 0);
});

test("ordinary questions stay read-only, even when a reply contains a command", async (t) => {
  const h = await fixture(t);
  await h.begin();
  assert.equal((await h.say(1, "怎样点击下一页？")).status, 200);
  assert.equal((await h.say(2, "不要点击下一页。")).status, 200);
  assert.ok(h.questions.every((q) => q.readOnly && !q.screen));
  assert.equal(h.questions.length, 2);
  assert.equal(h.controls.length, 0);
  assert.equal((await h.say(3, "点击标注")).status, 200);
  assert.equal(h.controls.length, 0);
  assert.equal(h.questions.length, 2);
  assert.equal((await h.say(4, "打开记事本")).status, 200);
  assert.equal(h.questions.at(-1).readOnly, false);
  assert.equal(h.questions.at(-1).text, "打开记事本");
});

test("a new voice edge holds the old dispatch until a replacement cancels it", async (t) => {
  const gate = Promise.withResolvers(),
    dispatched = [];
  const h = await fixture(t, {
    async run({ text, beforeAction, signal }) {
      await gate.promise;
      await beforeAction(signal);
      dispatched.push(text);
      return text;
    },
  });
  await h.begin();
  const first = h.say(1, "在微信里搜索张三");
  await tick();
  assert.equal(h.controls.length, 1);
  assert.equal((await h.edge(2)).status, 200);
  gate.resolve();
  await tick();
  assert.deepEqual(dispatched, []);
  const second = await h.turn(2, "换成李四");
  assert.equal(second.status, 200);
  assert.equal((await first).superseded, true);
  assert.ok(h.controls[0].signal.aborted);
  assert.deepEqual(dispatched, ["在微信里搜索李四"]);
  assert.equal((await h.turn(1, "在微信里搜索张三")).superseded, true);
  assert.ok((await h.turn(2, "再点一次")).status >= 400);
  assert.equal(h.controls.length, 2);
});

test("a canceled approval cannot authorize the next command or its visual option", async (t) => {
  const decisions = [];
  const h = await fixture(t, {
    async run({ confirm, signal }) {
      const ok = await confirm("是否授权窗口？", {
        appGrant: true,
        offerVisual: true,
        voiceGrant: true,
      });
      decisions.push(ok);
      signal.throwIfAborted();
      return "已处理。";
    },
  });
  await h.begin();
  const initial = h.approval().approvalId;
  const first = h.say(1, "点击下一页");
  await tick();
  const old = h.approval();
  assert.notEqual(old.approvalId, initial);
  assert.match(old.approvalId, uuid);
  assert.equal(old.voiceGrant, true);
  await h.edge(2);
  assert.equal((await first).superseded, true);
  assert.ok(h.sent.some((m) => m.value === "cancelConfirm"));
  assert.deepEqual(decisions, [false]);
  const follow = h.turn(2, "改为点击上一页");
  await tick();
  const next = h.approval();
  assert.match(next.approvalId, uuid);
  assert.notEqual(next.approvalId, old.approvalId);
  h.action("approve", initial);
  h.action("approveVisual", old.approvalId);
  h.action("decline", old.approvalId);
  h.action("approve");
  await tick();
  assert.deepEqual(decisions, [false]);
  h.action("approve", next.approvalId);
  assert.equal((await follow).status, 200);
  assert.deepEqual(decisions, [false, true]);
});

async function share(h) {
  assert.equal((await h.say(1, "请标出搜索按钮")).view, true);
  assert.equal((await h.status("unifiedSharing")).status, 409);
  assert.equal((await h.status("unifiedChoosing")).status, 200);
  assert.equal((await h.status("unifiedSharing")).status, 200);
  const answer = await h.request("voiceView", frame(1));
  assert.equal(answer.status, 200);
  assert.equal(h.questions.at(-1).readOnly, true);
  assert.equal(h.questions.at(-1).seq, 1);
}
test("a shared question needs an approved view, control needs release and a new dispatch", async (t) => {
  const h = await fixture(t);
  const job = await h.begin();
  assert.equal(h.host.active(job), false);
  assert.equal((await h.status("unifiedChoosing")).status, 409);
  await share(h);
  assert.equal(h.host.active(job), true);
  assert.equal((await h.say(2, "这个图是什么意思？")).view, true);
  assert.equal((await h.request("voiceView", frame(2))).status, 200);
  assert.equal((await h.say(3, "点击第一个标注")).view, true);
  assert.equal((await h.request("voiceView", frame(3))).status, 200);
  assert.equal(h.questions.at(-1).readOnly, false);
  assert.equal(h.questions.at(-1).screen.job, job);
  assert.equal((await h.say(4, "向下滚动")).release, true);
  assert.equal(h.controls.length, 0);
  assert.equal((await h.status("unified")).status, 200);
  assert.equal(h.host.active(job), false);
  assert.equal(h.controls.length, 0);
  assert.equal((await h.request("voiceRelease", { turn: 4 })).status, 200);
  assert.equal(h.controls.length, 1);
  assert.equal(h.controls[0].text, "向下滚动");
  assert.ok((await h.request("voiceRelease", { turn: 4 })).status >= 400);
  assert.equal(h.controls.length, 1);
});

test("sending release before the native bar leaves sharing cannot issue a click", async (t) => {
  const h = await fixture(t);
  await h.begin();
  await share(h);
  assert.equal((await h.say(2, "点击下一页")).release, true);
  assert.ok((await h.request("voiceRelease", { turn: 2 })).status >= 400);
  assert.equal(h.controls.length, 0);
});

test("delayed speech payloads cannot overtake the next edge or inject a command", async (t) => {
  const h = await fixture(t);
  await h.begin();
  await h.edge(1);
  const body = Promise.withResolvers();
  const old = h.request(
    "voiceTurn",
    { turn: 1, text: "点击下一页" },
    { delay: body.promise },
  );
  assert.equal((await h.edge(2)).status, 200);
  body.resolve();
  assert.equal((await old).superseded, true);
  assert.equal((await h.turn(2, "点击上一页")).status, 200);
  assert.deepEqual(
    h.controls.map((x) => x.text),
    ["点击上一页"],
  );
});

test("a pending speech request disconnected by the renderer revokes control", async (t) => {
  const h = await fixture(t, {
    async run({ signal }) {
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
      signal.throwIfAborted();
    },
  });
  const job = await h.begin();
  const drop = new AbortController();
  await h.edge(1);
  const pending = h.request(
    "voiceTurn",
    { turn: 1, text: "点击下一页" },
    { signal: drop.signal },
  );
  await tick();
  assert.equal(h.controls.length, 1);
  drop.abort();
  assert.equal((await pending).status, 409);
  assert.ok(h.controls[0].signal.aborted);
  assert.equal(h.host.describe(job), null);
  assert.equal((await h.request("poll")).action, "suspend");
});

test("a forged window token cannot unlock vision and an extra field cannot approve a click", async (t) => {
  const h = await fixture(t);
  await h.begin();
  assert.equal((await h.say(1, "看看当前屏幕")).view, true);
  assert.equal((await h.status("unifiedChoosing")).status, 200);
  assert.equal((await h.status("unifiedSharing")).status, 200);
  assert.equal(
    (await h.request("voiceView", { ...frame(1), approve: true })).status,
    400,
  );
  assert.ok(
    (await h.request("voiceView", { ...frame(1), token: "wrong-window" }))
      .status >= 400,
  );
  assert.equal(h.questions.length, 0);
  assert.equal(h.controls.length, 0);
});

test("a spoken stop immediately releases the shared view even if renderer finish is late", async (t) => {
  const h = await fixture(t);
  const job = await h.begin();
  await share(h);
  assert.ok(h.host.active(job));
  const result = await h.say(2, "停止");
  assert.ok(result.ended);
  assert.equal(h.visible.at(-1), "idle");
  assert.equal(h.host.active(job), false);
  assert.equal((await h.status("unified")).status, 409);
  assert.equal((await h.edge(3)).status, 409);
  assert.equal((await h.turn(3, "点击下一页")).status, 409);
  assert.equal((await h.request("voiceView", frame(3))).status, 409);
  assert.equal(h.questions.length, 1);
  assert.equal(h.controls.length, 0);
  assert.equal((await h.request("finish", { kind: "reply" })).status, 200);
  assert.equal(h.host.describe(job), null);
});

test("a late native status acknowledgment cannot rearm window selection after voice stop", async (t) => {
  const h = await fixture(t);
  const job = await h.begin();
  assert.equal((await h.say(1, "共享窗口")).view, true);
  const pending = h.request("status", null, { state: "unifiedChoosing" });
  assert.ok((await h.say(2, "停止")).ended);
  h.shown("unifiedChoosing");
  assert.ok((await pending).status >= 400);
  assert.equal(h.host.active(job), false);
  assert.equal(h.visible.at(-1), "idle");
});

test("stopping retires the job and a new session gets new grants", async (t) => {
  const h = await fixture(t);
  const job = await h.begin();
  assert.equal((await h.say(1, "点击下一页")).status, 200);
  assert.equal((await h.say(2, "结束语音操控")).ended, true);
  assert.ok((await h.edge(3)).status >= 400);
  assert.equal((await h.request("finish", { kind: "reply" })).status, 200);
  assert.equal(h.host.describe(job), null);
  const next = await h.begin();
  assert.notEqual(next, job);
  assert.equal(
    (await h.request("voiceEdge", { turn: 1 }, { job })).status,
    409,
  );
  assert.equal((await h.say(1, "点击下一页")).status, 200);
  assert.notEqual(h.controls[1].voiceGrants, h.controls[0].voiceGrants);
  assert.equal((await h.request("stop")).status, 200);
  assert.equal(h.host.describe(next), null);
  assert.equal(h.visible.at(-1), "idle");
});
