const test = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const { watchTurn, readReply } = require("../plugins/opensky/src/turn");

function store(value, eager = false) {
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    count: () => listeners.size,
    subscribe(fn) {
      listeners.add(fn);
      if (eager) fn();
      return () => listeners.delete(fn);
    },
    set(next) {
      value = next;
      for (const fn of listeners) fn();
    },
  };
}

const request = "opensky:test";
const event = (seq, type, data) => ({
  type: "event",
  event: { seq, type, data, surfaceOp: "append" },
});
const start = (seq, turn = 2) => event(seq, "turn/start", { turn });
const input = (seq, rpcId = request) =>
  event(seq, "user/message", { source: { kind: "user", rpcId } });
const reply = (seq, text, turn = 2) =>
  event(seq, "assistant/message", {
    turn,
    step: 1,
    message: {
      id: "m" + seq,
      content: [
        { type: "reasoning", text: "hidden" },
        { type: "text", text },
      ],
    },
  });
const end = (seq, turn = 2, kind = "completed") =>
  event(seq, "turn/end", { turn, reason: { kind } });
const old = [
  start(0, 1),
  input(1, "other"),
  reply(2, "previous", 1),
  end(3, 1),
];
const turn = [start(4), input(5), reply(6, "完成"), end(7)];

function harness(t, entries = [], eager = false) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const session = store({ sessionId: "s", openState: "open", running: false });
  const eventSource = store({ entries, revision: 0 }, eager);
  const binding = { sessionId: "s", session, eventSource };
  const watch = (id = request, parent) =>
    watchTurn(binding, id, controller.signal, parent);
  const queue = { "next-step": [], "next-turn": [] };
  const calls = [];
  session.projections = {
    faceOf: (key) => {
      assert.equal(key, "inbox");
      return { getSnapshot: () => queue };
    },
  };
  session.updateQueue = async (id, action) => {
    calls.push([id, action.kind]);
    return { ok: true, value: { accepted: true } };
  };
  session.cancel = async () => {
    calls.push("cancel");
    return { ok: true, value: { accepted: true } };
  };
  const running = (value) =>
    session.set({ ...session.getSnapshot(), running: value });
  const publish = (entries, change) =>
    eventSource.set({
      entries,
      change,
      revision: eventSource.getSnapshot().revision + 1,
    });
  const append = (...items) =>
    publish([...eventSource.getSnapshot().entries, ...items], {
      kind: "append",
      entries: items,
    });
  t.after(() => {
    assert.equal(eventSource.count(), 0);
    assert.equal(session.count(), 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });
  return {
    controller,
    session,
    eventSource,
    watch,
    publish,
    append,
    queue,
    calls,
    running,
  };
}

const item = (id, rpcId) => ({ id, source: { kind: "user", rpcId } });

test("turn completion releases ownership immediately but waits for the separate idle notification", async (t) => {
  const h = harness(t);
  const w = h.watch();
  h.running(true);
  h.append(...turn.slice(0, 3));
  assert.equal(w.owns(), true);
  h.append(end(7));
  assert.equal(w.owns(), false);
  let settled = false;
  w.done.then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false);
  h.running(false);
  assert.deepEqual(await w.done, { text: "完成" });
});

test("a new turn while waiting for idle cannot be stopped or read as ours", async (t) => {
  const h = harness(t);
  h.running(true);
  const w = h.watch();
  h.append(...turn, start(8, 3), input(9, "other"));
  await assert.rejects(w.done, /其他任务/);
  await assert.rejects(w.stop(), /核对/);
  assert.deepEqual(h.calls, []);
});

test("stop removes only the identified queued message, before the first turn", async (t) => {
  const h = harness(t);
  const w = h.watch();
  h.queue["next-turn"].push(item("manual", "different"), item("ours", request));
  const pending = w.stop();
  h.controller.abort();
  await pending;
  assert.deepEqual(h.calls, [["ours", "remove"]]);
});

test("steering retains the active turn while awaiting admission; aborting the mic cannot interrupt cleanup", async (t) => {
  const h = harness(t, [start(4), input(5)]);
  h.running(true);
  const first = h.watch();
  const next = h.watch("steer", first);
  first.dispose();
  h.queue["next-step"].push(item("ours", "steer"));
  h.queue["next-turn"].push(item("not-ours", "manual"));
  assert.equal(next.owns(), true);
  const pending = next.stop();
  h.controller.abort();
  await Promise.all([pending, next.stop()]);
  assert.deepEqual(h.calls, [["ours", "remove"], "cancel"]);
});

test("another active turn during queue removal prevents delayed session cancellation", async (t) => {
  const h = harness(t, [start(4), input(5)]);
  h.running(true);
  const first = h.watch();
  const next = h.watch("steer", first);
  first.dispose();
  h.queue["next-step"].push(item("ours", "steer"));
  const pending = next.stop();
  h.controller.abort();
  h.append(end(6), start(7, 3), input(8, "other"));
  await assert.rejects(pending, /核对/);
  assert.deepEqual(h.calls, [["ours", "remove"]]);
});

test("after admission a steering tracker follows only its inherited turn", async (t) => {
  const h = harness(t, [start(4), input(5)]);
  h.running(true);
  const first = h.watch();
  const next = h.watch("steer", first);
  first.dispose();
  h.append(input(6, "steer"), reply(7, "第二次"), end(8));
  h.running(false);
  assert.deepEqual(await next.done, { text: "第二次" });
});

test("a late steering receipt must not transfer ownership to a different turn", async (t) => {
  const h = harness(t, [start(4), input(5)]);
  h.running(true);
  const first = h.watch();
  const next = h.watch("steer", first);
  first.dispose();
  h.append(end(6), start(7, 3), input(8, "steer"));
  assert.equal(next.owns(), false);
  await assert.rejects(next.done, /核对/);
  await assert.rejects(next.stop(), /核对/);
  assert.deepEqual(h.calls, []);
});

test("a complete synchronous snapshot can settle before prompt acknowledgement", async (t) => {
  const h = harness(t, [...old, ...turn], true);
  const w = h.watch();
  w.dispose();
  assert.deepEqual(await w.done, { text: "完成" });
  assert.deepEqual(await h.watch().done, { text: "完成" });
});

test("watchers correlate independent turns across replay, duplicates and transient chunks", async (t) => {
  const h = harness(t, old);
  const a = h.watch(),
    b = h.watch("second");
  h.append(start(4), input(5));
  h.append({ type: "transient", event: reply(6, "partial").event });
  h.publish([...old, ...turn.slice(0, 3)]);
  h.publish([...old, ...turn.slice(0, 3)]);
  h.append(end(7));
  assert.deepEqual(await a.done, { text: "完成" });
  assert.equal(h.eventSource.count(), 1);
  h.append(start(8, 3), input(9, "second"), reply(10, "下一轮", 3), end(11, 3));
  assert.deepEqual(await b.done, { text: "下一轮" });
});

test("a replaced history window can settle a known turn without replaying the input", async (t) => {
  const h = harness(t, [start(4), input(5)]);
  const w = h.watch();
  h.publish([]);
  h.publish([reply(6, "从新窗口恢复"), end(7)]);
  assert.equal((await w.done).text, "从新窗口恢复");
});

test("only final text is returned, never intermediate tool messages or reasoning", async (t) => {
  const h = harness(t);
  const w = h.watch();
  const call = reply(6, "working");
  call.event.data.message.content.push({ type: "tool-call", name: "cua" });
  const final = reply(8, "结果");
  final.event.data.message.content.push({ type: "text", text: "已更新" });
  h.append(
    start(4),
    input(5),
    call,
    event(7, "tool/result", { message: { isError: false } }),
    final,
    end(9),
  );
  assert.deepEqual(await w.done, { text: "结果已更新" });
});

test("same-turn steering by a second user request suspends automatic conversation", async (t) => {
  const h = harness(t);
  const w = h.watch();
  h.append(
    start(4),
    input(5),
    input(6, "manual"),
    reply(7, "do not read"),
    end(8),
  );
  await assert.rejects(w.done, /其他指令/);
});

test("interruption, missing response and blocked, failed or truncated turns reject", async (t) => {
  const h = harness(t);
  for (const [kind, pattern] of [
    ["aborted", /中断/],
    ["error", /错误/],
    ["blocked", /阻止/],
    ["max-tokens", /长度/],
    ["completed", /文字/],
  ]) {
    h.publish([]);
    const w = h.watch();
    const answer = reply(6, "partial");
    answer.event.data.interrupted = true;
    h.append(start(4), input(5), answer, end(7, 2, kind));
    await assert.rejects(w.done, pattern);
  }
});

test("a canceled inbox item or pre-step failure is recognized before admission", async (t) => {
  const h = harness(t);
  const splice = (seq, inserted, changes) =>
    event(seq, "agent/inbox/spliced", {
      target: "next-turn",
      start: 0,
      inserted,
      ...changes,
    });
  for (const canceled of [true, false]) {
    h.publish([]);
    const w = h.watch();
    h.append(
      splice(1, [input(0).event.data]),
      start(2),
      splice(3, [], {
        removedCount: 1,
        outcome: canceled ? "canceled" : undefined,
      }),
      end(4, 2, "error"),
    );
    await assert.rejects(w.done, canceled ? /移除/ : /未完成/);
  }
});

test("session closure, loss of connectivity and timeout always detach", async (t) => {
  const h = harness(t);
  const w = h.watch();
  h.session.set({ sessionId: "s", openState: "error" });
  await assert.rejects(w.done, /连接/);
  h.session.set({ sessionId: "new", openState: "open" });
  await assert.rejects(h.watch().done, /切换/);
  h.session.set({ sessionId: "s", openState: "open" });
  const late = h.watch();
  t.mock.timers.tick(180000);
  await assert.rejects(late.done, /3 分钟/);
  await assert.rejects(watchTurn({}, request).done, /未能确认/);
});

test("dispose and abort are idempotent, even if prompt fails before awaiting done", async (t) => {
  const h = harness(t);
  const w = h.watch();
  w.dispose();
  w.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(w.done, { name: "AbortError" });
  const active = h.watch();
  h.controller.abort();
  await assert.rejects(active.done, { name: "AbortError" });
  await assert.rejects(h.watch().done, { name: "AbortError" });
});

const local = { lang: "zh-CN", localService: true };
const cloud = { lang: "zh-CN", localService: false };
function audio(t, voices = [cloud, local]) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const synth = new EventTarget();
  const messages = [];
  let cancellations = 0;
  synth.getVoices = () => voices;
  synth.speak = (u) => {
    synth.speaking = true;
    messages.push(u);
  };
  synth.cancel = () => {
    synth.speaking = false;
    cancellations++;
  };
  const browser = {
    speechSynthesis: synth,
    SpeechSynthesisUtterance: class {
      constructor(text) {
        this.text = text;
      }
    },
  };
  const say = (text = "你好") => readReply(text, controller.signal, browser);
  t.after(() => {
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(getEventListeners(synth, "voiceschanged").length, 0);
  });
  return {
    synth,
    messages,
    say,
    controller,
    cancellations: () => cancellations,
  };
}

test("speech waits for local Chinese voices and waits after playback to prevent echo", async (t) => {
  const voices = [];
  const a = audio(t, voices);
  let done = false;
  const reading = a.say("中".repeat(359) + "😀" + "长".repeat(100)).then(() => {
    done = true;
  });
  voices.push(cloud, { lang: "en-US", localService: true }, local);
  a.synth.dispatchEvent(new Event("voiceschanged"));
  const [message] = a.messages;
  assert.equal(message.voice, local);
  assert.equal(message.lang, "zh-CN");
  assert.match(message.text, /😀。后续/);
  assert.equal(a.messages.length, 1);
  a.synth.speaking = false;
  message.onend();
  t.mock.timers.tick(349);
  await Promise.resolve();
  assert.equal(done, false);
  t.mock.timers.tick(1);
  await reading;
});

test("missing local speech is explicit and never routed to an online voice", async (t) => {
  const a = audio(t, [
    cloud,
    { lang: "zh-CN" },
    { lang: "en-GB", localService: true },
  ]);
  await assert.rejects(a.say(), /本机中文/);
  await assert.rejects(readReply("中文", null, {}), /本机中文/);
  a.synth.getVoices = () => [];
  const pending = a.say();
  t.mock.timers.tick(2000);
  await assert.rejects(pending, /本机中文/);
  assert.equal(a.messages.length, 0);
});

test("existing speech and post-playback cancellation never cancel someone else's voice", async (t) => {
  const a = audio(t);
  a.synth.speaking = true;
  await assert.rejects(a.say(), /已有语音/);
  a.synth.speaking = false;
  const speaking = a.say();
  a.messages[0].onend();
  a.controller.abort();
  await assert.rejects(speaking, { name: "AbortError" });
  assert.equal(a.cancellations(), 0);
});

test("cancel only stops an owned utterance, and late events cannot resume recording", async (t) => {
  const a = audio(t);
  const speaking = a.say();
  a.controller.abort();
  await assert.rejects(speaking, { name: "AbortError" });
  assert.equal(a.cancellations(), 1);
  assert.equal(a.messages[0].onend, null);
  await assert.rejects(a.say(), { name: "AbortError" });
  assert.equal(a.messages.length, 1);
});

test("playback error and stalled playback surface explicit errors", async (t) => {
  const a = audio(t);
  const first = a.say();
  a.messages[0].onerror();
  await assert.rejects(first, /朗读失败/);
  a.synth.speaking = false;
  const second = a.say();
  t.mock.timers.tick(120000);
  await assert.rejects(second, /朗读超时/);
  assert.equal(a.cancellations(), 1);
});

test("speech stops waiting without clearing a newly shared queue", async (t) => {
  const a = audio(t);
  const reading = a.say();
  a.synth.pending = true;
  a.controller.abort();
  await assert.rejects(reading, { name: "AbortError" });
  assert.equal(a.cancellations(), 0);
});

test("unavailable speech and raw transport exceptions use local diagnostics", async (t) => {
  await assert.rejects(
    readReply("中文", null, {
      get speechSynthesis() {
        throw Error("driver detail");
      },
    }),
    /本机朗读失败/,
  );
  const h = harness(t);
  const w = h.watch();
  h.session.set({
    sessionId: "s",
    openState: "open",
    lastAgentError: "sensitive request",
  });
  await assert.rejects(
    w.done,
    (e) => e.message.includes("网络") && !e.message.includes("sensitive"),
  );
});
