const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createVoiceConsent } = require("../plugins/dsh-sky/voice-consent.mjs");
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

function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-sky-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { get: (key) => (key === "profileContext" ? { dir } : null) };
}

async function fixture(
  t,
  {
    voice = "local",
    mode = "unified",
    run,
    ask,
    classify,
    research,
    idle = false,
    scope = profile(t),
  } = {},
) {
  const worker = new EventEmitter();
  const clear = t.mock.fn();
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
      clear,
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
    undefined,
    createVoiceConsent(scope),
    undefined,
    classify,
    research,
  );
  t.after(() => host.dispose());
  let id, job;
  async function request(method, data, options = {}) {
    const req = {
      method: method === "poll" ? "GET" : "POST",
      headers: {
        "x-dsh-sky-since": options.since ?? "previous",
        "x-dsh-sky-method": method,
        "x-dsh-sky-id": options.id ?? id,
        "x-dsh-sky-job": options.job ?? job,
        "x-dsh-sky-voice": options.voice ?? voice,
        "x-dsh-sky-mode": options.mode ?? mode,
        "x-dsh-sky-language": options.language ?? "auto",
        "x-dsh-sky-provider":
          options.provider ??
          (voice === "cloud" ? "deepseek-asr" : "sensevoice-local"),
        "x-dsh-sky-intent": options.intent,
        "x-dsh-sky-state": options.state,
        "x-dsh-sky-level": options.level,
      },
      async *[Symbol.asyncIterator]() {
        if (options.delay) await options.delay;
        if (data) yield Buffer.from(JSON.stringify(data));
      },
    };
    let status;
    const result = Promise.withResolvers();
    const res = Object.assign(new EventEmitter(), {
      writeHead(code) {
        status = code;
      },
      end(json) {
        result.resolve({ status, ...JSON.parse(json) });
      },
    });
    await host.route.handler(req, res, {
      principal: { kind: options.principal ?? "owner" },
      signal: options.signal ?? new AbortController().signal,
    });
    return result.promise;
  }
  const action = (action, approvalId) =>
    emit("action", { action, id, approvalId });
  const approval = () =>
    sent.findLast(
      (m) => m.type === "palette" && m.id === id && m.value === "confirm",
    );
  const shown = (value) => emit("shown", { value });
  async function status(state) {
    const response = request("status", null, { state });
    shown(state);
    return response;
  }
  async function open({ toolbar = false, intent, restartFrom } = {}) {
    job = undefined;
    if (toolbar) {
      assert.equal((await request("open", null, { intent })).status, 200);
    } else if (restartFrom) {
      emit("action", { action: "restart", id: restartFrom });
    } else emit("wake");
    const event = await request("poll");
    assert.equal(event.action, "open");
    if (restartFrom) {
      assert.equal(event.restart, true);
      assert.notEqual(event.id, id);
      assert.notEqual(event.id, restartFrom);
    } else {
      assert.equal(event.hotkey, !toolbar);
      assert.equal(event.intent, intent);
    }
    assert.match(event.id, uuid);
    id = event.id;
    return id;
  }
  async function ready(options) {
    assert.equal((await request("ready", null, options)).status, 200);
  }
  async function start() {
    const grant = approval();
    assert.equal(grant.onboarding, true);
    assert.match(grant.approvalId, uuid);
    action("approve", grant.approvalId);
    await tick();
    return session();
  }
  async function session() {
    const event = await request("poll");
    assert.equal(event.action, "unified");
    assert.equal(event.id, id);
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
  if (!idle) {
    await open();
    await ready();
  }
  return {
    host,
    emit,
    clear,
    sent,
    controls,
    questions,
    visible,
    request,
    action,
    approval,
    status,
    shown,
    open,
    ready,
    session,
    start,
    begin,
    edge,
    turn,
    say,
  };
}

test("a voice comparison owns a fresh approval, follows the pause gate and stops on replacement", async (t) => {
  const pending = Promise.withResolvers(),
    calls = [];
  const h = await fixture(t, {
    research: async (params) => {
      calls.push(params);
      await pending.promise;
      await params.beforeAction();
      return "比价完成";
    },
  });
  await h.begin();
  const turn = h.say(1, "帮我对比目前市面上5090显卡的价格");
  await tick();
  const current = h.approval();
  assert.match(current.text, /比价/);
  assert.equal(calls.length, 0);
  h.action("approve", current.approvalId);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(h.controls.length + h.questions.length, 0);
  await h.edge(2);
  pending.resolve();
  await tick();
  assert.equal(calls[0].signal.aborted, false);
  assert.match((await h.turn(2, "取消任务")).answer, /取消/);
  await turn;
  assert.equal(calls[0].signal.aborted, true);
});
test("resuming research returns the original report to the current utterance only", async (t) => {
  const pause = Promise.withResolvers();
  const h = await fixture(t, {
    research: async ({ beforeAction, caption }) => {
      await pause.promise;
      await beforeAction();
      caption("继续核价");
      return "原报告已保存";
    },
  });
  await h.begin();
  const original = h.say(1, "对比5090价格");
  await tick();
  h.action("approve", h.approval().approvalId);
  await tick();
  assert.match((await h.say(2, "暂停")).answer, /暂停/);
  pause.resolve();
  await tick();
  assert.equal((await h.say(3, "继续")).answer, "原报告已保存");
  assert.equal((await original).superseded, true);
  assert.ok(h.sent.some((m) => m.text === "继续核价"));
});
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
  assert.equal((await h.request("poll")).consent, "off");
  await h.open();
  await h.ready();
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

test("only a fresh wake uses remembered consent, including after Harness restarts", async (t) => {
  const scope = profile(t);
  const first = await fixture(t, { scope, idle: true, voice: "cloud" });
  const intent = randomUUID();
  await first.open({ toolbar: true, intent });
  await first.ready({ intent });
  assert.equal(first.approval().voice, "cloud");
  assert.equal((await first.request("poll")).consent, "off");
  assert.equal((await first.request("ready", null, { intent })).status, 409);
  const old = await first.begin();
  first.host.dispose();

  const h = await fixture(t, { scope, idle: true, voice: "cloud" });
  const startup = await h.request("poll", null, { since: "" });
  assert.equal(startup.action, "none");
  assert.equal(startup.consent, "cloud");
  assert.equal(h.sent.length, 0);
  assert.equal((await h.request("ready", null, { intent })).status, 409);
  await h.open();
  await h.ready();
  assert.equal(h.approval(), undefined);
  const job = await h.session();
  assert.notEqual(job, old);
  assert.equal((await h.request("ready")).status, 409);
  assert.equal((await h.request("poll", null, { since: "" })).action, "none");
  assert.equal((await h.edge(1)).status, 409);
  assert.equal((await h.status("unified")).status, 200);
  assert.equal((await h.edge(1)).status, 200);
  assert.equal((await h.request("stop")).status, 200);
  assert.equal((await h.request("poll")).consent, "cloud");
});

test("toolbar wake requires a matching gesture, even with a saved grant", async (t) => {
  const h = await fixture(t);
  await h.begin();
  h.action("close");
  for (const intent of ["forged", "-".repeat(36), "0".repeat(36)]) {
    assert.equal((await h.request("open", null, { intent })).status, 400);
  }
  for (const [sent, returned] of [
    [undefined, undefined],
    [randomUUID(), undefined],
    [randomUUID(), randomUUID()],
  ]) {
    await h.open({ toolbar: true, intent: sent });
    await h.ready({ intent: returned });
    assert.equal(h.sent.at(-1).value, "error");
    assert.equal(h.approval(), undefined);
    assert.equal((await h.request("poll")).job, undefined);
    assert.equal(
      (await h.request("ready", null, { intent: sent })).status,
      409,
    );
    h.action("close");
  }
  const intent = randomUUID();
  await h.open({ toolbar: true, intent });
  await h.ready({ intent });
  assert.equal(h.approval(), undefined);
  await h.session();
});

test("revoking stops the session, refreshes pending polls and retires the native prompt", async (t) => {
  const scope = profile(t);
  const h = await fixture(t, { scope });
  const oldPrompt = h.approval();
  const job = await h.begin();
  assert.equal(
    (await h.request("revoke", null, { principal: "guest" })).status,
    403,
  );
  const { cursor, consent } = await h.request("poll");
  assert.equal(consent, "local");
  const waiting = h.request("poll", null, { since: cursor });
  assert.equal((await h.request("revoke")).status, 200);
  const update = await waiting;
  assert.equal(update.action, "stop");
  assert.equal(update.consent, "off");
  assert.equal(h.host.describe(job), null);
  assert.equal(h.visible.at(-1), "idle");
  assert.equal((await h.edge(1)).status, 409);
  assert.equal(createVoiceConsent(scope).status(), "off");
  await h.open();
  await h.ready();
  const next = h.approval();
  assert.notEqual(next.approvalId, oldPrompt.approvalId);
  h.action("approve", oldPrompt.approvalId);
  await tick();
  assert.equal((await h.request("poll")).job, undefined);
  assert.equal((await h.request("revoke")).status, 200);
  h.action("approve", next.approvalId);
  await tick();
  assert.equal(createVoiceConsent(scope).status(), "off");
});

test("changing language or transcription location invalidates the old grant before asking again", async (t) => {
  for (const options of [
    { language: "zh" },
    { voice: "cloud", provider: "deepseek-asr" },
  ]) {
    const scope = profile(t);
    const h = await fixture(t, { scope });
    await h.start();
    h.action("close");
    await h.open();
    await h.ready(options);
    const prompt = h.approval();
    assert.equal(prompt.onboarding, true);
    assert.equal(prompt.voice, options.voice ?? "local");
    assert.match(prompt.text, options.voice ? /云端/ : /本机/);
    assert.equal(createVoiceConsent(scope).status(), "off");
    h.action("decline", prompt.approvalId);
    await tick();
    await h.open();
    await h.ready();
    assert.equal(h.approval().onboarding, true);
    assert.equal((await h.request("poll")).job, undefined);
  }
});

test("blocking background listening and selecting other modes never auto-start with a grant", async (t) => {
  const h = await fixture(t);
  await h.start();
  h.action("close");
  for (const mode of [
    "blocked",
    "text",
    "mic",
    "control",
    "live",
    "view",
    "realtime",
  ]) {
    await h.open();
    await h.ready({ mode });
    const palette = h.sent.at(-1);
    if (mode === "blocked") {
      assert.equal(palette.value, "error");
      assert.match(palette.text, /跨应用继续听/);
    } else {
      assert.equal(palette.value, "ready");
      assert.equal(palette.mode, mode);
    }
    h.action("unified");
    assert.equal(h.approval(), undefined);
    const event = await h.request("poll");
    assert.equal(event.job, undefined);
    assert.equal(event.consent, "local");
    h.action("close");
  }
  const { cursor } = await h.request("poll");
  const waiting = h.request("poll", null, { since: cursor });
  assert.equal((await h.request("revoke")).status, 200);
  assert.equal((await waiting).consent, "off");
});

test("rejected, stale or delayed handshakes cannot start a session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const h = await fixture(t, { idle: true });
  const id = await h.open();
  assert.equal((await h.request("ready", null, { mode: "bad" })).status, 400);
  assert.equal((await h.request("ready", null, { voice: "bad" })).status, 400);
  assert.equal(
    (await h.request("ready", null, { principal: "guest" })).status,
    403,
  );
  h.action("close");
  await h.open();
  assert.equal((await h.request("ready", null, { id })).status, 409);
  await h.ready({ provider: "deepseek-asr", voice: "local" });
  assert.equal(h.sent.at(-1).value, "error");
  assert.equal(h.approval(), undefined);
  h.action("close");
  await h.open();
  await h.ready();
  await h.start();
  h.action("close");
  await h.open();
  t.mock.timers.tick(8001);
  assert.equal((await h.request("ready")).status, 409);
  assert.equal(h.sent.at(-1).value, "error");
  assert.equal((await h.request("poll")).job, undefined);
  h.action("close");
  await h.open();
  // The machine may have slept before the handshake timer could run.
  t.mock.timers.setTime(Date.now() + 8001);
  await h.ready();
  assert.equal(h.sent.at(-1).value, "error");
  assert.equal((await h.request("poll")).job, undefined);
});

test("a visual approval can never stand in for first-use voice consent", async (t) => {
  const h = await fixture(t);
  const prompt = h.approval();
  assert.equal(prompt.offerVisual, undefined);
  assert.equal(prompt.appGrant, undefined);
  h.action("approveVisual", prompt.approvalId);
  await tick();
  const event = await h.request("poll");
  assert.equal(event.job, undefined);
  assert.equal(event.consent, "off");
});

test("voice control cannot start without a provider or from an ordinary voice job", async (t) => {
  const muted = await fixture(t, { voice: "off" });
  muted.action("unified");
  assert.equal(muted.approval(), undefined);
  assert.equal((await muted.request("poll")).job, undefined);
  const h = await fixture(t, { mode: "live" });
  h.action("unified");
  assert.equal(h.approval(), undefined);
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

test("an unresolved UI request can only propose its verbatim transcript for one native approval", async (t) => {
  const classify = t.mock.fn(async () => true);
  const h = await fixture(t, { classify });
  await h.begin();
  const original = "麻烦把这个页面的内容按时间排好。";
  const request = h.say(1, original);
  await tick();
  assert.equal(classify.mock.callCount(), 1);
  const args = classify.mock.calls[0].arguments;
  assert.equal(args.length, 2);
  assert.equal(args[0], original);
  assert.ok(args[1] instanceof AbortSignal);
  const prompt = h.approval();
  assert.ok(prompt.text.includes(original));
  assert.equal(prompt.appGrant, undefined);
  assert.equal(prompt.offerVisual, undefined);
  assert.equal(h.controls.length, 0);
  h.action("approve", prompt.approvalId);
  assert.equal((await request).status, 200);
  assert.equal(h.controls.length, 1);
  assert.equal(h.controls[0].text, original);
  assert.equal(h.controls[0].general, true);
  const second = h.say(2, "请把界面切成深色");
  await tick();
  const next = h.approval();
  assert.notEqual(next.approvalId, prompt.approvalId);
  h.action("approve", prompt.approvalId);
  h.action("decline", next.approvalId);
  assert.match((await second).answer, /未操作/);
  assert.equal(h.controls.length, 1);
  assert.equal(h.questions.length, 0);
});

test("chat, long transcripts and shared questions cannot acquire control", async (t) => {
  const classify = t.mock.fn(async () => false);
  const h = await fixture(t, { classify });
  await h.begin();
  const initial = h.approval();
  const question = "帮我调大网页上的字";
  const long = question + "一".repeat(90);
  await h.say(1, question);
  await h.say(2, long);
  assert.equal(classify.mock.callCount(), 1);
  assert.deepEqual(
    h.questions.map((q) => q.text),
    [question, long],
  );
  assert.ok(h.questions.every((q) => q.readOnly && !q.screen));
  assert.equal(h.approval(), initial);
  assert.equal(h.controls.length, 0);

  const shared = await fixture(t, { classify });
  await shared.begin();
  await share(shared);
  assert.equal((await shared.say(2, question)).view, true);
  await shared.request("voiceView", frame(2));
  assert.equal(shared.questions.at(-1).text, question);
  assert.equal(shared.questions.at(-1).readOnly, true);
  assert.equal(shared.controls.length, 0);
  assert.equal(classify.mock.callCount(), 1);
});

test("speech retires pending intent calls and approvals before a correction", async (t) => {
  const gate = Promise.withResolvers();
  const classify = t.mock.fn(async () => gate.promise);
  const h = await fixture(t, { classify });
  await h.begin();
  const initial = h.approval();
  const first = h.say(1, "帮我调大网页上的字");
  await tick();
  await h.edge(2);
  assert.ok(classify.mock.calls[0].arguments[1].aborted);
  gate.resolve(true);
  assert.ok((await first).superseded);
  assert.equal(h.approval(), initial);
  const second = h.turn(2, "请把界面切成深色");
  await tick();
  const stale = h.approval();
  assert.notEqual(stale, initial);
  await h.edge(3);
  assert.ok((await second).superseded);
  h.action("approve", stale.approvalId);
  await h.turn(3, "改为点击上一页");
  assert.deepEqual(
    h.controls.map((c) => c.text),
    ["点击上一页"],
  );
});

test("a classifier cannot supply an action or a rewritten task", async (t) => {
  const h = await fixture(t, {
    classify: async () => ({ text: "点击下一页", kind: "control" }),
  });
  await h.begin();
  const initial = h.approval();
  const result = await h.say(1, "帮我调大网页上的字");
  assert.equal(result.status, 422);
  assert.equal(h.approval(), initial);
  assert.equal(h.controls.length, 0);
  assert.equal(h.questions.length, 0);
});

test("launch Chrome then open GitHub on the same confirmed voice job without searching for github.exe", async (t) => {
  const { createEngine } = require("../plugins/dsh-sky/engine.mjs");
  const { launch, parseLaunch } = require("../plugins/dsh-sky/actions.mjs");
  const file = "C:\\Apps\\chrome.exe";
  const scope = {
    get: () => ({
      applications: async () => ({
        blockedApps: [],
        allowedApps: [],
        persistentAvailable: true,
      }),
    }),
  };
  const launched = [];
  let allowed;
  const host = {
    current: () => ({
      app: "chrome.exe",
      path: file,
      hwnd: 22n,
      pid: 23,
      tid: 24,
      started: 25n,
      title: "New Tab",
      klass: "Chrome_WidgetWin_1",
    }),
    resolve: async () => [
      { path: file, publisher: "Google LLC", original: "chrome.exe" },
    ],
    dispatch: async (path, args = []) => launched.push([path, args]),
  };
  const engine = createEngine(scope, {
    appGrants: {
      identify: (path) => ({ path, id: path }),
      allows: (id) => id.path === allowed,
      remember: (id) => {
        allowed = id.path;
      },
    },
    launch: (scope, intent, signal, _, access) =>
      launch(scope, intent, signal, host, access),
    parseLaunch,
    infer: assert.fail,
    resolveModel: assert.fail,
  });
  const h = await fixture(t, { ask: engine.ask });
  const job = await h.begin();
  const first = h.say(1, "打开谷歌浏览器");
  await tick();
  const grant = h.approval();
  assert.equal(grant.rememberApp, true);
  h.action("approve", grant.approvalId);
  assert.equal((await first).status, 200);
  const offset = h.sent.length;
  const next = await h.say(2, "打开 GitHub。");
  assert.match(next.answer, /已请求.*GitHub/);
  assert.deepEqual(launched, [
    [file, []],
    [file, ["https://github.com/"]],
  ]);
  assert.equal(h.controls.length, 0);
  assert.equal((await h.say(3, "点击 GitHub")).status, 200);
  assert.deepEqual(
    h.controls.map((c) => c.text),
    ["点击 GitHub"],
  );
  assert.equal(
    h.sent.slice(offset).some((m) => m.value === "confirm"),
    false,
  );
  assert.equal((await h.request("poll")).job, job);
});

test("Chrome approval and a missing link stay on the same voice job without opening the text panel", async (t) => {
  let allowed = false;
  const h = await fixture(t, {
    async ask({ text, confirm }) {
      assert.equal(text, "打开谷歌浏览器");
      if (!allowed)
        allowed = await confirm("记住 Chrome 的普通应用授权？", {
          appGrant: true,
          rememberApp: true,
        });
      return allowed ? "已请求启动。" : "已取消。";
    },
    async run({ text }) {
      assert.equal(allowed, true);
      if (text === "点击 GitHub")
        throw Object.assign(Error("redacted"), {
          code: "DSH_SKY_TARGET_MISSING",
        });
      assert.equal(text, "点击 Explore");
      return "已点击 Explore。";
    },
  });
  const job = await h.begin();
  const launch = h.say(1, "打开谷歌浏览器");
  await tick();
  const grant = h.approval();
  assert.equal(grant.rememberApp, true);
  assert.match(grant.approvalId, uuid);
  h.action("approve", grant.approvalId);
  assert.equal((await launch).status, 200);
  const offset = h.sent.length;
  const missed = await h.say(2, "点击 GitHub");
  assert.equal(missed.status, 200);
  assert.match(missed.answer, /没有找到指定控件.*仍在听/);
  assert.equal((await h.request("poll")).job, job);
  assert.equal((await h.say(3, "点击 Explore")).answer, "已点击 Explore。");
  assert.equal((await h.say(4, "打开谷歌浏览器")).status, 200);
  assert.equal((await h.request("poll")).job, job);
  assert.equal(
    h.sent
      .slice(offset)
      .some((m) => ["error", "draft", "close", "confirm"].includes(m.value)),
    false,
  );
  assert.deepEqual(
    h.controls.map((c) => c.text),
    ["点击 GitHub", "点击 Explore"],
  );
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
  assert.equal(h.sent.at(-1).text, "已暂停后续操作");
  const send = (code, attempt) =>
    h.request("voiceNotice", { turn: 2, code, attempt });
  const count = h.sent.length;
  await send("clear", 0);
  assert.equal(h.sent.length, count);
  assert.equal((await send("service-error", 1)).status, 200);
  assert.match(h.sent.at(-1).text, /已暂停后续操作.*重试/);
  gate.resolve();
  await tick();
  assert.deepEqual(dispatched, []);
  assert.equal((await send("clear", 0)).status, 200);
  assert.equal(h.sent.at(-1).text, "已暂停后续操作");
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
  const late = await h.request("voiceNotice", {
    turn: 1,
    code: "timeout",
    attempt: 2,
  });
  assert.equal(late.status, 409);
  assert.equal(h.sent.at(-1), old);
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
async function standby(h) {
  const active = await h.request("poll");
  const cleared = h.clear.mock.callCount();
  const waiting = h.request("poll", null, { since: active.cursor });
  h.action("stop");
  const event = await waiting;
  assert.equal(event.action, "stop");
  assert.equal(event.job, undefined);
  assert.equal(h.host.describe(active.job), null);
  assert.ok(h.clear.mock.callCount() > cleared);
  assert.equal(h.visible.at(-1), "idle");
  const capsule = h.sent.findLast((m) => m.type === "palette");
  assert.equal(capsule.value, "open");
  assert.equal(capsule.mode, "standby");
  assert.equal(capsule.voice, "off");
  assert.match(capsule.id, uuid);
  assert.notEqual(capsule.id, active.id);
  return capsule.id;
}

test("only the active speech edge can report a transcription problem in the native caption", async (t) => {
  const h = await fixture(t);
  const notice = { turn: 1, code: "timeout", attempt: 1 };
  const send = (override, options) =>
    h.request("voiceNotice", { ...notice, ...override }, options);
  const job = await h.begin();
  assert.ok((await send()).status >= 400);
  await h.edge(1);
  const before = h.sent.length;
  assert.equal((await send({}, { principal: "guest" })).status, 403);
  assert.equal((await send({}, { job: job + "x" })).status, 409);
  for (const bad of [
    { code: "private diagnostic" },
    { code: "constructor" },
    { code: ["timeout"] },
    { code: "clear" },
    { attempt: 3 },
    { attempt: -1 },
    { attempt: "1" },
    { attempt: 1.5 },
    { turn: 0 },
    { turn: "1" },
    { turn: 2 },
    { text: "点击下一页" },
    { audioBase64: "private" },
    { approve: true },
  ])
    assert.ok((await send(bad)).status >= 400);
  assert.equal(h.sent.length, before);
  assert.equal((await send()).status, 200);
  assert.equal(h.sent.at(-1).value, "caption");
  assert.match(h.sent.at(-1).text, /超时.*正在重试 1\/2/);
  assert.equal((await send({ code: "offline", attempt: 2 })).status, 200);
  assert.match(h.sent.at(-1).text, /网络.*正在重试 2\/2/);
  assert.equal((await send({ code: "empty", attempt: 0 })).status, 200);
  assert.match(h.sent.at(-1).text, /听清.*再说/);
  assert.equal(h.visible.at(-1), "unified");
  assert.deepEqual(h.controls, []);
  assert.deepEqual(h.questions, []);
  await h.edge(2);
  assert.equal(h.sent.at(-1).text, "");
  assert.equal((await send()).status, 409);
  assert.equal((await send({ turn: 2 })).status, 200);
  const body = Promise.withResolvers();
  const late = send({ turn: 2, attempt: 2 }, { delay: body.promise });
  const previous = h.sent.length;
  const reply = await h.turn(2, "什么是声音？");
  assert.equal(reply.status, 200);
  assert.equal(h.sent[previous].text, "");
  assert.equal(h.sent.at(-1).text, reply.answer);
  body.resolve();
  assert.equal((await late).status, 409);
  assert.equal(
    (await send({ turn: 2, code: "clear", attempt: 0 })).status,
    409,
  );
  assert.equal(h.sent.at(-1).text, reply.answer);
});

test("a missed utterance keeps the shared status and cannot trigger a late action", async (t) => {
  const h = await fixture(t);
  const job = await h.begin();
  await share(h);
  await h.edge(2);
  const count = h.visible.length;
  const send = (code, attempt, options) =>
    h.request("voiceNotice", { turn: 2, code, attempt }, options);
  await send("service-unavailable", 1);
  const body = Promise.withResolvers();
  const late = send("clear", 0, { delay: body.promise });
  assert.equal((await send("sign-in-required", 0)).status, 200);
  body.resolve();
  assert.equal((await late).status, 409);
  assert.match(h.sent.at(-1).text, /登录/);
  assert.equal(h.visible.length, count);
  assert.equal(h.visible.at(-1), "sharing");
  assert.equal(h.host.active(job), true);
  assert.equal((await h.turn(2, "点击下一页")).status, 409);
  assert.equal((await h.say(3, "停止")).ended, true);
  assert.equal((await send("timeout", 2)).status, 409);
  assert.equal(h.controls.length, 0);
});

test("the voice meter only forwards a five-bit level for the acknowledged job", async (t) => {
  const h = await fixture(t);
  const meter = (level, options, data) =>
    h.request("level", data, { level, ...options });
  const id = h.approval().id;
  assert.equal((await meter("1")).status, 409);
  const job = await h.start();
  h.shown("unified");
  assert.equal((await meter("2")).status, 409);
  const waiting = h.request("status", null, { state: "unified" });
  h.shown("listening");
  assert.equal((await meter("3")).status, 409);
  h.shown("unified");
  assert.equal((await waiting).status, 200);

  const count = h.sent.length;
  const cursor = (await h.request("poll")).cursor;
  assert.equal((await meter("8", { principal: "guest" })).status, 403);
  assert.equal((await meter("8", { id: randomUUID() })).status, 409);
  assert.equal((await meter("8", { job: randomUUID() })).status, 409);
  for (const value of [
    undefined,
    1,
    ["2"],
    "",
    "01",
    "32",
    "255",
    "-1",
    " 1",
    "1.0",
    "1e1",
    "+1",
    "2\n",
  ])
    assert.equal((await meter(value)).status, 400);
  assert.equal((await meter("3", {}, { synthetic: true })).status, 400);
  assert.equal((await meter("0")).status, 200);
  assert.equal((await meter("31")).status, 200);
  assert.deepEqual(h.sent.slice(count), [
    { type: "level", id, level: 0 },
    { type: "level", id, level: 31 },
  ]);
  assert.equal((await h.request("poll")).cursor, cursor);
  assert.deepEqual(h.visible, ["unified"]);
  assert.equal(h.questions.length, 0);
  assert.equal(h.controls.length, 0);

  assert.equal((await h.say(1, "共享窗口")).view, true);
  const buffered = Promise.withResolvers();
  const previousPhase = meter("6", { delay: buffered.promise });
  const choosing = h.request("status", null, { state: "unifiedChoosing" });
  assert.equal((await meter("7")).status, 409);
  h.shown("unifiedChoosing");
  assert.equal((await choosing).status, 200);
  buffered.resolve();
  assert.equal((await previousPhase).status, 409);
  assert.equal((await meter("8")).status, 200);
  assert.equal((await h.status("unifiedSharing")).status, 200);
  assert.equal((await meter("9")).status, 200);
  const late = Promise.withResolvers();
  const stale = meter("10", { delay: late.promise });
  const capsule = await standby(h);
  late.resolve();
  assert.equal((await stale).status, 409);
  assert.equal((await meter("11")).status, 409);
  assert.equal((await meter("12", { id: capsule })).status, 409);
  await h.open({ restartFrom: capsule });
  await h.ready();
  await h.session();
  assert.equal((await h.status("unified")).status, 200);
  assert.equal((await meter("13", { job })).status, 409);
  assert.ok((await h.say(1, "停止")).ended);
  assert.equal((await meter("14")).status, 409);
  assert.deepEqual(
    h.sent.filter((m) => m.type === "level").map((m) => m.level),
    [0, 31, 8, 9],
  );
});

test("meter updates never keep a disconnected voice renderer alive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await fixture(t);
  await h.begin();
  const send = () => h.request("level", null, { level: "9" });
  t.mock.timers.tick(17999);
  assert.equal((await send()).status, 200);
  t.mock.timers.tick(2);
  assert.equal((await send()).status, 409);
  assert.equal((await h.request("poll")).action, "suspend");
});

test("the native stop button leaves a silent, untimed capsule with no window access", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await fixture(t);
  const job = await h.begin();
  await share(h);
  assert.ok(h.host.active(job));
  const id = await standby(h);
  assert.equal(h.host.active(job), false);
  assert.equal((await h.request("voiceView", frame(2))).status, 409);
  assert.equal((await h.request("ready", null, { id })).status, 409);
  assert.notEqual((await h.request("restart", null, { id })).status, 200);
  h.action("restart"); // Previous session ID.
  for (const action of ["unified", "mic", "control", "send"])
    h.emit("action", { action, id });
  t.mock.timers.tick(20 * 60 * 1000);
  assert.equal((await h.request("poll")).action, "stop");

  await h.open({ restartFrom: id });
  assert.equal((await h.request("poll")).job, undefined);
  await h.ready();
  assert.equal(h.approval(), undefined);
  const next = await h.session();
  assert.notEqual(next, job);
  assert.equal((await h.edge(1)).status, 409);
  assert.equal((await h.status("unified")).status, 200);
  assert.equal((await h.status("unifiedSharing")).status, 409);
  assert.ok((await h.request("voiceView", frame(1))).status >= 400);
  assert.equal(h.questions.length, 1);
});

test("the shortcut and a fresh toolbar gesture can still wake from standby", async (t) => {
  const h = await fixture(t);
  await h.begin();
  for (const toolbar of [false, true]) {
    const id = await standby(h);
    const intent = toolbar ? randomUUID() : undefined;
    const next = await h.open({ toolbar, intent });
    assert.notEqual(next, id);
    await h.ready({ intent });
    assert.equal(h.approval(), undefined);
    await h.session();
    assert.equal((await h.status("unified")).status, 200);
  }
  await standby(h);
  await h.open({ toolbar: true, intent: randomUUID() });
  await h.ready({ intent: randomUUID() });
  assert.equal((await h.request("poll")).job, undefined);
  assert.equal(h.sent.at(-1).value, "error");
});

test("a native stop cancels pending control and old approvals cannot transfer on restart", async (t) => {
  const decisions = [];
  const h = await fixture(t, {
    async run({ confirm, signal }) {
      const ok = await confirm("是否授权窗口？", {
        appGrant: true,
        voiceGrant: true,
      });
      decisions.push(ok);
      signal.throwIfAborted();
      return "已处理。";
    },
  });
  await h.begin();
  const pending = h.say(1, "点击下一页");
  await tick();
  const old = h.approval();
  assert.equal(old.appGrant, true);
  const id = await standby(h);
  assert.notEqual((await pending).status, 200);
  assert.equal(h.controls[0].signal.aborted, true);
  assert.deepEqual(decisions, [false]);

  await h.open({ restartFrom: id });
  await h.ready();
  await h.session();
  assert.equal((await h.status("unified")).status, 200);
  const next = h.say(1, "点击下一页");
  await tick();
  const prompt = h.approval();
  assert.equal(prompt.appGrant, true);
  assert.notEqual(h.controls[1].voiceGrants, h.controls[0].voiceGrants);
  h.action("approve", old.approvalId);
  h.emit("action", { action: "approve", id, approvalId: prompt.approvalId });
  await tick();
  assert.deepEqual(decisions, [false]);
  h.action("approve", prompt.approvalId);
  assert.equal((await next).status, 200);
  assert.deepEqual(decisions, [false, true]);
});

test("a standby restart asks again when the selected voice service changes", async (t) => {
  const h = await fixture(t);
  await h.begin();
  const old = h.approval();
  await h.open({ restartFrom: await standby(h) });
  await h.ready({ voice: "cloud", provider: "deepseek-asr" });
  const prompt = h.approval();
  assert.equal(prompt.onboarding, true);
  assert.equal(prompt.voice, "cloud");
  h.action("approve", old.approvalId);
  await tick();
  assert.equal((await h.request("poll")).job, undefined);
  await h.start();
  assert.equal((await h.request("poll")).consent, "cloud");
});

test("dismiss, lock and revoke remove the standby capsule and retire its restart button", async (t) => {
  for (const kind of ["close", "suspend", "revoke"]) {
    const h = await fixture(t);
    await h.begin();
    const id = await standby(h);
    if (kind === "close") h.emit("action", { action: "close", id });
    else if (kind === "suspend") h.emit("suspend");
    else assert.equal((await h.request("revoke")).status, 200);
    const last = h.sent.findLast((m) => m.type === "palette");
    assert.equal(last.id, id);
    assert.equal(last.value, "close");
    h.emit("action", { action: "restart", id });
    const event = await h.request("poll");
    assert.notEqual(event.action, "open");
    assert.equal(event.job, undefined);
    assert.equal(event.consent, kind === "revoke" ? "off" : "local");
  }
});

test("the global shortcut still closes an active voice session without leaving a capsule", async (t) => {
  const h = await fixture(t);
  const job = await h.begin();
  h.emit("wake");
  assert.equal(h.host.describe(job), null);
  assert.equal((await h.request("poll")).action, "stop");
  assert.equal(h.sent.findLast((m) => m.type === "palette").value, "close");
});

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
  assert.equal(h.sent.at(-1).value, "close");
  await h.open();
  await h.ready();
  assert.equal(h.approval(), undefined);
  const next = await h.session();
  assert.equal((await h.status("unified")).status, 200);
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
