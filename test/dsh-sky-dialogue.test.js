const test = require("node:test");
const assert = require("node:assert/strict");
const {
  voiceIntent,
  createDialogue,
} = require("../plugins/dsh-sky/dialogue.mjs");
const flush = () => new Promise((resolve) => setImmediate(resolve));
test("a correction in one speech segment discards the abandoned search", () => {
  assert.deepEqual(voiceIntent("在微信里搜索张三，不对，换成李四。"), {
    kind: "control",
    text: "在微信里搜索李四",
    append: false,
  });
  assert.equal(voiceIntent("搜索张三，换成李四然后发送消息").kind, "clarify");
  assert.equal(voiceIntent("请接着点击下一页").append, true);
});
test("a spoken correction can replace a search but does not replay arbitrary verbs", () => {
  for (const text of [
    "怎么点击下一页？",
    "不要点击下一页",
    "点击后会发生什么",
    "请问怎么打开记事本",
    "他说点击下一页",
    "请解释“搜索张三”",
    "下一页在哪里？",
  ])
    assert.equal(voiceIntent(text).kind, "ask", text);
  assert.equal(voiceIntent("请帮我在微信里搜索张三。").kind, "control");
  assert.equal(
    voiceIntent("等一下，换成李四。", "在微信里搜索张三").text,
    "在微信里搜索李四",
  );
  assert.equal(voiceIntent("改成明天", "发送今天").kind, "clarify");
  assert.equal(voiceIntent("改为点击上一页", "点击下一页").text, "点击上一页");
  assert.equal(voiceIntent("接着向下滚动").append, true);
  assert.equal(voiceIntent("顺便帮我点击下一页").kind, "control");
  assert.equal(voiceIntent("打开记事本").kind, "launch");
  assert.equal(voiceIntent("看看当前屏幕").kind, "view");
  assert.equal(voiceIntent("请框出搜索按钮").kind, "view");
  assert.equal(voiceIntent("点击第一个标注").kind, "mark");
  for (const bad of ["", "x\n下一页", "\u202e点击", "a".repeat(501), {}])
    assert.throws(() => voiceIntent(bad));
});

function fixture(t) {
  const life = new AbortController(),
    calls = [],
    gate = Promise.withResolvers();
  let number = 0;
  const api = createDialogue({
    signal: life.signal,
    cancelApproval: () => false,
    async perform(plan, { signal, beforeAction }) {
      const call = { plan, signal };
      calls.push(call);
      if (calls.length === 1) await gate.promise;
      await beforeAction(signal);
      call.sent = true;
      return plan.text;
    },
  });
  t.after(() => {
    life.abort();
    gate.resolve();
  });
  const edge = () => api.edge(++number);
  const speak = (text) => {
    edge();
    return api.submit(number, text);
  };
  return { api, life, calls, gate, edge, speak };
}
test("speech holds dispatch before ASR and a replacement retires the old target", async (t) => {
  const { api, calls, gate, speak, edge } = fixture(t);
  const one = speak("在微信里搜索张三");
  await flush();
  edge();
  gate.resolve();
  await flush();
  assert.ok(!calls[0].sent);
  const two = api.submit(2, "换成李四");
  assert.deepEqual(await one, { superseded: true });
  assert.equal((await two).answer, "在微信里搜索李四");
  assert.ok(calls[0].signal.aborted && !calls[0].sent);
  assert.ok(calls[1].sent);
});
test("appending waits for a receipt, even if partial ASR arrives after a pause", async (t) => {
  const { api, calls, gate, speak } = fixture(t);
  const first = speak("点击下一页");
  await flush();
  const second = speak("然后向下滚动");
  await flush();
  assert.equal(calls.length, 1);
  gate.resolve();
  await first;
  assert.equal((await second).answer, "向下滚动");
  assert.ok(calls.every((c) => c.sent));
  assert.equal(calls.length, 2);
  assert.throws(() => api.edge(2));
  await assert.rejects(api.submit(2, "点击下一页"));
});
test("pause holds without replay and an explicit resume unblocks the same request", async (t) => {
  const { calls, gate, speak } = fixture(t);
  const first = speak("点击下一页");
  await flush();
  assert.match((await speak("暂停一下")).answer, /暂停/);
  gate.resolve();
  await flush();
  assert.ok(!calls[0].sent);
  await speak("继续");
  await first;
  assert.equal(calls.length, 1);
  assert.ok(calls[0].sent);
});
test("stop during a held action clears all queued work", async (t) => {
  const { calls, gate, speak } = fixture(t);
  const first = speak("点击下一页");
  await flush();
  const second = speak("然后点击下一页");
  const result = await speak("停止");
  assert.ok(result.ended);
  gate.resolve();
  await Promise.all([first, second]);
  assert.ok(calls.every((c) => !c.sent));
});
