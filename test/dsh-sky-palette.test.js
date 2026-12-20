const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  createPalette,
  withCaption,
} = require("../plugins/dsh-sky/palette.mjs");

const id = "9e099970-4b18-44c8-88b5-a404efe82326";
function harness(overrides = {}) {
  const windows = new Map();
  const actions = [];
  const labels = [];
  const drawn = [];
  let em = 0;
  let handle = 20;
  const win = {
    CreateWindowExW(style, kind, text, flags) {
      windows.set(++handle, { style, kind, text, flags });
      return handle;
    },
    DestroyWindow: (hwnd) => windows.delete(hwnd),
    IsWindowVisible: (hwnd) => windows.get(hwnd)?.visible,
    SetWindowPos(hwnd, after, x, y, width, height, flags) {
      assert.ok(flags & 0x10);
      Object.assign(windows.get(hwnd), { x, y, width, height, visible: true });
      return 1;
    },
    ShowWindow(hwnd) {
      windows.get(hwnd).visible = false;
    },
    SystemParametersInfoW(_, size, rect) {
      rect.writeInt32LE(1400, 8);
      rect.writeInt32LE(800, 12);
      return 1;
    },
    GetDpiForWindow: () => 96,
    SendMessageW: (hwnd, msg) =>
      msg === 0xe ? windows.get(hwnd).text.length : 1,
    SetCue(hwnd, _, whileFocused, text) {
      Object.assign(windows.get(hwnd), { cue: text, whileFocused });
      return 1;
    },
    GetWindowTextW(hwnd, bytes, count) {
      return (
        bytes.write(windows.get(hwnd).text.slice(0, count - 1), "utf16le") / 2
      );
    },
    SetWindowTextW(hwnd, text) {
      windows.get(hwnd).text = text;
      return 1;
    },
    TranslateMessage: () => 1,
    GetCurrentInputMessageSource(source) {
      source[0] = 2;
      source[1] = 1;
      return 1;
    },
    DispatchMessageW: () => 1,
    CreateCompatibleDC: () => 2,
    CreateFontW(height) {
      em = -height;
      return 3;
    },
    GetTextExtentPoint32W(dc, text, count, size) {
      size[0] = Math.round(
        Array.from(text).reduce(
          (n, c) => n + (c.codePointAt(0) < 128 ? 0.5 : 1) * em,
          0,
        ),
      );
      size[1] = em;
      return 1;
    },
    CreateBitmap: () => 4,
    SelectObject: () => 5,
    SetBkMode: () => 1,
    SetTextColor: () => 0,
    DrawTextW(dc, label, count, rect, flags) {
      labels.push(label);
      drawn.push({ label, rect: [...rect] });
      assert.ok(flags & 0x800);
      return 1;
    },
    GetDIBits: (dc, bitmap, start, rows) => rows,
    DeleteDC: () => 1,
    DeleteObject: () => 1,
    UpdateLayeredWindow: () => 1,
    ...overrides,
  };
  const panel = createPalette(win, (event) => actions.push(event));
  function update(value, options = {}) {
    panel.update({ type: "palette", id, value, ...options });
  }
  function message(hwnd, type, param = 0, x = 0, y = 0) {
    const msg = Buffer.alloc(48);
    msg.writeBigUInt64LE(BigInt(hwnd));
    msg.writeUInt32LE(type, 8);
    msg.writeUInt32LE(param, 16);
    msg.writeInt16LE(x, 24);
    msg.writeInt16LE(y, 26);
    return panel.message(msg);
  }
  function click(x, y = 117) {
    const hwnd = windows.keys().next().value;
    message(hwnd, 0x201, 1, x, y);
    message(hwnd, 0x202, 0, x, y);
  }
  return {
    panel,
    actions,
    labels,
    drawn,
    win,
    windows,
    update,
    message,
    click,
  };
}

test("a compact one-line answer expands up to six rows and all 4000 characters can be read without executing input", () => {
  const h = harness();
  h.update("open");
  const [card, edit] = h.windows.values();
  h.update("reply", { text: "短答复" });
  assert.ok(card.height <= 180);
  assert.ok(h.labels.includes("执行"));
  assert.ok(h.labels.includes("短答复"));
  assert.ok(!h.labels.includes("下一页"));
  const answer = "一二三四五六七八九十".repeat(400);
  edit.text = "留在输入框的草稿";
  h.drawn.length = 0;
  h.update("reply", { text: answer });
  const restored = [];
  for (let i = 0; i < 40; i++) {
    const rows = h.drawn.filter((x) =>
      /^[一二三四五六七八九十]+$/.test(x.label),
    );
    assert.ok(rows.length > 0 && rows.length <= 6);
    restored.push(...rows.map((row) => row.label));
    assert.ok(card.height <= 325);
    if (restored.join("").length === answer.length) break;
    const [x, y, r, b] = h.drawn.find((item) => item.label === "下一页").rect;
    h.drawn.length = 0;
    h.click((x + r) >> 1, (y + b) >> 1);
  }
  assert.equal(restored.join(""), answer);
  assert.equal(edit.text, "留在输入框的草稿");
  assert.deepEqual(h.actions, []);
  h.panel.dispose();
});

test("captions follow the latest words in at most three text rows", () => {
  const h = harness();
  const pill = { width: 204, height: 40, pixels: new Uint32Array(204 * 40) };
  const shown = withCaption(
    h.win,
    1,
    pill,
    "第一段" + "示例".repeat(75) + "尾声🙂",
  );
  assert.ok(h.labels.length <= 3);
  assert.ok(h.labels.join("").endsWith("尾声🙂"));
  assert.ok(h.labels.join("").startsWith("…"));
  assert.ok(shown.height <= 130);
});

test("a short high-DPI work area gets fewer rows and independent page and confirmation clicks", () => {
  const h = harness({
    GetDpiForWindow: () => 192,
    SystemParametersInfoW(_, size, area) {
      area.writeInt32LE(984, 8);
      area.writeInt32LE(518, 12);
      return true;
    },
  });
  h.update("open");
  h.update("error", { text: "第一行\r\n第二行\n第三行\n第四行\n第五行" });
  const [[surface, card]] = h.windows;
  assert.ok(card.y + card.height <= 518);
  assert.ok(h.labels.includes("第一行") && h.labels.includes("第二行"));
  assert.ok(!h.labels.includes("第三行"));
  function flip(label) {
    const [l, t, r, b] = h.drawn.find((item) => item.label === label).rect;
    h.labels.length = h.drawn.length = 0;
    h.click((l + r) >> 1, (t + b) >> 1);
  }
  flip("下一页");
  assert.ok(h.labels.includes("第三行"));
  flip("上一页");
  assert.ok(h.labels.includes("第一行"));
  assert.deepEqual(h.actions, []);
  h.message(surface, 0x201, 1, 790, 400);
  h.update("confirm", { text: "允许打开记事本？" });
  h.message([...h.windows.keys()][0], 0x202, 0, 720, 160);
  assert.deepEqual(h.actions, []);
  h.click(720, 160);
  assert.deepEqual(h.actions, [{ type: "action", action: "approve", id }]);
});

test("a non-activating desktop palette owns a native Unicode edit and submits once on Enter", () => {
  const { panel, update, message, windows, actions, labels } = harness();
  update("open", { voice: "off" });
  const [[surface, card], [field, edit]] = windows;
  assert.equal(card.kind, "STATIC");
  assert.ok(card.style & 0x08000000);
  assert.equal(card.x + card.width / 2, 700);
  assert.equal(edit.kind, "EDIT");
  edit.text = "  把上周的会议整理一下  ";
  update("ready", { voice: "cloud" });
  assert.equal(edit.text, "  把上周的会议整理一下  ");
  assert.ok(labels.some((x) => x.includes("云端")));
  assert.equal(message(surface, 0x102, 13), false);
  assert.equal(actions.length, 0);
  message(field, 0x102, 13);
  message(field, 0x102, 13);
  assert.deepEqual(actions, [
    { type: "action", id, action: "send", text: "把上周的会议整理一下" },
  ]);
  assert.equal(windows.size, 0);
  panel.dispose();
});

test("computer control needs a deliberate press and sends typed goals without a recognizer", () => {
  const h = harness();
  h.update("open");
  const [surface, edit] = h.windows.values();
  assert.match(edit.cue, /电脑操作/);
  assert.doesNotMatch(edit.cue, /开麦/);
  h.click(396);
  assert.deepEqual(h.actions, []);
  assert.ok(h.labels.some((text) => text.includes("请输入")));
  const goal = "请在记事本里输入「第 1 项」";
  edit.text = goal;
  h.click(396);
  assert.deepEqual(h.actions, [
    { type: "action", action: "control", id, text: goal },
  ]);
  assert.ok(surface.style & 0x08000000);
  assert.equal(h.windows.size, 0);
});

test("an empty computer control click only starts the microphone with a visible, current voice prompt", () => {
  const h = harness();
  h.update("open");
  const [[hwnd], [, edit]] = h.windows;
  h.message(hwnd, 0x201, 1, 396, 117);
  h.update("ready", { voice: "cloud" });
  h.message(hwnd, 0x202, 0, 396, 117);
  assert.deepEqual(h.actions, []);
  assert.ok(edit.whileFocused);
  assert.match(edit.cue, /留空.*开麦/);
  for (const value of ["  ", "编辑\u202e文档", "新\u2028行", "\ud800"]) {
    edit.text = value;
    h.click(396);
    assert.deepEqual(h.actions, []);
  }
  edit.text = "";
  h.click(396);
  assert.deepEqual(h.actions, [{ type: "action", id, action: "controlMic" }]);
});

test("a 500-unit control limit preserves longer questions and does not send partial goals", () => {
  const h = harness();
  h.update("open");
  const edit = [...h.windows.values()][1];
  edit.text = "按".repeat(499) + "🖱";
  h.click(396);
  assert.deepEqual(h.actions, []);
  assert.ok(h.labels.some((x) => x.includes("500")));
  h.click(404, 68);
  assert.deepEqual(h.actions.pop(), {
    type: "action",
    id,
    action: "send",
    text: edit.text,
  });
  h.update("reply", { text: "已回复" });
  const goal = "试".repeat(500);
  [...h.windows.values()][1].text = goal;
  h.click(396);
  assert.deepEqual(h.actions.pop(), {
    type: "action",
    id,
    action: "control",
    text: goal,
  });
});

test("a failed cue or an unreadable draft cannot turn a control click into a microphone launch", () => {
  for (const override of [{ SetCue: () => 0 }, { GetWindowTextW: () => 0 }]) {
    const h = harness(override);
    h.update("open", { voice: "local" });
    if (override.GetWindowTextW) [...h.windows.values()][1].text = "仍有草稿";
    h.click(396);
    assert.deepEqual(h.actions, []);
    assert.ok(h.labels.some((label) => label.includes("输入")));
  }
});

test("both edges of a computer control click must come from a local pointer", () => {
  for (const text of ["", "滚动到下一页"]) {
    for (const fakeEdge of [1, 2]) {
      let edge = 0;
      const h = harness({
        GetCurrentInputMessageSource(source) {
          source[0] = 2;
          source[1] = ++edge === fakeEdge ? 2 : 1;
          return 1;
        },
      });
      h.update("open", { voice: "cloud" });
      [...h.windows.values()][1].text = text;
      h.click(396);
      assert.deepEqual(h.actions, []);
      assert.equal(h.windows.size, 2);
    }
  }
});

test("voice stays disabled until a recognizer is known and voice-only controls refuse drafts", () => {
  const { actions, windows, update, message, click } = harness();
  update("open");
  for (const x of [64, 174, 288, 396]) click(x);
  update("ready", { voice: "local", id: id.replace(/^9/, "1") });
  click(64);
  assert.equal(actions.length, 0);
  update("ready", { voice: "local" });
  const [surface] = windows.keys();
  message(surface, 0x201, 1, 64, 117);
  message(surface, 0x202, 0, 174, 117);
  assert.equal(actions.length, 0);
  click(64);
  assert.deepEqual(actions.pop(), { type: "action", action: "mic", id });
  assert.equal(windows.size, 0);
  update("ready", { voice: "local" });
  assert.equal(windows.size, 0);
  update("draft", { text: "查看画面" });
  assert.equal([...windows.values()][1].text, "查看画面");
  click(174);
  assert.equal(actions.length, 0);
  click(404, 68);
  assert.deepEqual(actions.pop(), {
    type: "action",
    action: "send",
    id,
    text: "查看画面",
  });
  update("reply", { text: "已完成" });
  click(174);
  assert.deepEqual(actions.pop(), { type: "action", action: "live", id });
  update("reply", { text: "已完成" });
  const edit = [...windows.values()][1];
  edit.text = "关注趋势";
  for (const x of [64, 174, 288]) click(x);
  assert.deepEqual(actions, []);
  assert.equal(edit.text, "关注趋势");
  edit.text = "";
  click(288);
  assert.deepEqual(actions.pop(), { type: "action", action: "chat", id });
});

test("DSH-Sky shows four equally spaced controls and leaves the gutters inactive at each DPI", () => {
  for (const dpi of [96, 120, 144, 192]) {
    const h = harness({ GetDpiForWindow: () => dpi });
    const px = (x) => Math.round((x * dpi) / 96);
    h.update("open", { voice: "cloud" });
    const [card] = h.windows.values();
    assert.equal(card.text, "DSH-Sky");
    const header = h.drawn.filter(({ rect }) => rect[1] < px(40));
    assert.deepEqual(
      header.map(({ label }) => label),
      ["DSH-Sky", "云端转写 · 可能计费", "实时音视频", "语音操控", "×"],
    );
    for (let i = 1; i < header.length; i++)
      assert.ok(header[i - 1].rect[2] <= header[i].rect[0]);
    const buttons = h.drawn.filter(({ rect }) => rect[1] === px(100));
    assert.deepEqual(
      buttons.map(({ label }) => label),
      ["语音输入", "连续对话", "边看边聊", "电脑操作"],
    );
    for (const x of [10, 121, 232, 343, 454]) h.click(px(x), px(117));
    assert.deepEqual(h.actions, []);
    for (const [i, action] of ["mic", "live", "chat", "controlMic"].entries()) {
      const left = 14 + 111 * i;
      const [x, , r] = buttons[i].rect;
      assert.ok(x >= px(left) && r <= px(left + 103));
      assert.ok(r - x >= px(56));
      for (const target of [left + 1, left + 51, left + 102]) {
        h.click(px(target), px(117));
        assert.deepEqual(h.actions.pop(), { type: "action", action, id });
        h.update("open", { voice: "cloud" });
      }
    }
    h.panel.dispose();
  }
});

test("the compact realtime entry stays visible at high DPI but needs voice and an empty draft", () => {
  for (const [dpi, voice] of [
    [96, "local"],
    [144, "cloud"],
    [192, "local"],
  ]) {
    const h = harness({ GetDpiForWindow: () => dpi });
    h.update("open", { voice: "off" });
    const [card, edit] = h.windows.values();
    assert.equal(card.height, Math.round((146 * dpi) / 96));
    const entry = h.drawn.find((x) => x.label === "实时音视频");
    assert.ok(entry);
    const [x, y, r, b] = entry.rect;
    assert.ok(x >= 0 && r < card.width && y >= 0 && b < card.height);
    const start = () => h.click((x + r) >> 1, (y + b) >> 1);
    start();
    assert.deepEqual(h.actions, []);
    h.update("ready", { voice });
    edit.text = "待编辑草稿";
    start();
    assert.equal(edit.text, "待编辑草稿");
    assert.ok(h.labels.some((label) => label.includes("清空")));
    assert.deepEqual(h.actions, []);
    h.drawn.length = 0;
    h.update("reply", { text: "回复".repeat(2000) });
    assert.ok(h.drawn.some((item) => item.label === "下一页"));
    assert.ok(h.drawn.some((item) => item.label === "实时音视频"));
    edit.text = "";
    start();
    assert.deepEqual(h.actions, [{ type: "action", action: "realtime", id }]);
    assert.equal(h.windows.size, 0);
    h.update("close");
    h.update("reply", { text: "过期答复" });
    assert.equal(h.windows.size, 0);
    h.panel.dispose();
  }
});

test("unified voice keeps the bar compact and needs a known recognizer and a truly empty field", () => {
  for (const dpi of [96, 144, 192]) {
    const h = harness({ GetDpiForWindow: () => dpi });
    h.update("open");
    const [[surface, card], [, edit]] = h.windows;
    assert.equal(card.height, Math.round((146 * dpi) / 96));
    const [x, y, r, b] = h.drawn.find((item) => item.label === "语音操控").rect;
    const cx = (x + r) >> 1;
    const cy = (y + b) >> 1;
    h.click(cx, cy);
    h.message(surface, 0x201, 1, cx, cy);
    h.update("ready", { voice: "cloud" });
    h.message(surface, 0x202, 0, cx, cy);
    assert.match(edit.cue, /Ctrl\+Alt\+J/);
    for (const text of ["  ", "草稿"]) {
      edit.text = text;
      h.click(cx, cy);
      assert.equal(edit.text, text);
    }
    edit.text = "";
    assert.deepEqual(h.actions, []);
    h.click(cx, cy);
    assert.deepEqual(h.actions, [{ type: "action", action: "unified", id }]);
    assert.equal(h.windows.size, 0);
  }
});

test("unified voice fails closed on a missing cue, a failed draft read or injected press", () => {
  for (const override of [
    { SetCue: () => 0 },
    { GetWindowTextW: () => 0 },
    ...[1, 2].map((badEdge) => {
      let edge = 0;
      return {
        GetCurrentInputMessageSource(source) {
          source[0] = 2;
          source[1] = ++edge === badEdge ? 2 : 1;
          return 1;
        },
      };
    }),
  ]) {
    const h = harness(override);
    h.update("open", { voice: "local" });
    if (override.GetWindowTextW) [...h.windows.values()][1].text = "草稿";
    h.click(380, 23);
    assert.deepEqual(h.actions, []);
    assert.equal(h.windows.size, 2);
  }
});

test("a spoken interruption drops the prompt and its pending press without losing the session", () => {
  const h = harness();
  const first = "556c87c5-52df-4400-9928-cff3624318b1";
  const next = "77a7b317-0764-45dc-912d-63b668b67bb8";
  h.update("open");
  h.update("confirm", {
    text: "授权「测试」执行任务？",
    appGrant: true,
    voiceGrant: true,
    approvalId: first,
  });
  assert.ok(h.labels.includes("仅本次会话"));
  const [old] = h.windows.keys();
  h.message(old, 0x201, 1, 368, 87);
  h.update("cancelConfirm", { id: next });
  assert.ok(h.panel.confirming());
  h.update("cancelConfirm");
  assert.equal(h.windows.size, 0);
  h.update("confirm", { text: "确认本次动作？", approvalId: next });
  const [fresh] = h.windows.keys();
  h.message(old, 0x202, 0, 368, 87);
  h.message(fresh, 0x202, 0, 368, 87);
  assert.deepEqual(h.actions, []);
  assert.ok(h.labels.includes("仅允许这一次"));
  h.click(368, 87);
  assert.deepEqual(h.actions, [
    { type: "action", id, action: "approve", approvalId: next },
  ]);
});

test("unified approval IDs follow the exact prompt including visual choices, rejection and invalid text", () => {
  const approvalId = "bd3d65fe-318a-4aad-a624-19956b4366b4";
  for (const [text, x, action] of [
    ["共享窗口？", 202, "approve"],
    ["共享窗口？", 350, "approveVisual"],
    ["共享窗口？", 82, "decline"],
    ["\u202e", null, "decline"],
  ]) {
    const h = harness();
    h.update("open");
    h.update("confirm", {
      text,
      offerVisual: true,
      appGrant: true,
      approvalId,
    });
    if (x) h.click(x, 87);
    assert.deepEqual(h.actions, [{ type: "action", id, action, approvalId }]);
    assert.equal(h.windows.size, 0);
  }
});

test("Escape and close clear input, ignore stale replies, and dismiss the palette without action", () => {
  for (const way of ["escape", "close", "host"]) {
    const { update, message, actions, windows, click } = harness();
    update("open", { voice: "cloud" });
    [...windows.values()][1].text = "private";
    if (way === "escape") message([...windows.keys()][1], 0x100, 27);
    if (way === "close") click(436, 19);
    if (way === "host") update("close");
    assert.deepEqual(
      actions,
      way === "host" ? [] : [{ type: "action", action: "close", id }],
    );
    update("reply", { text: "late text" });
    assert.equal(windows.size, 0);
  }
});

test("an independent confirmation never activates, approves only a matching physical click and defaults to decline", () => {
  for (const mode of [
    "approve",
    "cancel",
    "enter",
    "injected",
    "dismiss",
    "stale",
  ]) {
    const { update, message, actions, windows, click, panel, labels } = harness(
      mode === "injected"
        ? {
            GetCurrentInputMessageSource(source) {
              source[0] = 2;
              source[1] = 2;
              return 1;
            },
          }
        : {},
    );
    update("open", { voice: "local" });
    click(174);
    actions.length = 0;
    update("confirm", { text: "确认打开应用吗？" });
    assert.equal(windows.size, 1);
    const [[hwnd, confirm]] = windows;
    assert.ok(confirm.style & 0x08000000);
    assert.ok(confirm.y >= 50);
    assert.ok(labels.includes("确认打开应用吗？"));
    if (mode === "approve" || mode === "injected") click(367, 88);
    if (mode === "enter") message(hwnd, 0x100, 13);
    if (mode === "cancel") click(108, 88);
    if (mode === "dismiss") panel.dismiss();
    if (mode === "stale") {
      update("close");
      message(hwnd, 0x201, 1, 367, 88);
      message(hwnd, 0x202, 0, 367, 88);
      assert.equal(actions.length, 0);
    } else
      assert.deepEqual(actions, [
        {
          type: "action",
          action:
            mode === "dismiss"
              ? "close"
              : mode === "approve"
                ? "approve"
                : "decline",
          id,
        },
      ]);
    assert.equal(windows.size, 0);
  }
});

test("each new control confirmation fits a 90-character prompt and requires a fresh click at 200% DPI", () => {
  const h = harness({ GetDpiForWindow: () => 192 });
  h.update("open");
  [...h.windows.values()][1].text = "完成两个步骤";
  h.click(790, 230);
  assert.equal(h.actions.at(-1).action, "control");
  for (const [prefix, x, action] of [
    ["甲", 367, "approve"],
    ["乙", 108, "decline"],
  ]) {
    const text = prefix.repeat(90);
    h.labels.length = 0;
    h.update("confirm", { text });
    assert.equal(h.windows.size, 1);
    assert.equal(h.labels.slice(2, 6).join(""), text);
    const hwnd = h.windows.keys().next().value;
    h.message(hwnd, 0x202, 0, x * 2, 310);
    assert.ok(h.panel.confirming());
    h.click(x * 2, 310);
    assert.deepEqual(h.actions.at(-1), { type: "action", action, id });
    assert.equal(h.windows.size, 0);
  }
  assert.equal(h.actions.length, 3);
});

test("a confirmation with clipped, multiline or directional text is refused before display", () => {
  for (const text of ["", "请确认".repeat(31), "应用\n确定", "app\u202e危险"]) {
    const { update, actions, windows } = harness();
    update("open");
    update("confirm", { text });
    assert.deepEqual(actions, [{ type: "action", action: "decline", id }]);
    assert.equal(windows.size, 0);
  }
});

test("native app authorization offers distinct physical controls for UIA only and window pixels", () => {
  for (const [button, action] of [
    ["仅控件", "approve"],
    ["控件＋画面", "approveVisual"],
    ["取消", "decline"],
  ]) {
    const h = harness();
    h.update("open");
    h.update("confirm", {
      text: "授权「示例」仅本次任务，画面可选。",
      offerVisual: true,
    });
    const rect = h.drawn.find((x) => x.label === button).rect;
    h.click((rect[0] + rect[2]) >> 1, (rect[1] + rect[3]) >> 1);
    assert.deepEqual(h.actions, [{ type: "action", id, action }]);
  }
});
test("a point confirmation avoids covering the selected point", () => {
  const h = harness();
  h.update("open");
  h.update("confirm", { text: "单击这里？", avoidY: 112 });
  assert.ok([...h.windows.values()][0].y > 160);
  assert.ok(!h.labels.includes("控件＋画面"));
});
test("the application grant distinguishes a task from a single step", () => {
  const h = harness();
  h.update("open");
  h.update("confirm", { text: "授权「Example」本任务允许连续操作？" });
  assert.ok(h.labels.includes("仅允许本次任务"));
});
test("a result arriving during authorization dismisses the question and drops pending clicks", () => {
  const h = harness();
  h.update("open");
  h.update("confirm", { text: "允许本任务操作选定应用吗？" });
  const [old] = h.windows.keys();
  h.message(old, 0x201, 1, 368, 87);
  h.update("error", { text: "应用已关闭。" });
  h.message(old, 0x202, 0, 368, 87);
  assert.deepEqual(h.actions, []);
  assert.equal(h.panel.confirming(), false);
  assert.ok(h.labels.includes("应用已关闭。"));
});

test("the confirmation stays below the microphone indicator on a small high-DPI work area", () => {
  const h = harness({
    GetDpiForWindow: () => 288,
    SystemParametersInfoW(_, size, area) {
      area.writeInt32LE(1130, 8);
      area.writeInt32LE(530, 12);
      return true;
    },
  });
  h.update("open");
  h.drawn.length = 0;
  h.update("confirm", { text: "确认".repeat(45) });
  const [popup] = h.windows.values();
  assert.ok(popup.x >= 0 && popup.x + popup.width <= 1130);
  assert.ok(popup.y >= 3 * 52 && popup.y + popup.height <= 530);
  const [l, t, r, b] = h.drawn.find(
    (item) => item.label === "仅允许这一次",
  ).rect;
  h.click((l + r) >> 1, (t + b) >> 1);
  assert.deepEqual(h.actions, [{ type: "action", action: "approve", id }]);
});
