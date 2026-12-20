const test = require("node:test");
const assert = require("node:assert/strict");
const {
  voiceIntent,
  createDialogue,
} = require("../plugins/dsh-sky/dialogue.mjs");
const flush = () => new Promise((resolve) => setImmediate(resolve));
test("an explicit computer-operation request asks for screen planning", () => {
  assert.deepEqual(voiceIntent("电脑操作，在 Excel 里点击那个蓝色的按钮"), {
    kind: "control",
    text: "在 Excel 里点击那个蓝色的按钮",
    append: false,
    general: true,
  });
  assert.equal(voiceIntent("点击搜索").general, undefined);
  assert.equal(voiceIntent("然后点击下一页").general, undefined);
});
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

test("a failed window read retires that action but accepts the next spoken correction", async (t) => {
  const { calls, gate, speak } = fixture(t);
  const first = speak("点击 GitHub");
  await flush();
  gate.reject(
    Object.assign(Error("私有窗口标题"), {
      code: "DSH_SKY_WINDOW_UNAVAILABLE",
    }),
  );
  const answer = (await first).answer;
  assert.match(answer, /窗口.*仍在听/);
  assert.doesNotMatch(answer, /私有窗口标题/);
  assert.ok(calls[0].signal.aborted);
  assert.match((await speak("继续")).answer, /没有待继续/);
  assert.equal(calls.length, 1);
  assert.equal((await speak("改为点击下一页")).answer, "点击下一页");
  assert.deepEqual(
    calls.map((call) => !!call.sent),
    [false, true],
  );
  assert.ok((await speak("停止")).ended);
});

test("only the latest queued turn reports the failure and no queued action or search survives", async (t) => {
  const { calls, gate, speak } = fixture(t);
  const first = speak("点击下一页");
  await flush();
  const middle = speak("然后向下滚动");
  const last = speak("接着搜索旧目标");
  gate.reject(Error("目标控件缺失或重名，已停止跨应用操作。"));
  const replies = await Promise.all([first, middle, last]);
  assert.deepEqual(replies.slice(0, 2), [
    { superseded: true },
    { superseded: true },
  ]);
  assert.match(replies[2].answer, /目标.*取消.*仍在听/);
  assert.match((await speak("换成其他目标")).answer, /完整操作/);
  assert.equal(calls.length, 1);
  assert.equal((await speak("点击搜索")).answer, "点击搜索");
  assert.equal(calls.length, 2);
});

test("ambiguous and missing targets report a safe hint without replay", async (t) => {
  for (const [code, hint] of [
    ["DSH_SKY_TARGET_AMBIGUOUS", /找到多个同名控件，请说明位置.*仍在听/],
    ["DSH_SKY_TARGET_MISSING", /没有找到指定控件，请换个名称.*仍在听/],
  ]) {
    const { calls, gate, speak } = fixture(t);
    const action = speak("点击 GitHub");
    await flush();
    gate.reject(Object.assign(Error("private data"), { code }));
    const { answer } = await action;
    assert.match(answer, hint);
    assert.doesNotMatch(answer, /private data/);
    assert.equal((await speak("点击搜索")).answer, "点击搜索");
    assert.equal(calls.length, 2);
  }
});

test("ordinary control and launch failures end only their task", async (t) => {
  for (const [goal, message, hint] of [
    ["打开 GitHub", "请切换到一个可共享的普通应用窗口后重试。", /前台.*仍在听/],
    [
      "打开 GitHub",
      "Windows 未能打开GitHub，请检查应用安装状态。",
      /打开.*仍在听/,
    ],
    [
      "打开 Chrome",
      "Windows 未能打开Google Chrome，请检查应用安装状态。",
      /打开.*仍在听/,
    ],
    ["点击下一页", "此窗口没有可安全使用的辅助功能控件。", /控件.*仍在听/],
    ["在微信里搜索张三", "无法确定目标应用，已停止。", /应用.*仍在听/],
    ["点击下一页", "窗口尺寸不支持，请调整后重试。", /窗口.*仍在听/],
    ["输入「rust」", "搜索框已有内容，未覆盖。", /未覆盖.*仍在听/],
  ]) {
    const { gate, speak } = fixture(t);
    const reply = speak(goal);
    await flush();
    gate.reject(Error(message));
    assert.match((await reply).answer, hint);
    assert.equal((await speak("点击首页")).answer, "点击首页");
  }
});

test("cancellation, takeover, identity, permissions and unknown faults are never treated as a missed target", async (t) => {
  for (const [goal, error] of [
    ["点击下一页", new DOMException("已取消", "AbortError")],
    ["点击下一页", Error("检测到新的键鼠输入，任务已停止。")],
    ["点击下一页", Error("窗口或控件已变化，本次操作已停止。")],
    ["点击下一页", Error("未能安全读取所选应用的窗口，请重新选择。")],
    ["点击下一页", Error("无法核实窗口操作，请人工检查，未重试。")],
    ["打开 Chrome", Error("Harness 已拒绝此应用的访问，未执行操作。")],
    [
      "打开 Chrome",
      Error("无法唯一确认Google Chrome的安装位置和发布者，未启动。"),
    ],
    ["点击下一页", Error("无法确定目标应用，已停止。private diagnostic")],
    ["什么是浏览器？", Error("无法确定目标应用，已停止。")],
  ]) {
    const { gate, speak } = fixture(t);
    const action = speak(goal);
    await flush();
    gate.reject(error);
    await assert.rejects(action);
  }
});
