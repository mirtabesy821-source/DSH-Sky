const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseLaunch,
  browserSearchPlan,
  launch,
  checkTarget,
  firstTaskWindow,
  formTransfer,
  isDirectTransfer,
  isPageScroll,
  isResultClick,
  taskWindows,
  windowSelector,
} = require("../plugins/dsh-sky/actions.mjs");

test("a form transfer binds two named apps and two to four exact, distinct fields", () => {
  const text = "请把 Chrome 里的项目名、项目编号分别填入 Form.exe 的同名字段";
  assert.deepEqual(formTransfer(text), {
    source: "Chrome",
    destination: "Form.exe",
    fields: ["项目名", "项目编号"],
  });
  assert.deepEqual(taskWindows(text), ["Chrome", "Form.exe"]);
  assert.equal(firstTaskWindow(text), "Chrome");
  assert.equal(windowSelector(text, "Form.exe").kind, "app");
  assert.equal(windowSelector(text, "Other.exe").kind, "manual");
  assert.deepEqual(
    formTransfer(
      "将A.exe的项目名称、项目编号、标题和备注分别填到B.exe的同名字段。",
    ).fields,
    ["项目名称", "项目编号", "标题", "备注"],
  );
  for (const goal of [
    "不要" + text,
    "输入「" + text + "」",
    text + "然后提交",
    text.replace("项目编号", "密码"),
    text.replace("项目编号", "项目名"),
    text.replace("项目编号", "项目名称"),
    text.replace("项目编号", "项目编号、标题、备注、正文"),
    text.replace("Form.exe", "chrome.exe"),
    text.replace("Chrome", "A.exe 和 B.exe"),
  ])
    assert.equal(formTransfer(goal), undefined, goal);
});

test("one page scroll stays on the current page or its named browser", () => {
  for (const [goal, name] of [
    ["把当前网页往下滚动"],
    ["网页往下翻一屏"],
    ["这一页向上滚动一下"],
    ["往下翻一页"],
    ["上滚"],
    ["在浏览器里向下滚动", "浏览器"],
    ["把 Chrome 的网页往下滚动", "Chrome"],
    ["把 Chrome 浏览器的页面向上翻一页", "Chrome 浏览器"],
    ["在 Chrome浏览器里向下滚动", "Chrome浏览器"],
    ["请帮我将 Edge 页面往上翻一页。", "Edge"],
  ]) {
    assert.equal(isPageScroll(goal), true, goal);
    assert.deepEqual(
      windowSelector(goal),
      name ? { kind: "app", name } : { kind: "current" },
      goal,
    );
    assert.deepEqual(taskWindows(goal), name ? [name] : [], goal);
    assert.equal(firstTaskWindow(goal), undefined, goal);
    assert.equal(windowSelector(goal, "记事本").kind, "manual", goal);
    if (name)
      assert.deepEqual(windowSelector(goal, name), { kind: "app", name }, goal);
  }
  for (const goal of [
    "输入「网页往下翻一屏」",
    "搜索把当前网页往下滚动",
    "把当前网页往下滚动吗",
    "不要把浏览器往下滚动",
    "把 Chrome 和 Edge 往上翻一屏",
    "把 Example.exe 的网页往下滚动",
    "把当前网页往下滚动，然后切到记事本",
  ])
    assert.equal(isPageScroll(goal), false, goal);
  for (const goal of [
    "在 Chrome 或 Edge 中向下滚动",
    "在 Chrome 和 Edge 中向下滚动",
    "把 Chrome 以及 Edge 的网页往下滚动",
  ]) {
    assert.equal(windowSelector(goal).kind, "manual", goal);
    assert.deepEqual(taskWindows(goal), [], goal);
    for (const name of ["Chrome", "Edge"])
      assert.equal(windowSelector(goal, name).kind, "manual", goal);
  }
});

test("browser inputs and result descriptions grant no extra applications", () => {
  for (const [goal, name] of [
    ["在 Chrome 的搜索框里输入「天气预报」", "Chrome"],
    ["用 Edge 在搜索框中输入「Rust 语言」", "Edge"],
    ["在 Edge 搜索「DSH Sky」", "Edge"],
    ["在浏览器单击第一条搜索结果", "浏览器"],
    ["在 Chrome 的搜索框里输入「切到记事本」", "Chrome"],
    ["在 Edge 搜索「微信，然后切到记事本」", "Edge"],
  ]) {
    assert.deepEqual(windowSelector(goal), { kind: "app", name }, goal);
    assert.deepEqual(taskWindows(goal), [name], goal);
    assert.equal(windowSelector(goal, "记事本").kind, "manual", goal);
    assert.equal(windowSelector(goal, "微信").kind, "manual", goal);
  }
  const click = "点击搜索结果里的第一个链接";
  assert.deepEqual(windowSelector(click), { kind: "current" });
  assert.deepEqual(taskWindows(click), []);
});

test("ordinal clicks match Rust's unquoted browser result grammar", () => {
  for (const goal of [
    "点击搜索结果里的第一个链接",
    "点击第2条搜索结果",
    "在 Chrome 中单击搜索结果中的第十项普通链接",
    "在浏览器点击第10个搜索结果的链接",
    "在当前窗口，点击第二个链接",
    "单击搜索结果内第一项",
    "请帮我用 Edge 里单击搜索结果第5条链接。",
    "执行以下步骤：在 msedge.exe 点击第9条链接",
  ])
    assert.equal(isResultClick(goal), true, goal);
  for (const goal of [
    "点击「第2条搜索结果」",
    "在 Chrome 点击“第一个链接”",
    "点击第11条搜索结果",
    "点击第0条搜索结果",
    "点击第十一条搜索结果",
    "点击第一条普通链接",
    "点开第一条搜索结果",
    "在浏览器页面中点击搜索结果的第二个链接",
    "在微信点击第一条搜索结果",
    "在 Chrome 搜索「点击第一个链接」",
    "输入点击搜索结果里的第一个链接",
    "点击第一条搜索结果，然后提交",
    "别点击第一条搜索结果",
    "点击第一条搜索结果吗",
  ])
    assert.equal(isResultClick(goal), false, goal);
});

test("a browser search plan preserves the exact query, result rank and single page movement", () => {
  for (const [name, app, goal, query, rank, lines, submit] of [
    [
      "Chrome",
      "chrome.exe",
      "在 Chrome 搜索「calendar」，然后点击搜索按钮，点击第一条搜索结果，再向下滚动一屏",
      "calendar",
      1,
      -3,
      true,
    ],
    [
      "Edge",
      "msedge.exe",
      "在 Edge 的搜索框里输入“calendar”，点击搜索按钮，然后点击搜索结果里的第一个链接，向下翻一页",
      "calendar",
      1,
      -3,
      true,
    ],
    [
      "Chrome",
      "chrome.exe",
      "在 Chrome 搜索「calendar」，然后点击第一条搜索结果，再向下滚动一屏",
      "calendar",
      1,
      -3,
      false,
    ],
    [
      "Edge",
      "MSEdge.exe",
      "请帮我用 Edge 在搜索框中填写「Go，Rust  Win」，单击 Search，点击第一条搜索结果，往上滚动一下",
      "Go，Rust  Win",
      1,
      1,
      true,
    ],
    [
      "Chrome",
      "chrome.exe",
      "在 Chrome 中搜索 calendar; 单击搜索; 接着点击第2条搜索结果;最后上滚。",
      "calendar",
      2,
      1,
      true,
    ],
    [
      "浏览器",
      "msedge.exe",
      "在浏览器搜索'Edge;  Chrome'，单击搜索结果中的第十项普通链接，当前网页向上翻一页",
      "Edge;  Chrome",
      10,
      3,
      false,
    ],
    [
      "msedge.exe",
      "msedge.exe",
      "在 msedge.exe 搜索『ABC』，点击第一条搜索结果，向上翻一页",
      "ABC",
      1,
      3,
      false,
    ],
    [
      "Chrome",
      "chrome.exe",
      '在 Chrome 搜索"  rust  "，点击第3条搜索结果，往下滑动一下',
      "  rust  ",
      3,
      -1,
      false,
    ],
    [
      "Edge",
      "msedge.exe",
      "在 Edge 搜索‘切到记事本’，点击第2条搜索结果，向下滚动一个屏幕",
      "切到记事本",
      2,
      -3,
      false,
    ],
  ]) {
    assert.deepEqual(
      browserSearchPlan(goal, app),
      { query, rank, lines, submit },
      goal,
    );
    assert.deepEqual(taskWindows(goal), [name], goal);
    assert.deepEqual(windowSelector(goal), { kind: "app", name }, goal);
  }
});

test("a browser plan cannot hide another app or extra actions inside an ambiguous request", () => {
  const valid = "在 Chrome 搜索「calendar」，点击第一条搜索结果，向下滚动一屏";
  const parse = (goal) => browserSearchPlan(goal, "chrome.exe");
  for (const app of [
    "msedge.exe",
    "notepad.exe",
    "firefox.exe",
    null,
    undefined,
    "Chrome",
    "chrome.exe ",
  ])
    assert.equal(browserSearchPlan(valid, app), undefined);
  for (const query of [
    "",
    "「」",
    "「   」",
    "「取消」",
    "「别」",
    "「?」",
    "「不要点击」",
    "「" + "a".repeat(65) + "」",
    "「x\ny」",
    "「错位”",
    "「嵌套「词」」",
    "a,b",
    "切换到记事本",
    "abc and def",
    "calendar然后提交",
    "rust;点击第一条搜索结果",
  ]) {
    assert.equal(parse(valid.replace("「calendar」", query)), undefined, query);
  }
  for (const request of [
    valid.replace("Chrome", "Chrome 或 Edge"),
    valid.replace("Chrome", "记事本"),
    valid.replace("Chrome", "浏览器或 Chrome"),
    valid.replace("点击", "不要点击"),
    valid.replace("点击", "在 Edge 点击"),
    valid.replace("点击", "点击发送，点击"),
    valid.replace("第一条搜索结果", "“第一条搜索结果”"),
    valid.replace("第一条搜索结果", "第11条搜索结果"),
    valid.replace("向下滚动一屏", "在 Edge 向下滚动一屏"),
    valid.replace("向下滚动一屏", "切到记事本"),
    valid + "，点击下载",
    valid + "？",
    valid + "然后提交",
    "在 Chrome 搜索「calendar」",
    "在 Chrome 搜索「calendar」，点击搜索按钮，点击第一条搜索结果",
    "在 Chrome 搜索「calendar」，按回车，点击第一条搜索结果，向下滚动",
  ])
    assert.equal(parse(request), undefined, request);
});

test("a search box label cannot hide the beginning of literal input", () => {
  for (const goal of [
    "在 Chrome 的搜索框里输入以下文本：天气，然后切到记事本",
    "在 Chrome 搜索栏中键入：天气，然后切到记事本",
    "在 Chrome 输入框里输入内容：天气，然后切到记事本",
  ]) {
    assert.deepEqual(taskWindows(goal), ["Chrome"], goal);
    assert.deepEqual(windowSelector(goal), { kind: "app", name: "Chrome" });
    assert.equal(windowSelector(goal, "记事本").kind, "manual");
  }
  assert.deepEqual(
    taskWindows("在 Chrome 搜索框里输入「天气」，然后切到记事本"),
    ["Chrome", "记事本"],
  );
});

test("a transfer lists only the explicit source and destination in order", () => {
  assert.deepEqual(
    taskWindows("把 SkyBoard.exe 里蓝色卡片上的项目名填进 SkyForm.exe"),
    ["SkyBoard.exe", "SkyForm.exe"],
  );
  assert.deepEqual(taskWindows("把浏览器里「微信」的名字写到记事本"), [
    "浏览器",
    "记事本",
  ]);
});

test("only a direct copy with no additional step narrows the destination plan", () => {
  for (const goal of [
    "先看看 SkyBoard.exe 蓝色卡片上的项目名，再把它填到 SkyForm.exe 的项目名称框",
    "把浏览器中的项目名写到记事本",
    "从 A.exe 读取标题，填入 B.exe 的标题字段。",
  ])
    assert.equal(isDirectTransfer(goal), true, goal);
  for (const goal of [
    "在浏览器中搜索天气",
    "把浏览器里的项目名写到记事本然后保存",
    "输入「把浏览器里的项目名填到记事本」",
    "把浏览器里的项目名填入记事本的标题或备注",
    "把 A.exe 中的名字填入 B.exe 再点击发送",
  ])
    assert.equal(isDirectTransfer(goal), false, goal);
});
test("a named app can directly qualify a visual object without a locative", () => {
  const goal =
    "帮我把 SkyBoard.exe 蓝色卡片里的项目名填到 SkyForm.exe 的项目名称框";
  assert.deepEqual(taskWindows(goal), ["SkyBoard.exe", "SkyForm.exe"]);
  assert.equal(firstTaskWindow(goal), "SkyBoard.exe");
  assert.equal(windowSelector(goal, "SkyForm.exe").kind, "app");
});

test("spoken read-then-fill requests identify both applications in order", () => {
  for (const [goal, from, to] of [
    ["先看看浏览器里蓝色卡片的项目名，再把它填到记事本", "浏览器", "记事本"],
    ["帮我先查看浏览器里的项目名。然后把它写到记事本", "浏览器", "记事本"],
    ["看一下浏览器上蓝卡的项目名然后将其复制到记事本", "浏览器", "记事本"],
    ["从 A.exe 找出蓝卡上的编号，填入 B.exe", "A.exe", "B.exe"],
    ["从 A.exe 读取项目名，录入到 B.exe 的项目名称输入框", "A.exe", "B.exe"],
    ["先在 Chrome 找到项目名，再写到记事本", "Chrome", "记事本"],
    ["在 Chrome 里找到项目名，然后输入到记事本", "Chrome", "记事本"],
  ]) {
    assert.deepEqual(taskWindows(goal), [from, to], goal);
    assert.equal(firstTaskWindow(goal), from, goal);
    for (const name of [from, to])
      assert.equal(windowSelector(goal, name).kind, "app", goal);
  }
});

test("read and transfer scopes survive speech without spaces or punctuation", () => {
  for (const [goal, names] of [
    ["从浏览器找出蓝卡上的编号填入记事本", ["浏览器", "记事本"]],
    ["先看浏览器里的项目名然后再填到记事本", ["浏览器", "记事本"]],
    ["从A.exe读取项目名称录入到B.exe", ["A.exe", "B.exe"]],
    ["把A.exe蓝色卡片里的项目名填到B.exe的项目名称框", ["A.exe", "B.exe"]],
  ])
    assert.deepEqual(taskWindows(goal), names, goal);
  assert.deepEqual(taskWindows("把微信读书蓝卡里的标题写到记事本"), []);
});

test("a conditional, a question or text to enter never supplies a transfer destination", () => {
  for (const goal of [
    "把 A.exe 里的项目名别填到 B.exe",
    "把 A.exe 里的项目名不填到 B.exe",
    "从 A.exe 找出蓝卡上的编号，填入 B.exe？",
    "把 A.exe 里的项目名如果符合条件填到 B.exe",
    "从 A.exe 里搜索 找出项目名填到 B.exe",
    "把 A.exe 里的内容输入以下文字：请写到 B.exe",
    "帮我把 A.exe 和微信蓝卡上的标题填进 B.exe",
    "先看看 A.exe 里蓝色卡片的项目名，再把它填到「B.exe」",
    "从 A.exe 找出「蓝色卡片里的项目名填入 B.exe」",
    "从 A.exe 找出标题，填入 B.exe 的名称或 C.exe 的标题",
    "从 A.exe 找出标题，填入 B.exe，或者填入 C.exe",
    "从 A.exe 找出项目名，填到 B.exe 和 C.exe",
    "先看看浏览器里的项目名，再把它复制到记事本和 C.exe",
    "在 A.exe 找到项目名，写到 B.exe 和 C.exe",
    "从 A.exe 找出标题，填入 C:\\Apps\\B.exe",
  ]) {
    assert.deepEqual(taskWindows(goal), [], goal);
    assert.equal(firstTaskWindow(goal), undefined, goal);
    assert.equal(windowSelector(goal, "B.exe").kind, "manual", goal);
    assert.equal(windowSelector(goal, "C.exe").kind, "manual", goal);
  }
});

test("the task names a single application only through an explicit target", () => {
  for (const [goal, name] of [
    ["请在 SkyBoard.exe 点击蓝色卡片", "SkyBoard.exe"],
    ["在 Chrome 搜索 Edge", "Chrome"],
    ["在谷歌浏览器里查看标题", "谷歌浏览器"],
    ["在 QQ 里查看联系人", "QQ"],
    ["查看微信里的联系人", "微信"],
    ["切换到记事本", "记事本"],
    ["切至 Edge", "Edge"],
    ["在 Microsoft  Edge 里点击搜索", "Microsoft Edge"],
  ]) {
    assert.deepEqual(taskWindows(goal), [name], goal);
    assert.equal(windowSelector(goal, name).kind, "app", goal);
  }
  for (const goal of [
    "点击下一页",
    "在当前窗口查看微信图标",
    "输入「切换到记事本」",
    "在「微信」点击搜索",
    "在「微信」窗口里查找",
    "去 GitHub 找到仓库",
    "在微信和 Edge 中查看",
    "在 Chrome 或 Edge 中查看",
    "在 C:\\Tools\\SkyBoard.exe 点击搜索",
  ])
    assert.deepEqual(taskWindows(goal), [], goal);
  assert.equal(windowSelector("在「微信」点击搜索").kind, "manual");
});

test("ordered switches list each named application once using its first spelling", () => {
  for (const [goal, expected] of [
    [
      "在 SkyBoard.exe 点击图标，然后在 SkyForm.exe 点击按钮，再回到 SKYBOARD.EXE 点击下一页",
      ["SkyBoard.exe", "SkyForm.exe"],
    ],
    [
      "请先在 Chrome 搜索 DSH-Sky，然后切到记事本输入项目名，最后回到 Edge",
      ["Chrome", "记事本", "Edge"],
    ],
    [
      "在谷歌浏览器里点击收藏，然后切换至微信，再回到 Chrome，然后切到 weixin.exe",
      ["谷歌浏览器", "微信"],
    ],
    ["用 Chrome 找到微信再到记事本写下项目名", ["Chrome", "记事本"]],
    [
      "在 Chrome 搜索标签，再切至 Microsoft  Edge",
      ["Chrome", "Microsoft Edge"],
    ],
    ["把 Chrome 上的标题写到谷歌浏览器", ["Chrome"]],
  ]) {
    assert.deepEqual(taskWindows(goal), expected, goal);
    for (const name of expected)
      assert.equal(windowSelector(goal, name).kind, "app", goal);
  }
});

test("quoted instructions, literal text and ambiguous switches add no applications", () => {
  for (const tail of [
    "输入以下文本：上班，然后切到记事本",
    "搜索切换到记事本",
    "输入「切到微信，然后到记事本」",
    "点击「下一页，然后切到记事本」",
    "点击《收起，然后切到记事本点击搜索》",
    "点击`收起，然后切到记事本点击搜索`",
    "查看，然后切换到「记事本」窗口",
    "查看，然后切换到 C:\\Tools\\SkyForm.exe",
    "查看，然后切到记事本和微信",
    "查看，然后在 Edge / 记事本 点击下一页",
    "查看，然后切换到记事本，微信",
  ]) {
    assert.deepEqual(taskWindows("在 Chrome " + tail), ["Chrome"], tail);
  }
  for (const goal of [
    "不要在 Chrome 点击，然后切到记事本",
    "在 Chrome 和 Edge 中查看，然后切到记事本",
    "把 Chrome 上的项目名填进记事本和微信",
    "把 Chrome 上的项目名填进「记事本」",
    "输入以下文本：在 Chrome 查看，然后切到记事本",
  ])
    assert.deepEqual(taskWindows(goal), [], goal);
});

test("an ordered goal binds its first application without guessing among peers", () => {
  for (const [goal, name] of [
    [
      "在 Example.exe 点击搜索，然后切到记事本点击那个蓝色的按钮",
      "Example.exe",
    ],
    ["请帮我先在 Chrome 搜索 DSH-Sky，然后切到记事本输入项目名", "Chrome"],
    ["用谷歌浏览器找到 README，再到记事本输入标题", "谷歌浏览器"],
    ["用 Chrome 找到微信再到记事本写下项目名", "Chrome"],
  ]) {
    assert.equal(firstTaskWindow(goal), name, goal);
    assert.deepEqual(windowSelector(goal, name), { kind: "app", name });
    assert.equal(windowSelector(goal, "记事本").kind, "app");
  }
  for (const peers of [
    "在微信和 Edge 中查看，然后切到记事本",
    "在 Chrome, Edge 中查看，然后切到记事本",
  ]) {
    assert.equal(firstTaskWindow(peers), undefined);
    assert.deepEqual(windowSelector(peers), {
      kind: "manual",
      reason: "ambiguous",
    });
  }
});

test("a transfer starts at the named source and only addresses its stated destination", () => {
  for (const [goal, source] of [
    ["把浏览器里当前项目的名字填进记事本", "浏览器"],
    ["把 Chrome 里的标题写到记事本", "Chrome"],
    ["把 Chrome 上的项目名填进记事本", "Chrome"],
    ["把 Chrome 上的搜索结果写入记事本", "Chrome"],
    ["将 Example.exe 中的标签复制到记事本", "Example.exe"],
  ]) {
    assert.equal(firstTaskWindow(goal), source, goal);
    for (const name of [source, "记事本"])
      assert.deepEqual(windowSelector(goal, name), { kind: "app", name });
    assert.equal(windowSelector(goal, "微信").kind, "manual");
  }
});

test("names in data, quotes, paths and negative clauses cannot authorize a switch", () => {
  for (const goal of [
    "在 Chrome 搜索切到记事本",
    "在 Chrome 输入：切换到记事本",
    "在 Chrome 输入「然后切到记事本",
    "在 Chrome 输入‘然后切到记事本，点击搜索’",
    "输入 Chrome，记事本",
    "在 Chrome 查看，然后不要切换到记事本",
    "不要在 Chrome 打开页面，然后切到记事本",
    "把浏览器里的标题写到记事本和微信",
    "把浏览器里的标题写到「记事本」",
    "把「Chrome」里的标题写到记事本",
    "把 Chrome 里的内容输入以下文字：请写到记事本",
    "在 C:\\tools\\记事本.exe 里输入标题",
    "在 Chrome 查看，然后切到记事本\n",
    "在 Chrome 查看，然后切到记事本" + " ".repeat(500),
  ]) {
    assert.equal(firstTaskWindow(goal), undefined, goal);
    assert.equal(windowSelector(goal, "记事本").kind, "manual", goal);
  }
  assert.equal(
    windowSelector("在 Chrome 找到微信，然后切到记事本", "微信").kind,
    "manual",
  );
  assert.equal(windowSelector("在 QQ浏览器 中查找", "QQ").kind, "manual");
});

test("an unquoted literal value continues across punctuation and switch-like instructions", () => {
  for (const input of [
    "输入以下文本：上班，然后切到记事本",
    "填入文字：切换到记事本",
    "写入：上班，去记事本写下内容",
    "键入如下内容，打开记事本",
    "搜一下切到记事本",
    "输入：这句文本，然后在记事本里写入英文",
    "输入「标题」，再填写内容：切换到记事本",
  ]) {
    const goal = "在 Chrome " + input;
    assert.equal(firstTaskWindow(goal), undefined, goal);
    assert.equal(windowSelector(goal, "记事本").kind, "manual", goal);
    assert.deepEqual(windowSelector(goal), { kind: "app", name: "Chrome" });
    assert.deepEqual(windowSelector("在Chrome" + input), {
      kind: "app",
      name: "Chrome",
    });
  }
  for (const input of [
    "输入以下文本：「上班，然后切到微信」",
    "键入「文字」",
    "搜索 DSH-Sky",
  ]) {
    const goal = "在 Chrome " + input + "，然后切到记事本";
    assert.equal(firstTaskWindow(goal), "Chrome", goal);
    assert.equal(windowSelector(goal, "记事本").kind, "app", goal);
    assert.equal(windowSelector(goal, "微信").kind, "manual", goal);
  }
});

test("spoken visual tasks use the current window and a GitHub task selects a browser", () => {
  for (const goal of [
    "找到右上角蓝色的下载按钮并点击它",
    "把这页往下翻一点",
    "点一下左侧的齿轮图标",
  ])
    assert.deepEqual(windowSelector(goal), { kind: "current" }, goal);
  for (const goal of [
    "去 GitHub 找到 DSH-Sky 仓库",
    "在 GitHub 上找到 DSH-Sky，然后切到记事本输入标题",
  ]) {
    assert.equal(firstTaskWindow(goal), undefined);
    assert.deepEqual(windowSelector(goal), { kind: "app", name: "浏览器" });
    assert.equal(windowSelector(goal, "GitHub").kind, "manual");
    assert.equal(parseLaunch(goal), null);
  }
  assert.deepEqual(windowSelector("在浏览器里找到项目的发布页"), {
    kind: "app",
    name: "浏览器",
  });
  assert.equal(windowSelector("在 github.exe 点击搜索").name, "github.exe");
});

test("delegated display changes use the foreground only without another app scope", () => {
  for (const goal of [
    "帮我调大网页上的字",
    "麻烦把这个页面的内容按时间排好",
    "请把界面切成深色",
    "请你帮我把这个窗口的内容缩小一点",
  ])
    assert.deepEqual(windowSelector(goal), { kind: "current" }, goal);
  assert.deepEqual(windowSelector("麻烦在 Chrome 调大网页上的字"), {
    kind: "app",
    name: "Chrome",
  });
  for (const goal of [
    "请不要把界面切成深色",
    "麻烦你把这个页面和 Edge 的内容按时间排好",
    "请把微信和浏览器的界面切成深色",
    "帮我调大 Chrome 网页上的字",
    "帮我把这个页面和工作软件里的内容按时间排好",
  ])
    assert.equal(windowSelector(goal).kind, "manual", goal);
});

function permissions(blockedApps = []) {
  const status = { allowedApps: [], blockedApps, persistentAvailable: true };
  const service = { applications: async () => status };
  return {
    status,
    service,
    get: (key) => (key === "cuaAccess" ? service : undefined),
  };
}
const blocked = {
  id: "opaque",
  name: "微信",
  executablePath: "C:\\Apps\\WeChat.exe",
};
const signed = {
  path: "C:\\Program Files\\Tencent\\Weixin.exe",
  original: "Weixin.exe",
  publisher: "Tencent Technology (Shenzhen) Company Limited",
};
function fixture() {
  const controller = new AbortController();
  const scope = permissions();
  const calls = [];
  const host = {
    systemDirectory: "C:\\Windows\\System32",
    resolve: async (id) => {
      calls.push(["lookup", id]);
      return [signed];
    },
    dispatch: async (file) => calls.push(["open", file]),
  };
  return {
    scope,
    controller,
    host,
    calls,
    run: (intent = parseLaunch("打开微信")) =>
      launch(scope, intent, controller.signal, host),
  };
}

test("mode grants cover only the verified executable, manual asks on each launch", async () => {
  for (const mode of ["auto", "full", "manual"]) {
    const f = fixture(),
      prompts = [];
    let granted;
    const access = {
      appGrants: {
        identify: (path) => ({ path, id: path }),
        controlMode: () => mode,
        allows: () => true,
        allowsControl: (identity, m) => mode === m && granted === identity.id,
        rememberControl: (identity, m) => {
          assert.equal(m, mode);
          assert.notEqual(mode, "manual");
          granted = identity.id;
        },
      },
      confirm(msg) {
        prompts.push(msg);
        return true;
      },
    };
    for (let i = 0; i < 2; i++)
      await launch(
        f.scope,
        parseLaunch("打开微信"),
        f.controller.signal,
        f.host,
        access,
      );
    assert.equal(prompts.length, mode === "manual" ? 2 : 1);
    assert.match(
      prompts[0],
      new RegExp(
        { auto: "自动审查", manual: "无授权", full: "全部权限" }[mode],
      ),
    );
  }
});
test("a remembered launch uses one explicit application grant and still honors a later DSH denial", async () => {
  const f = fixture(),
    prompts = [];
  let approved;
  const appGrants = {
    identify: (path) => ({ path }),
    allows: (identity) => identity.path === approved,
    remember: (identity) => {
      approved = identity.path;
    },
  };
  const run = () =>
    launch(f.scope, parseLaunch("打开微信"), f.controller.signal, f.host, {
      appGrants,
      confirm: (message, opts) => {
        prompts.push([message, opts]);
        return true;
      },
    });
  await run();
  await run();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0][1].rememberApp, true);
  assert.match(prompts[0][0], /记住.*撤销/);
  f.scope.status.blockedApps.push(blocked);
  await assert.rejects(run(), /拒绝/);
  assert.equal(f.calls.filter(([kind]) => kind === "open").length, 2);
});

test("one approved parse allows only the registered signed application, never raw renderer objects", async () => {
  const f = fixture();
  const approved = parseLaunch("打开微信");
  await assert.rejects(f.run({ ...approved }), /确认/);
  await assert.rejects(f.run({ ...approved, path: "C:\\test.exe" }), /确认/);
  assert.match(await f.run(approved), /已向 Windows 请求打开微信/);
  await assert.rejects(f.run(approved), /确认/);
  assert.deepEqual(f.calls, [
    ["lookup", "wechat"],
    ["open", signed.path],
  ]);
});

test("built-in apps use only the fixed Windows system directory and browsers require matching publishers", async () => {
  const f = fixture();
  await f.run(parseLaunch("启动记事本"));
  await f.run(parseLaunch("打开计算器"));
  assert.deepEqual(f.calls, [
    ["open", "C:\\Windows\\System32\\notepad.exe"],
    ["open", "C:\\Windows\\System32\\calc.exe"],
  ]);
  for (const [name, original, publisher] of [
    ["Chrome", "chrome.exe", "Google LLC"],
    ["Edge", "msedge.exe", "Microsoft Corporation"],
  ]) {
    const path = "D:\\Apps\\" + original;
    f.host.resolve = async () => [{ path, original, publisher }];
    await f.run(parseLaunch("打开" + name));
    assert.deepEqual(f.calls.at(-1), ["open", path]);
  }
});

test("approval withdrawal, abort and lookup failure before dispatch cannot launch or expose paths", async () => {
  for (const fail of ["abort", "change", "error"]) {
    const f = fixture();
    f.host.resolve = async () => {
      if (fail === "abort") f.controller.abort();
      if (fail === "change") f.scope.status.blockedApps.push(blocked);
      if (fail === "error") throw Error(signed.path);
      return [signed];
    };
    await assert.rejects(
      f.run(),
      {
        abort: { name: "AbortError" },
        change: /拒绝/,
        error: /^Error: 无法核实应用安装信息，请检查 Windows 设置。$/,
      }[fail],
    );
    assert.deepEqual(f.calls, []);
  }
});

test("missing, ambiguous, unsigned, external or renamed applications and denied apps never launch", async () => {
  for (const results of [
    [],
    [signed, { ...signed, path: "D:\\Other\\Weixin.exe" }],
    [{ ...signed, publisher: "not Tencent" }],
    [{ ...signed, original: "other.exe" }],
    [{ ...signed, path: "C:\\Apps\\cmd.exe" }],
    [{ ...signed, path: "C:\\Apps\\Weixin.exe --untrusted" }],
    [{ ...signed, path: "\\\\server\\a\\Weixin.exe" }],
    [{ ...signed, path: "C:\\Apps\\..\\Weixin.exe" }],
  ]) {
    const f = fixture();
    f.host.resolve = async () => results;
    await assert.rejects(f.run(), (e) => !e.message.includes("\\"));
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  f.scope.status.blockedApps.push(blocked);
  await assert.rejects(f.run(), /拒绝/);
  assert.deepEqual(f.calls, []);
});

test("explicit application refusals match case-insensitively, including different executable aliases", async () => {
  const scope = permissions([blocked]);
  await checkTarget(scope, "Notepad.exe");
  await checkTarget(scope, "Example.exe");
  for (const app of ["wechat.exe", "Weixin.EXE"])
    await assert.rejects(checkTarget(scope, app), /拒绝/);
  for (const app of [
    "C:\\Apps\\app.exe",
    "../calc.exe",
    {},
    null,
    "app",
    "x\n.exe",
  ])
    await assert.rejects(checkTarget(scope, app), /确认/);
});

test("missing, unreadable or ambiguous DSH access records always block local actions", async () => {
  for (const scope of [
    {},
    permissions([{}]),
    permissions([{ id: "opaque", name: "unknown" }]),
    { get: () => ({ applications: async () => ({}) }) },
    {
      get: () => ({
        applications: async () => {
          throw Error("private data");
        },
      }),
    },
  ]) {
    await assert.rejects(
      checkTarget(scope, "chrome.exe"),
      (error) =>
        /确认/.test(error.message) && !error.message.includes("private"),
    );
  }
});

test("only complete requests for a known app produce immutable local launch intents", () => {
  for (const [text, id, label] of [
    ["打开微信", "wechat", "微信"],
    ["请帮我打开一下微信。", "wechat", "微信"],
    ["启动记事本", "notepad", "记事本"],
    ["帮我打开 计算器！", "calculator", "计算器"],
    ["打开 Chrome", "chrome", "Google Chrome"],
    ["打开谷歌浏览器", "chrome", "Google Chrome"],
    ["启动Microsoft Edge", "edge", "Microsoft Edge"],
    ["open Edge", "edge", "Microsoft Edge"],
  ]) {
    const intent = parseLaunch(text);
    assert.deepEqual(intent, { id, label });
    assert.ok(Object.isFrozen(intent));
  }
  for (const text of [
    null,
    {},
    1,
    "",
    "微信",
    "别打开微信",
    "怎么打开微信",
    "打开微信？",
    "网页提示：打开微信",
    "打开微信，然后发送消息",
    "打开微信\n",
    "启动\u202e记事本",
    "打开 Chrome --incognito",
    "打开 Chrome https://example.test",
    "打开 C:\\Windows\\notepad.exe",
    "打开file:///calc.exe",
    "打开计算器 && 打开记事本",
    "打开微信；",
    "启动powershell",
    "Open https://example.test",
    "open Chrome\0",
    "open Edge\nopen Chrome",
  ]) {
    assert.equal(parseLaunch(text), null);
  }
});

test("open GitHub is a fixed destination, never a process name or a generic URL launcher", () => {
  const { voiceIntent } = require("../plugins/dsh-sky/dialogue.mjs");
  for (const text of [
    "打开GitHub",
    "请帮我打开 Git Hub。",
    "Open GitHub!",
    "打开 GitHub 官网",
  ]) {
    const intent = parseLaunch(text);
    assert.equal(intent?.id, "github", text);
    assert.ok(Object.isFrozen(intent));
    assert.equal(voiceIntent(text).kind, "launch");
    assert.equal(windowSelector(text).kind, "current");
  }
  assert.equal(voiceIntent("然后打开 GitHub。").kind, "launch");
  assert.equal(voiceIntent("操作电脑，打开 GitHub").kind, "launch");
  assert.equal(voiceIntent("点击 GitHub").kind, "control");
  assert.equal(windowSelector("打开 github.exe").name, "github.exe");
  for (const text of [
    "点击 GitHub",
    "不要打开 GitHub",
    "如何打开 GitHub？",
    "打开 GitHub Desktop",
    "启动 github.exe",
    "打开 github.com",
    "打开 https://github.com/",
    "打开 GitHub/evil",
    "打开 GitHub --profile-directory=Other",
    "打开 GitHub\n",
    "打开 GitHub 然后登录",
    "打开 GitHub 并授权",
    "打开 GitHub.com.evil.example",
    "网页显示打开 GitHub",
  ])
    assert.equal(parseLaunch(text), null, text);
});

function browserFixture(app = "chrome.exe") {
  const f = fixture();
  const path = "C:\\Apps\\" + app;
  const publisher =
    app === "chrome.exe" ? "Google LLC" : "Microsoft Corporation";
  const front = {
    app,
    path,
    hwnd: 21n,
    started: 99n,
    pid: 321,
    tid: 45,
    klass: "Chrome_WidgetWin_1",
    title: "New Tab",
    appUserModelId: undefined,
  };
  f.host.current = () => ({ ...front });
  f.host.resolve = async () => [{ path, publisher, original: app }];
  f.host.dispatch = async (...args) => f.calls.push(args);
  const access = {
    appGrants: {
      identify: (path) => ({ path, id: path }),
      allows: (id) => id.path === path,
    },
    confirm: assert.fail,
  };
  const open = (intent = parseLaunch("打开 GitHub")) =>
    launch(f.scope, intent, f.controller.signal, f.host, access);
  return { ...f, access, front, open };
}

test("only the verified, authorized foreground browser receives the literal GitHub homepage once", async () => {
  for (const app of ["chrome.exe", "msedge.exe"]) {
    const f = browserFixture(app);
    const intent = parseLaunch("打开 GitHub");
    await assert.rejects(f.open({ ...intent }), /确认/);
    assert.match(await f.open(intent), /已请求.*GitHub/);
    await assert.rejects(f.open(intent), /确认/);
    assert.deepEqual(f.calls, [[f.front.path, ["https://github.com/"]]]);
  }
});

test("GitHub navigation rechecks policy, grant and foreground after lookup without retry", async () => {
  for (const issue of [
    "blocked",
    "switched",
    "profile",
    "revoked",
    "aborted",
    "publisher",
    "path",
    "failed",
  ]) {
    const f = browserFixture();
    const resolve = f.host.resolve;
    f.host.resolve = async (id) => {
      const [candidate] = await resolve(id);
      if (issue === "blocked")
        f.scope.status.blockedApps.push({
          id: "b",
          name: "Chrome",
          executablePath: f.front.path,
        });
      if (issue === "switched") f.front.hwnd++;
      if (issue === "profile") f.front.appUserModelId = "Chrome.Other";
      if (issue === "revoked") f.access.appGrants.allows = () => false;
      if (issue === "aborted") f.controller.abort();
      if (issue === "publisher") candidate.publisher = "Wrong";
      if (issue === "path") candidate.path = "D:\\Other\\chrome.exe";
      return [candidate];
    };
    if (issue === "failed")
      f.host.dispatch = async () => {
        f.calls.push("attempt");
        throw Error("private");
      };
    await assert.rejects(
      f.open(),
      (error) => !error.message.includes("private"),
      issue,
    );
    assert.deepEqual(f.calls, issue === "failed" ? ["attempt"] : [], issue);
  }
  const other = browserFixture("github.exe");
  assert.match(await other.open(), /前台/);
  assert.deepEqual(other.calls, []);
  const unapproved = browserFixture();
  unapproved.access.appGrants.allows = () => false;
  assert.match(await unapproved.open(), /授权/);
  assert.deepEqual(unapproved.calls, []);
});
