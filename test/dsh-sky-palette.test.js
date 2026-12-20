const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  createPalette,
  statusImage,
  withCaption,
} = require("../plugins/dsh-sky/palette.mjs");

const id = "9e099970-4b18-44c8-88b5-a404efe82326";
function harness(overrides = {}) {
  const windows = new Map();
  const actions = [];
  const labels = [];
  const drawn = [];
  const centers = new Map();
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
    CreateFontW: () => 3,
    text: {
      measure(text, size, bold, spacing, scale) {
        let width = 0;
        for (const c of text) {
          if (/\p{Mark}/u.test(c)) continue;
          const advance = /^\s$/.test(c)
            ? 0.3
            : /^[a-z0-9A-VX-Z]$/.test(c)
              ? 0.55
              : 1;
          width += advance * size + spacing;
        }
        return width * scale;
      },
      draw({ width, pixels }, items, scale) {
        for (const { text: label, rect, size, bold, spacing, color } of items) {
          labels.push(label);
          drawn.push({ label, rect: [...rect], size, bold, spacing, scale });
          const [l, t, r, b] = rect;
          // A single opaque glyph sample per label lets us check contrast
          // against the real background without depending on Windows fonts.
          const index = ((t + b) >> 1) * width + ((l + r) >> 1);
          centers.set(label, index);
          pixels[index] = 0xff000000 | color;
        }
      },
    },
    CreateBitmap: () => 4,
    SelectObject: () => 5,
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
  function click(x, y = 26) {
    const hwnd = windows.keys().next().value;
    message(hwnd, 0x201, 1, x, y);
    message(hwnd, 0x202, 0, x, y);
  }
  return {
    panel,
    actions,
    labels,
    drawn,
    centers,
    win,
    windows,
    update,
    message,
    click,
  };
}

test("the listening capsule and its hint use the same fractional scale for drawing and measurement", () => {
  for (const scale of [1, 1.25, 1.5, 2]) {
    const labels = [];
    const measures = [];
    const { win } = harness({
      text: {
        measure(text, size, bold, spacing, dpi) {
          measures.push([text, size, bold, spacing, dpi]);
          return text.length * (size + spacing) * dpi;
        },
        draw(image, items, dpi) {
          assert.equal(dpi, scale);
          labels.push(...items);
        },
      },
    });
    const pill = statusImage(win, scale, "正在听", true, false);
    const image = withCaption(win, scale, pill, "没有听清 · 请再说一次");
    assert.deepEqual(
      labels.map((l) => l.text),
      ["正在听", "没有听清 · 请再说一次"],
    );
    assert.equal(pill.width, Math.round(164 * scale));
    assert.ok(image.width > pill.width);
    for (const { text, rect, size, bold, spacing } of labels) {
      assert.ok(size >= 15 && spacing >= 0.5);
      assert.ok(
        measures.some(
          (m) =>
            m[0] === text &&
            m[1] === size &&
            m[2] === bold &&
            m[3] === spacing &&
            m[4] === scale,
        ),
      );
      assert.ok(rect[2] - rect[0] >= text.length * (size + spacing) * scale);
    }
  }
});

test("a compact one-line answer expands up to six rows and all 4000 characters can be read without executing input", () => {
  const h = harness();
  h.update("open");
  const [card, edit] = h.windows.values();
  h.update("reply", { text: "短答复" });
  assert.ok(card.height <= 180);
  assert.ok(h.labels.includes("发送"));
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

test("a short caption is only as wide as the listening bar", () => {
  const h = harness();
  const pill = { width: 164, height: 42, pixels: new Uint32Array(164 * 42) };
  const caption = withCaption(h.win, 1, pill, "已暂停后续操作");
  assert.equal(caption.width, 164);
  assert.equal(
    caption.pixels[(caption.height - 6) * caption.width + 82],
    0xffffffff,
  );
  assert.strictEqual(withCaption(h.win, 1, pill, ""), pill);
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
      area.writeInt32LE(340, 12);
      return true;
    },
  });
  h.update("open");
  h.update("error", { text: "第一行\r\n第二行\n第三行\n第四行\n第五行" });
  const [[surface, card]] = h.windows;
  assert.ok(card.y + card.height <= 340);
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
  assert.ok(!labels.some((x) => x.includes("云端")));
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
  h.update("open", { mode: "control" });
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
  h.update("open", { mode: "control" });
  const [[hwnd], [, edit]] = h.windows;
  h.message(hwnd, 0x201, 1, 396, 26);
  h.update("ready", { voice: "cloud" });
  h.message(hwnd, 0x202, 0, 396, 26);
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
  h.update("open", { mode: "control" });
  const edit = [...h.windows.values()][1];
  edit.text = "按".repeat(499) + "🖱";
  h.click(396);
  assert.deepEqual(h.actions, []);
  assert.ok(h.labels.some((x) => x.includes("500")));
  h.message([...h.windows.keys()][1], 0x102, 13);
  assert.deepEqual(h.actions, []);
  assert.equal(edit.text, "按".repeat(499) + "🖱");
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
    h.update("open", { mode: "control", voice: "local" });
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
      h.update("open", { mode: "control", voice: "cloud" });
      [...h.windows.values()][1].text = text;
      h.click(396);
      assert.deepEqual(h.actions, []);
      assert.equal(h.windows.size, 2);
    }
  }
});

test("the chosen entry has a single guarded action, a close target and no hidden mode strip", () => {
  const modes = {
    mic: "语音输入",
    live: "连续问答",
    view: "边看边聊",
    realtime: "实时音视频",
  };
  for (const [mode, label] of Object.entries(modes)) {
    for (const dpi of [96, 120, 144, 192]) {
      const h = harness({ GetDpiForWindow: () => dpi });
      const px = (n) => Math.round((n * dpi) / 96);
      h.update("open", { mode: "loading" });
      const [[loading, card]] = h.windows;
      assert.equal(h.windows.size, 1);
      assert.equal(card.height, px(52));
      h.update("ready", { mode, id: id.replace(/^9/, "1"), voice: "local" });
      assert.deepEqual(h.labels, ["×", "准备中"]);
      h.update("ready", { mode, voice: "off" });
      const [surface] = h.windows.keys();
      h.click(px(244), px(26));
      h.message(surface, 0x201, 1, px(244), px(26));
      h.labels.length = 0;
      h.update("ready", { mode, voice: "cloud" });
      h.message(surface, 0x202, 0, px(244), px(26));
      assert.notEqual(loading, surface);
      assert.equal(h.windows.size, 1);
      assert.deepEqual(h.labels, ["×", "云端转写 · 可能计费", label]);
      for (const [x, y] of [
        [199, 26],
        [301, 26],
        [250, 6],
        [250, 44],
        [64, 117],
        [396, 117],
      ])
        h.click(px(x), px(y));
      assert.deepEqual(h.actions, []);
      h.click(px(244), px(26));
      assert.deepEqual(h.actions, [
        { type: "action", id, action: mode === "view" ? "chat" : mode },
      ]);
      assert.equal(h.windows.size, 0);
      h.update("ready", { voice: "local", mode });
      assert.equal(h.windows.size, 0);
      h.update("close");
      h.update("reply", { text: "过期答复" });
      assert.equal(h.windows.size, 0);
    }
  }
});

test("a single voice draft opens text entry, cannot restart capture, and waits for explicit submission", () => {
  const h = harness();
  h.update("open", { mode: "mic", voice: "local" });
  h.click(245);
  h.update("draft", { text: "查看画面" });
  const [[, card], [, edit]] = h.windows;
  assert.equal(card.height, 52);
  assert.equal(edit.text, "查看画面");
  h.update("ready", { mode: "live", voice: "local" });
  h.click(245);
  assert.equal(h.actions.length, 1);
  assert.equal(edit.text, "查看画面");
  h.click(374);
  assert.deepEqual(h.actions.pop(), {
    type: "action",
    id,
    action: "send",
    text: "查看画面",
  });
});

const firstUse = {
  approvalId: "bd3d65fe-318a-4aad-a624-19956b4366b4",
  onboarding: true,
  voice: "cloud",
  text: "开启连续收音？",
};
test("readable button and disclosure labels fit their physical rectangles on all palette surfaces", () => {
  for (const dpi of [96, 120, 144, 192]) {
    const h = harness({ GetDpiForWindow: () => dpi });
    h.update("open", { mode: "standby" });
    h.update("open", { mode: "loading" });
    h.update("ready", { mode: "realtime", voice: "cloud" });
    h.update("open", { mode: "control", voice: "cloud" });
    h.update("error", { text: "上一步无法完成。".repeat(70) });
    h.update("confirm", firstUse);
    h.update("confirm", { ...firstUse, voice: "local" });
    h.update("confirm", {
      text: "授权「应用」？",
      appGrant: true,
      offerVisual: true,
    });
    for (const { label, rect, scale, size, bold, spacing } of h.drawn) {
      if (["▶", "×"].includes(label)) continue;
      assert.ok(size >= 14, label);
      const measured = h.win.text.measure(label, size, bold, spacing, scale);
      assert.ok(measured <= rect[2] - rect[0], label + " at " + dpi + " DPI");
      assert.ok(size * scale <= rect[3] - rect[1]);
    }
    h.panel.dispose();
  }
});
test("first use shows one fixed native disclosure and requires a distinct, matching click", () => {
  for (const dpi of [96, 120, 144, 192])
    for (const voice of ["local", "cloud"]) {
      const h = harness({ GetDpiForWindow: () => dpi });
      h.update("open", { mode: "loading" });
      h.update("confirm", { ...firstUse, voice });
      const [[hwnd, card]] = h.windows;
      assert.equal(h.windows.size, 1);
      assert.equal(card.width, Math.round((380 * dpi) / 96));
      assert.ok(
        h.labels.some((line) =>
          line.includes(voice === "cloud" ? "上传至 DeepSeek" : "本机转写"),
        ),
      );
      for (const text of [
        "计费",
        "开麦",
        "撤销",
        "10 分钟",
        "停止",
        "另行授权",
        "暂不开启",
      ])
        assert.ok(h.labels.some((line) => line.includes(text)));
      const [l, t, r, b] = h.drawn.find(
        (item) => item.label === "允许并开始",
      ).rect;
      const x = (l + r) >> 1,
        y = (t + b) >> 1;
      h.message(hwnd, 0x202, 0, x, y);
      h.click(Math.round((182 * dpi) / 96), y);
      assert.deepEqual(h.actions, []);
      h.click(x, y);
      assert.deepEqual(h.actions, [
        {
          type: "action",
          id,
          action: "approve",
          approvalId: firstUse.approvalId,
        },
      ]);
      assert.equal(h.windows.size, 0);
    }
});
test("injected input on either edge cannot start voice or remember consent", () => {
  for (const badEdge of [1, 2])
    for (const mode of ["mic", "live", "view", "realtime", "first"]) {
      let edge = 0;
      const h = harness({
        GetCurrentInputMessageSource(source) {
          source[0] = 2;
          source[1] = ++edge === badEdge ? 2 : 1;
          return 1;
        },
      });
      if (mode === "first") {
        h.update("open", { mode: "loading" });
        h.update("confirm", firstUse);
        h.click(275, 171);
        assert.deepEqual(h.actions, [
          {
            type: "action",
            id,
            action: "decline",
            approvalId: firstUse.approvalId,
          },
        ]);
      } else {
        h.update("open", { mode, voice: "local" });
        h.click(245);
        assert.deepEqual(h.actions, []);
      }
    }
});
test("decline, Enter, missing voice and an invalid identifier cannot grant continuous voice", () => {
  for (const cause of ["decline", "enter", "off", "invalid"]) {
    const h = harness();
    h.update("open", { mode: "loading" });
    h.update("confirm", {
      ...firstUse,
      ...(cause === "off" && { voice: "off" }),
      ...(cause === "invalid" && { approvalId: "broken" }),
    });
    if (cause === "decline") h.click(84, 169);
    if (cause === "enter") h.message([...h.windows.keys()][0], 0x100, 13);
    assert.equal(h.actions.length, 1);
    assert.equal(h.actions[0].action, "decline");
    assert.equal(h.windows.size, 0);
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
  h.update("open", { mode: "control" });
  [...h.windows.values()][1].text = "完成两个步骤";
  h.click(790, 52);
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

test("permission cards wrap by width, preserving graphemes, executable names and every character before approval", () => {
  for (const dpi of [96, 120, 144, 192, 288]) {
    const h = harness({ GetDpiForWindow: () => dpi });
    h.update("open");
    const text = (
      "允".repeat(22) + "e\u0301 chrome.exe 在 GitHub 中搜索示例。"
    ).padEnd(165, "询");
    h.drawn.length = 0;
    h.update("confirm", {
      text,
      appGrant: true,
      rememberApp: true,
      offerVisual: true,
      approvalId: firstUse.approvalId,
    });
    const rows = h.drawn.slice(2, -3);
    assert.equal(rows.map((item) => item.label).join(""), text);
    for (const part of ["e\u0301", "chrome.exe", "GitHub"])
      assert.ok(
        rows.some((item) => item.label.includes(part)),
        part,
      );
    for (const item of rows) {
      const { label, rect, scale, size, bold, spacing } = item;
      assert.ok(
        h.win.text.measure(label, size, bold, spacing, scale) <=
          rect[2] - rect[0],
      );
    }
    const [l, t, r, b] = h.drawn.find(
      (item) => item.label === "记住 · 仅控件",
    ).rect;
    assert.ok(t > rows.at(-1).rect[3]);
    h.click((l + r) >> 1, (t + b) >> 1);
    assert.equal(h.actions.at(-1).action, "approve");
  }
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

test("remembering an application is explicit and never silently includes later screenshots", () => {
  const approvalId = "556c87c5-52df-4400-9928-cff3624318b1";
  for (const [offerVisual, label, action] of [
    [false, "允许并记住", "approve"],
    [true, "记住 · 仅控件", "approve"],
    [true, "记住＋本次画面", "approveVisual"],
  ]) {
    const h = harness();
    h.update("open");
    h.update("confirm", {
      text: "授权「Chrome」并记住普通操作？",
      offerVisual,
      rememberApp: true,
      appGrant: true,
      approvalId,
    });
    const button = h.drawn.find((x) => x.label === label);
    assert.ok(button);
    const rect = button.rect;
    h.click((rect[0] + rect[2]) >> 1, (rect[1] + rect[3]) >> 1);
    assert.deepEqual(h.actions, [{ type: "action", id, action, approvalId }]);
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

test("white permission cards keep disclosure text and each decision legible", () => {
  const dark = 0xff151a26,
    white = 0xffffffff,
    pale = 0xffeef1f6,
    warning = 0xff924500;
  for (const prompt of [
    firstUse,
    { ...firstUse, voice: "local" },
    { text: "确认单击标注位置？", avoidY: 450 },
    { text: "授权「示例」本次使用？", appGrant: true },
    { text: "授权「示例」本次使用？", appGrant: true, offerVisual: true },
  ]) {
    let layer, stride;
    const h = harness({
      CreateBitmap(width, height, planes, depth, pixels) {
        if (pixels instanceof Uint32Array) {
          layer = pixels;
          stride = width;
        }
        return 4;
      },
    });
    h.update("open", { mode: "loading" });
    h.drawn.length = 0;
    h.update("confirm", prompt);
    assert.equal(layer[90], 0xffccd2dc);
    assert.equal(layer[4 * stride + 90], white);
    assert.ok(layer.includes(0xff3063ee));
    function check(label, fg, bg) {
      const index = h.centers.get(label);
      assert.equal(layer[index], fg, label);
      assert.equal(layer[index + 3], bg, label);
    }
    if (prompt.onboarding) {
      check(
        h.drawn.find(({ label }) => label.includes("计费")).label,
        warning,
        white,
      );
      check("暂不开启", dark, pale);
      check("允许并开始", white, dark);
    } else {
      check(prompt.text, dark, white);
      check("取消", white, dark);
      if (prompt.offerVisual) {
        check("仅控件", dark, pale);
        check("控件＋画面", warning, pale);
      } else
        check(
          prompt.appGrant ? "仅允许本次任务" : "仅允许这一次",
          warning,
          pale,
        );
    }
    h.panel.dispose();
  }
});

test("standby has one non-activating surface, a guarded restart area and a separate dismiss target", () => {
  for (const dpi of [96, 120, 144, 192])
    for (const action of ["close", "restart"]) {
      const h = harness({ GetDpiForWindow: () => dpi });
      const px = (n) => Math.round((n * dpi) / 96);
      h.update("open", { mode: "standby", voice: "off" });
      assert.equal(h.windows.size, 1);
      const [[hwnd, bar]] = h.windows;
      assert.ok(bar.style & 0x08000000);
      assert.equal(bar.height, px(42));
      assert.match(bar.text, /点击开始|Click to start/);
      assert.ok(h.labels.includes("×"));
      h.update("reply", { text: "旧回答" });
      assert.ok(!h.labels.includes("旧回答"));
      assert.equal(h.panel.dismiss(), false);
      const left = px(64),
        right = bar.width - px(21),
        y = px(21);
      h.message(hwnd, 0x201, 1, left, y);
      h.message(hwnd, 0x202, 0, right, y);
      h.message(hwnd, 0x201, 1, left, y);
      h.panel.reposition();
      h.message(hwnd, 0x202, 0, left, y);
      h.click(bar.width - px(41), y);
      assert.deepEqual(h.actions, []);
      h.click(action === "close" ? right : left, y);
      assert.deepEqual(h.actions, [{ type: "action", id, action }]);
      assert.equal(h.windows.size, 0);
    }
});

test("synthetic, uncertain or incomplete presses cannot start from standby", () => {
  for (const edge of [0, 1, 2]) {
    let calls = 0;
    const h = harness({
      GetCurrentInputMessageSource(src) {
        if (!edge) return 0;
        src[0] = 2;
        src[1] = ++calls === edge ? 2 : 1;
        return 1;
      },
    });
    h.update("open", { mode: "standby", voice: "off" });
    const [hwnd] = h.windows.keys();
    h.message(hwnd, 0x202, 0, 68, 21);
    calls = 0;
    h.click(68, 21);
    assert.deepEqual(h.actions, []);
    assert.equal(h.windows.size, 1);
    h.panel.dispose();
  }
});
