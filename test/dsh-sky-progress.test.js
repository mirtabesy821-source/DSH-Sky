const test = require("node:test");
const assert = require("node:assert/strict");
const { createProgress } = require("../plugins/dsh-sky/progress.mjs");

test("early receipts survive a long task without retaining its text or controls", () => {
  const task = createProgress("把示例内容转到目标窗口后浏览到末尾");
  assert.equal(task.snapshot(), undefined);
  task.record({ app: "Source.exe", action: "click", label: "复制内容" });
  task.record({ app: "Target.exe", action: "switch" });
  task.record({ app: "Target.exe", action: "type", text: "private words" });
  task.record({ app: "Target.exe", action: "point", label: "model caption" });
  for (let i = 0; i < 70; i++)
    task.record({ app: "target.EXE", action: "scroll" });
  const summary = task.snapshot();
  assert.equal(summary.total, 74);
  assert.deepEqual(summary.receipts, {
    click: 1,
    switch: 1,
    type: 1,
    point: 1,
    scroll: 70,
  });
  assert.deepEqual(summary.byApp, [
    { id: 1, click: 1 },
    { id: 2, switch: 1, type: 1, point: 1, scroll: 70 },
  ]);
  assert.equal(summary.currentApp, 2);
  assert.doesNotMatch(
    JSON.stringify(summary),
    /示例|复制|private|caption|\.exe|approved|completed/i,
  );
});

test("only a fresh post-action change starts a stage, including after a wait", () => {
  const task = createProgress("浏览列表");
  const app = "Reader.exe";
  task.observe({ app });
  assert.equal(task.snapshot(), undefined);
  task.record({ app, action: "click" });
  task.observe({ app, changed: false });
  task.observe({ app, changed: false });
  assert.equal(task.snapshot().unchanged, 1);
  task.record({ app, action: "scroll" });
  task.observe({ app, changed: false });
  assert.equal(task.snapshot().unchanged, 2);
  task.observe({ app, changed: true });
  task.observe({ app, changed: true });
  assert.equal(task.snapshot().unchanged, 0);
  assert.equal(task.snapshot().changes, 1);
  task.record({ app: "Two.exe", action: "switch" });
  task.observe({ app: "Two.exe" });
  assert.equal(task.snapshot().lastChangeAt, 2);
  for (let i = 0; i < 50; i++) {
    task.record({ app: "Two.exe", action: "scroll" });
    task.observe({ app: "Two.exe", changed: true });
  }
  const summary = task.snapshot();
  assert.deepEqual(summary.stages[0], { step: 2, app: 1, action: "scroll" });
  assert.equal(summary.changes, 51);
  assert.equal(summary.lastChangeAt, 53);
});

test("a return to a recent view is a hint scoped by app, not a new action", () => {
  const task = createProgress("检查两页内容");
  const app = "Example.exe";
  task.observe({ app, view: "first-page" });
  task.record({ app, action: "click" });
  task.observe({ app, view: "other-page", changed: true });
  task.record({ app, action: "click" });
  task.observe({ app, view: "first-page", changed: true });
  const summary = task.snapshot();
  assert.equal(summary.revisitedAfter, 2);
  assert.equal(summary.total, 2);
  assert.doesNotMatch(JSON.stringify(summary), /first-page|other-page/);
  task.record({ app, action: "scroll" });
  task.observe({ app, view: "first-page", changed: false });
  assert.equal(task.snapshot().revisitedAfter, undefined);
  task.record({ app: "Second.exe", action: "switch" });
  task.observe({ app: "Second.exe", view: "other-page" });
  assert.equal(task.snapshot().revisitedAfter, undefined);
  task.record({ app, action: "switch" });
  task.observe({ app, view: "first-page" });
  assert.equal(task.snapshot().revisitedAfter, 2);
});

test("literal ordered clicks retain receipt positions, never a completion claim", () => {
  const app = "Example.exe";
  const task = createProgress("先点击「偏好」，然后点击通知，再点击外观");
  const click = (label) => task.record({ app, action: "click", label });
  click("通知");
  click("偏好设置");
  task.record({ app, action: "point", label: "偏好" });
  click("偏好");
  for (let i = 0; i < 42; i++) task.record({ app, action: "scroll" });
  task.record({ app: "Other.exe", action: "click", label: "通知" });
  click("通知");
  assert.deepEqual(task.snapshot().orderedClicks, {
    count: 3,
    receiptSteps: [4, 48],
  });
  click("外观");
  assert.deepEqual(task.snapshot().orderedClicks.receiptSteps, [4, 48, 49]);
  assert.doesNotMatch(
    JSON.stringify(task.snapshot()),
    /偏好|通知|外观|completed/,
  );
  for (const goal of [
    "如果出现通知，点击偏好，然后点击通知",
    "输入「点击偏好，然后点击通知」",
    "点击偏好，然后点击偏好",
    "点击偏好，然后不要点击通知",
  ]) {
    const ambiguous = createProgress(goal);
    ambiguous.record({ app, action: "click", label: "偏好" });
    assert.equal(ambiguous.snapshot().orderedClicks, undefined);
  }
});

test("bounded per-app summaries preserve early actions and count later receipts", () => {
  const task = createProgress("浏览已授权窗口");
  for (let i = 0; i < 400; i++) {
    const app = "Example" + i + ".exe";
    task.record({ app, action: "switch" });
    task.record({ app, action: "scroll" });
    task.observe({ app, changed: true, view: "private capture " + i });
  }
  const summary = task.snapshot();
  assert.equal(summary.total, 800);
  assert.equal(summary.byApp.length, 6);
  assert.equal(summary.currentApp, 0);
  assert.deepEqual(summary.otherApps, { switch: 394, scroll: 394 });
  assert.equal(summary.changes, 400);
  assert.equal(summary.stages.length, 4);
  assert.ok(JSON.stringify(summary).length < 1024);
  task.record({ app: "Example0.exe", action: "click" });
  task.observe({
    app: "Example0.exe",
    changed: true,
    view: "private capture 0",
  });
  assert.equal(task.snapshot().currentApp, 1);
  assert.equal(task.snapshot().revisitedAfter, undefined);
  assert.deepEqual(task.snapshot().byApp[0], {
    id: 1,
    switch: 1,
    scroll: 1,
    click: 1,
  });
});

test("snapshots are detached and cleared tasks cannot accept late data", () => {
  const task = createProgress("点击甲，再点击乙");
  const app = "Example.exe";
  task.record({ app, action: "click", label: "甲" });
  task.observe({ app, changed: true, view: "example" });
  for (let i = 0; i < 8; i++)
    task.record({ app: "App" + i + ".exe", action: "switch" });
  const snapshot = task.snapshot();
  const original = structuredClone(snapshot);
  snapshot.receipts.click = 1000;
  snapshot.byApp[0].click = 1000;
  snapshot.orderedClicks.receiptSteps.push(1000);
  snapshot.stages[0].action = "type";
  snapshot.otherApps.switch = 1000;
  assert.deepEqual(task.snapshot(), original);
  task.clear();
  task.clear();
  assert.equal(task.snapshot(), undefined);
  assert.throws(() => task.record({ app, action: "click" }));
  assert.throws(() => task.observe({ app, changed: true }));
  assert.equal(task.snapshot(), undefined);
  assert.equal(createProgress("点击甲，再点击乙").snapshot(), undefined);
});

test("invalid observations and unrecognized receipts cannot enter the history", () => {
  const task = createProgress("查看通知");
  const app = "Example.exe";
  for (const action of ["done", "wait", "approve", "constructor", "free text"])
    assert.throws(() => task.record({ app, action }), TypeError);
  assert.throws(() => task.record({ app: "", action: "click" }), TypeError);
  assert.equal(task.snapshot(), undefined);
  task.record({ app, action: "click" });
  assert.throws(() => task.observe({ app, changed: "true" }), TypeError);
  task.observe({ app, changed: false });
  assert.equal(task.snapshot().unchanged, 1);
  assert.deepEqual(task.snapshot().receipts, { click: 1 });
});

test("an explicit list keeps its early indices within a 2 KiB planner budget", () => {
  const labels = Array.from({ length: 16 }, (_, i) => "Private" + i);
  const task = createProgress("依次点击" + labels.join("、"));
  for (const label of labels)
    task.record({ app: "App0.exe", action: "click", label });
  for (let i = 0; i < 8; i++) {
    const app = "App" + i + ".exe";
    for (const action of ["switch", "point", "scroll", "type", "click"]) {
      task.record({ app, action });
      task.observe({ app, changed: true, view: "secret " + action });
    }
  }
  const summary = task.snapshot();
  assert.equal(summary.orderedClicks.receiptSteps.length, 16);
  assert.equal(summary.orderedClicks.receiptSteps[0], 1);
  const text = JSON.stringify(summary);
  assert.ok(Buffer.byteLength(text) < 2048);
  assert.doesNotMatch(text, /private|secret|\.exe/i);
});
