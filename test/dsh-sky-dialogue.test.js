const test = require("node:test");
const assert = require("node:assert/strict");
const {
  autonomousGoal,
  voiceIntent,
  createDialogue,
} = require("../plugins/dsh-sky/dialogue.mjs");
const flush = () => new Promise((resolve) => setImmediate(resolve));
test("spoken browser requests keep query text and ordinary page movements intact", () => {
  for (const text of [
    "在 Chrome 的搜索框里输入「天气预报」",
    "用 Edge 在搜索框中输入「Rust 语言」",
    "在 Edge 搜索「DSH Sky」",
    "在 Chrome 的搜索框里输入「切到记事本」",
    "网页往下翻一屏",
    "把当前网页往下滚动",
    "在浏览器里向下滚动",
    "把 Chrome 的网页往下滚动",
    "当前页面向上滚动一下",
  ]) {
    assert.deepEqual(
      voiceIntent(text),
      { kind: "control", text, append: false },
      text,
    );
    assert.equal(autonomousGoal("自主操控" + text), text, text);
  }
  for (const raw of [
    "网页往下翻一屏吗",
    "请别把当前网页往下滚动",
    "在浏览器里向下滚动会发生什么",
    "告诉我怎么在 Chrome 的搜索框里输入内容",
    "网页上写着「网页往下翻一屏」",
    "网页往下翻一屏的步骤",
    "在 Chrome 的搜索框旁边有没有放大镜",
    "在 Edge 的搜索框里有一段文字",
  ])
    assert.equal(voiceIntent(raw).kind, "ask", raw);
});
test("an ordinal search result describes a target instead of naming a link", () => {
  for (const text of [
    "点击搜索结果里的第一个链接",
    "在浏览器中点击搜索结果的第二个链接",
    "在 Chrome 里单击第一条搜索结果",
  ]) {
    assert.deepEqual(
      voiceIntent(text),
      { kind: "control", text, append: false, general: true },
      text,
    );
    assert.equal(autonomousGoal("自主操控" + text), text, text);
  }
  assert.equal(
    voiceIntent("点击「搜索结果里的第一个链接」").general,
    undefined,
  );
  assert.equal(
    voiceIntent("搜索「点击搜索结果里的第一个链接」").general,
    undefined,
  );
  assert.equal(voiceIntent("请不要点击搜索结果里的第一个链接").kind, "ask");
  assert.equal(voiceIntent("点击搜索结果里的第一个链接好吗").kind, "ask");
});
test("typed and single-shot autonomous requests use the spoken intent boundaries", () => {
  for (const [prefix, task] of [
    ["自主操控，", "把 Example.exe 里蓝色卡片上的项目名填进记事本"],
    ["自主操控，", "输入「切到记事本」"],
    ["自主操控，", "在「微信」点击搜索"],
    ["请你自主操作。", "把浏览器里蓝色卡片上的项目名填到记事本"],
    ["自主操控", "帮我把浏览器里蓝色卡片上的项目名填到记事本"],
    ["自主操控，", "先看看浏览器里蓝色卡片的项目名，再把它填到记事本"],
  ])
    assert.equal(autonomousGoal(prefix + task), task);
  for (const raw of [
    "搜索自主操控",
    "输入「自主操控，点击下一页」",
    "电脑操作，点击下一页",
    "帮我调大网页上的字",
  ])
    assert.equal(autonomousGoal(raw), undefined, raw);
  for (const raw of [
    "自主操控",
    "自主操控。停止",
    "自主操控，取消任务",
    "自主操作，请别点击下一页",
    "自主操作，先看看浏览器的标题",
    "自主操控，“点击下一页”",
    "请你自主操控，点击下一页可以吗",
  ])
    assert.equal(autonomousGoal(raw), null, raw);
});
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
test("only an explicit autonomous command carries the canonical prefix and its own goal", () => {
  for (const [utterance, goal, append = false] of [
    [
      "自主操控，帮我去 GitHub 找到 DSH-Sky 仓库",
      "帮我去 GitHub 找到 DSH-Sky 仓库",
    ],
    ["请自主操作：把网页上的字调大。", "把网页上的字调大"],
    ["自主操控模式，帮我调大网页上的字", "帮我调大网页上的字"],
    ["自主操作 把界面切成深色", "把界面切成深色"],
    [
      "自主操控把浏览器里当前项目的名字填进记事本",
      "把浏览器里当前项目的名字填进记事本",
    ],
    ["自主操作点击下一页", "点击下一页"],
    ["然后自主操作, 点击左侧菜单", "点击左侧菜单", true],
    ["自主操控，删除这个文件", "删除这个文件"],
  ]) {
    assert.deepEqual(
      voiceIntent(utterance),
      { kind: "control", text: "自主操控，" + goal, append, general: true },
      utterance,
    );
  }
});
test("speech punctuation and courtesy phrases keep the whole autonomous transfer", () => {
  const goal = "把浏览器里蓝色卡片上的项目名填到记事本";
  for (const [raw, task] of [
    ["自主操控帮我" + goal, "帮我" + goal],
    ["请你自主操控，" + goal, goal],
    ["自主操控。" + goal + "。", goal],
    ["麻烦你自主操作模式。 请帮我" + goal, "请帮我" + goal],
  ])
    assert.deepEqual(
      voiceIntent(raw),
      {
        kind: "control",
        text: "自主操控，" + task,
        append: false,
        general: true,
      },
      raw,
    );
  assert.equal(voiceIntent("自主操控。请停止").kind, "stop");
});
test("an initial look needs a subsequent action before requesting autonomous access", () => {
  for (const task of [
    "先看看浏览器里蓝色卡片的项目名，再把它填到记事本",
    "先看看浏览器里蓝色卡片的项目名。然后填进记事本",
    "先看一下浏览器里的标题再写入记事本",
    "先看看浏览器里的项目名把它复制到记事本",
  ])
    assert.equal(voiceIntent("自主操控" + task).text, "自主操控，" + task);
  for (const task of [
    "先看看浏览器里蓝色卡片的项目名",
    "先看看网页，然后解释这段话",
    "先看看浏览器上的文字，再说「把标题填进记事本」",
    "先看看网页，再把它填到记事本好吗",
    "先看看网页，但不要把它填到记事本",
  ]) {
    const text = "自主操控，" + task;
    assert.deepEqual(voiceIntent(text), { kind: "ask", text });
  }
});
test("reported commands, questions and negated actions never request task approval", () => {
  for (const task of [
    "先别修改网页上的内容",
    "请勿点击下一页",
    "先看看网页，再把标题填进记事本行不行",
    "点击下一页好不好",
    "页面上写着「点击下一页」",
    "这句话是「把项目名填入记事本」",
    "网页里的文字为『点击下一页』",
    "用户说把标题填进记事本",
    "引用“点击下一页”",
    "示例：把标题填到记事本",
  ]) {
    const raw = "自主操控。" + task;
    assert.deepEqual(voiceIntent(raw), { kind: "ask", text: raw });
    assert.equal(autonomousGoal(raw), null);
  }
});
test("autonomous mode words preserve local session commands and fixed destinations", () => {
  for (const [text, kind] of [
    ["自主操控，停止", "stop"],
    ["自主操控，请停止", "stop"],
    ["退出自主操控模式", "stop"],
    ["自主操作模式，停止语音操控", "stop"],
    ["请自主操控：暂停一下", "pause"],
    ["麻烦你自主操作 取消任务", "cancel"],
    ["自主操控，结束共享", "unshare"],
    ["自主操作，帮我停止任务", "cancel"],
    ["自主操作，继续", "resume"],
    ["自主操控，打开 GitHub", "launch"],
    ["自主操控模式", "clarify"],
    ["自主操作，", "clarify"],
  ])
    assert.equal(voiceIntent(text).kind, kind, text);
});
test("talking about autonomy and nested prefixes cannot request autonomous control", () => {
  for (const text of [
    "自主操作，别删除这个文件",
    "自主操控，请别修改界面",
    "自主操控，请你‘点击下一页’",
    "自主操控把名字填进记事本可以吗",
    "自主操控模式，点击下一页会发生什么",
    "自主操控，他说点击下一页",
    "自主操作，‘打开记事本’",
    "自主操控，帮我看看网页",
    "自主操作，请帮我总结网页内容",
    "自主操控，如果点击下一页",
    "自主操控模式的界面挺好看",
    "麻烦介绍一下自主操控的界面",
    "请自主操作界面的样式",
  ])
    assert.deepEqual(voiceIntent(text), { kind: "ask", text }, text);
  for (const text of [
    "电脑操作，自主操作，删除文件",
    "自主操控，自主操控，点击下一页",
    "自主操作，搜索张三，换成李四然后发送消息",
  ])
    assert.equal(voiceIntent(text).kind, "clarify", text);
});
test("search corrections and intent classification never inherit autonomous mode", async () => {
  const calls = [];
  const life = new AbortController();
  const api = createDialogue({
    signal: life.signal,
    cancelApproval: () => false,
    shared: () => false,
    async reviewIntent(text) {
      assert.equal(text, "帮我调大网页上的字");
      return "control";
    },
    async perform(plan) {
      calls.push(plan);
      return "操作已结束";
    },
  });
  const utterances = [
    "自主操作，搜索张三",
    "换成李四",
    "然后点击下一页",
    "帮我调大网页上的字",
  ];
  for (const [index, text] of utterances.entries()) {
    api.edge(index + 1);
    await api.submit(index + 1, text);
  }
  assert.deepEqual(
    calls.map(({ kind, text }) => [kind, text]),
    [
      ["control", "自主操控，搜索张三"],
      ["control", "搜索李四"],
      ["control", "点击下一页"],
      ["control", "帮我调大网页上的字"],
    ],
  );
});
test("spoken desktop goals reach the general planner without naming each click", () => {
  for (const [utterance, goal] of [
    [
      "把浏览器里当前项目的名字填进记事本",
      "把浏览器里当前项目的名字填进记事本",
    ],
    ["帮我去 GitHub 找到 DSH-Sky 仓库", "去 GitHub 找到 DSH-Sky 仓库"],
    [
      "帮我找到右上角蓝色的下载按钮并点击它",
      "找到右上角蓝色的下载按钮并点击它",
    ],
    ["请帮我把这页往下翻一点。", "把这页往下翻一点"],
    ["麻烦在浏览器里找到项目的发布页", "在浏览器里找到项目的发布页"],
    ["点一下左侧的齿轮图标", "点一下左侧的齿轮图标"],
    ["请你帮我把当前页面滚到底部", "把当前页面滚到底部"],
    ["替我把窗口右上角的按钮点一下", "把窗口右上角的按钮点一下"],
    ["你帮我在浏览器里搜一下深度求索", "在浏览器里搜一下深度求索"],
    [
      "用 Chrome 找到 README，再到记事本输入标题",
      "用 Chrome 找到 README，再到记事本输入标题",
    ],
  ]) {
    assert.deepEqual(
      voiceIntent(utterance),
      { kind: "control", text: goal, append: false, general: true },
      utterance,
    );
  }
});
test("a planning prefix cannot turn a question, refusal or quotation into input", () => {
  for (const text of [
    "电脑操作，别打开那个页面",
    "执行操作：在浏览器里不要点击下一页",
    "操作电脑，点击搜索会发生什么？",
    "电脑操作，假如点击右侧的按钮",
    "电脑操作，解释一下怎么把文件复制到桌面",
    "电脑操作，他说把名字填进记事本",
    "电脑操作，‘点一下搜索’",
    "把这页往下翻一点好吗",
    "帮我找到蓝色的按钮，但先别点",
    "在浏览器里不能打开这个项目",
    "搜索天气，改成晴天吗",
    "教我把项目名复制到记事本",
    "把这段话翻译成英语",
    "把点击按钮的流程解释一下",
    "找到这个问题的原因",
    "给我讲个笑话",
  ])
    assert.equal(voiceIntent(text).kind, "ask", text);
  assert.equal(voiceIntent("帮我分析一下图表").kind, "view");
});
test("the action must come from the request, not quoted words or a report", () => {
  for (const text of [
    "电脑操作，不点击下一页",
    "电脑操作，麻烦你别按下删除",
    "把这段话中的“打开”一词换成“关闭”",
    "在浏览器里找到了下载按钮",
    "在路上找到一只猫",
    "点击搜索以后没反应",
    "找到按钮了",
  ])
    assert.equal(voiceIntent(text).kind, "ask", text);
  assert.equal(voiceIntent("搜索「下载按钮」").kind, "control");
  assert.equal(voiceIntent("把“下载”填进记事本").general, true);
});
test("session controls stay local even after a planning prefix", () => {
  assert.equal(voiceIntent("电脑操作，停止").kind, "stop");
  assert.equal(voiceIntent("执行操作，暂停一下").kind, "pause");
  assert.equal(voiceIntent("请操作电脑，取消任务").kind, "cancel");
  assert.equal(voiceIntent("电脑操作，结束共享").kind, "unshare");
});
test("only unresolved delegated interface requests qualify for a second opinion", () => {
  for (const text of [
    "帮我调大网页上的字",
    "麻烦把这个页面的内容按时间排好",
    "请把界面切成深色",
  ])
    assert.deepEqual(voiceIntent(text), {
      kind: "ask",
      text,
      checkControl: true,
    });
  for (const text of [
    "帮我看一下网页上的字有多大",
    "请帮我总结网页上的文章",
    "给我讲个关于网页的笑话",
    "请举例说明菜单的用法",
    "请介绍一下这个界面",
    "麻烦把这个页面的文字翻译成中文",
    "请教我调大网页上的字",
    "帮我调大网页上的字可以吗",
    "帮我把页面调亮的步骤说一下",
    "请不要改变当前界面",
    "帮我复述‘调大网页上的字’",
    "如果把网页上的字调大",
    "帮我买两张车票",
    "这个网页有点暗",
  ])
    assert.deepEqual(voiceIntent(text), { kind: "ask", text }, text);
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
test("an added spoken goal waits but a new destination retires both pending tasks", async (t) => {
  const { calls, gate, speak } = fixture(t);
  const first = speak("在浏览器里找到项目的发布页");
  await flush();
  const queued = speak("再把页面标题写到记事本");
  await flush();
  assert.equal(calls[0].signal.aborted, false);
  assert.equal(calls.length, 1);
  const replacement = speak("不对，改成从浏览器里把版本号填到记事本");
  gate.resolve();
  assert.deepEqual(await first, { superseded: true });
  assert.deepEqual(await queued, { superseded: true });
  assert.equal((await replacement).answer, "从浏览器里把版本号填到记事本");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].sent, undefined);
  assert.equal(calls[1].sent, true);
  assert.equal(calls[1].plan.general, true);
  assert.equal(calls[1].plan.kind, "control");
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

test("a blocked or unverified plan discards queued input and waits for a fresh command", async (t) => {
  for (const [code, hint] of [
    ["DSH_SKY_TASK_BLOCKED", /无法继续.*后续操作已取消，仍在听/],
    ["DSH_SKY_TASK_UNVERIFIED", /无法确认结果.*后续操作已取消，仍在听/],
    ["DSH_SKY_SOURCE_UNVERIFIED", /来源.*未填写.*后续操作已取消，仍在听/],
    ["DSH_SKY_REPEATED_ACTION", /重复操作.*后续操作已取消，仍在听/],
    [
      "DSH_SKY_PAGE_LOADING",
      /网页仍在加载，请稍后再试.*后续操作已取消，仍在听/,
    ],
  ]) {
    const { calls, gate, speak } = fixture(t);
    const first = speak("去浏览器里找到项目页");
    await flush();
    const queued = speak("然后把标题填进记事本");
    gate.reject(Object.assign(Error("private model reply"), { code }));
    const [old, current] = await Promise.all([first, queued]);
    assert.deepEqual(old, { superseded: true });
    assert.match(current.answer, hint);
    assert.doesNotMatch(current.answer, /private/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].signal.aborted, true);
    assert.match((await speak("继续")).answer, /没有待继续/);
    assert.equal((await speak("点击上一页")).answer, "点击上一页");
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
