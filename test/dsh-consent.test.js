const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createConsent } = require("../app/dsh-consent");
const { translate } = require("../app/i18n");

const translator = (chinese) => (s) => translate(chinese ? "zh-Hans" : "en", s);

const task = { kind: "task", text: "打开计算器" };
const app = { kind: "app", name: "Calculator" };

test("task review names the recipient, scope and stop key in both languages", async () => {
  for (const chinese of [true, false]) {
    let options;
    const ask = createConsent(async (box) => {
      options = box;
      return { response: box.defaultId };
    }, translator(chinese));
    assert.equal(await ask(task), false);
    assert.equal(options.title, "DSH-Sky");
    assert.equal(options.defaultId, options.cancelId);
    assert.equal(
      options.buttons[options.defaultId],
      chinese ? "取消" : "Cancel",
    );
    assert.match(options.message, /DeepSeek Harness/);
    assert.ok(options.detail.includes(task.text));
    assert.match(options.detail, chinese ? /截图.*模型/ : /screenshots.*model/);
    assert.match(
      options.detail,
      chinese ? /点击.*输入.*逐步/ : /click.*type.*each step/,
    );
    assert.match(options.detail, /Esc/);
  }
});

test("application consent names the app and only covers this session", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const chinese of [true, false]) {
    let options;
    const ask = createConsent(async (box) => {
      options = box;
      t.mock.timers.tick(401);
      return { response: 1 };
    }, translator(chinese));
    assert.equal(await ask(app), true);
    assert.equal(options.buttons[1], chinese ? "允许" : "Allow");
    assert.match(options.detail, /Calculator/);
    assert.match(options.detail, chinese ? /本次会话/ : /this session/);
    assert.match(options.message, /DeepSeek Harness/);
  }
});

test("rejects hidden, ambiguous or overly long requests before asking", async () => {
  let calls = 0;
  const ask = createConsent(async () => {
    ++calls;
    return { response: 1 };
  });
  for (const request of [
    { kind: "unknown", text: "open" },
    { kind: "task" },
    { kind: "task", text: "  " },
    { kind: "task", text: "open\u0000hidden" },
    { kind: "task", text: "x".repeat(1024) },
    { kind: "app", name: "x".repeat(256) },
    { kind: "app", name: "Calculator\nAllow" },
    { kind: "app", name: "Safe\u202ErehtO" },
    { kind: "app", name: "\u200b" },
    { kind: "app", name: 123 },
    null,
  ]) {
    if (request?.kind === "task" || request?.kind === "app")
      await assert.rejects(ask(request), /one line|invalid app/);
    else assert.equal(await ask(request), false);
  }
  assert.equal(calls, 0);
});

test("rejects accidental clicks in the first 400 ms", async () => {
  const ask = createConsent(async () => ({ response: 1 }));
  assert.equal(await ask(task), false);
});

test("only one review can be open and previous answers never carry over", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const pending = Promise.withResolvers();
  let calls = 0;
  const ask = createConsent(async () =>
    ++calls === 1 ? pending.promise : { response: 0 },
  );
  const first = ask(task);
  assert.equal(await ask(app), false);
  assert.equal(calls, 1);
  t.mock.timers.tick(401);
  pending.resolve({ response: 1 });
  assert.equal(await first, true);
  assert.equal(await ask(task), false);
  assert.equal(calls, 2);
});

test("Stop dismisses a pending review even if the native result arrives late", async () => {
  const parent = new AbortController();
  const late = Promise.withResolvers();
  let calls = 0;
  let signal;
  const ask = createConsent(async (box) => {
    ++calls;
    signal = box.signal;
    return late.promise;
  });
  const answer = ask(task, parent.signal);
  parent.abort();
  assert.equal(signal?.aborted, true);
  assert.equal(await answer, false);
  late.resolve({ response: 1 });
  assert.equal(await ask(app, parent.signal), false);
  assert.equal(calls, 1);
});

test("24 seconds without an answer denies access and releases the next review", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { getEventListeners } = require("node:events");
  const parent = new AbortController();
  const pending = Promise.withResolvers();
  let active;
  const ask = createConsent(async ({ signal }) => {
    if (active) {
      t.mock.timers.tick(401);
      return { response: 1 };
    }
    active = signal;
    return pending.promise;
  });
  const first = ask(task, parent.signal);
  t.mock.timers.tick(23_999);
  assert.equal(active.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(active.aborted, true);
  assert.equal(await first, false);
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
  pending.resolve({ response: 1 });
  assert.equal(await ask(app, parent.signal), true);
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
});

test("a broken dialog reports a safe error and never grants access", async () => {
  let first = true;
  const ask = createConsent(async () => {
    if (!first) return { response: "1" };
    first = false;
    throw Error("synthetic private diagnostic");
  }, translator(true));
  await assert.rejects(
    ask(task),
    (error) => /授权/.test(error.message) && !error.message.includes("private"),
  );
  assert.equal(await ask(task), false);
});
