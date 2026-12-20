import { drawLayer } from "./overlay.mjs";

const layerStyle = 0x08080088; // NOACTIVATE | LAYERED | TOOLWINDOW | TOPMOST
const toolStyle = 0x88; // only the edit may take focus on a direct click
const showInactive = 0x50;
const width = 464;
export function fitWidth(area) {
  return (area.readInt32LE(8) - area.readInt32LE() - 8) / width;
}
const requestId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const voiceLabels = {
  off: "语音未就绪",
  local: "本机转写",
  cloud: "云端转写 · 可能计费",
};

function font(win, size, weight = 400) {
  const handle = win.CreateFontW(
    -size,
    0,
    0,
    0,
    weight,
    0,
    0,
    0,
    1,
    0,
    0,
    4,
    0,
    "Microsoft YaHei UI",
  );
  if (!handle) throw Error("Could not load the palette font.");
  return handle;
}

function mix(a, b, t) {
  if (t <= 0) return a;
  if (t >= 1) return b;
  const ch = (s) =>
    Math.round(((a >> s) & 255) * (1 - t) + ((b >> s) & 255) * t) << s;
  return ch(16) | ch(8) | ch(0);
}

// Rasterize text on a private, empty bitmap. Only the glyph coverage is
// composited, so none of the Windows default backgrounds leak into the layer.
function glyphs(win, image, labels, px) {
  const { width: w, height: h, pixels } = image;
  const dc = win.CreateCompatibleDC(0);
  if (!dc) throw Error("Could not create the palette surface.");
  const mask = Buffer.alloc(w * h * 4);
  const fonts = new Map();
  let bitmap, previous;
  try {
    bitmap = win.CreateBitmap(w, h, 1, 32, mask);
    if (
      !bitmap ||
      !(previous = win.SelectObject(dc, bitmap)) ||
      !win.SetBkMode(dc, 1) ||
      win.SetTextColor(dc, 0xffffff) === 0xffffffff
    )
      throw Error("Could not prepare the palette.");
    for (const { text, rect, size, bold, center } of labels) {
      const key = size * 2 + Number(bold);
      if (!fonts.has(key))
        fonts.set(key, font(win, px(size), bold ? 600 : 400));
      if (
        !win.SelectObject(dc, fonts.get(key)) ||
        !win.DrawTextW(dc, text, text.length, rect, 0x8824 | Number(center))
      )
        throw Error("Could not draw the palette text.");
    }
    if (!win.SelectObject(dc, previous))
      throw Error("Could not finish drawing the palette.");
    const info = Buffer.alloc(40);
    info.writeUInt32LE(40);
    info.writeInt32LE(w, 4);
    info.writeInt32LE(-h, 8);
    info.writeUInt16LE(1, 12);
    info.writeUInt16LE(32, 14);
    if (win.GetDIBits(dc, bitmap, 0, h, mask, info, 0) !== h)
      throw Error("Could not read the palette mask.");
    for (const {
      rect: [l, t, r, b],
      color,
    } of labels) {
      for (let y = t; y < b; y++)
        for (let x = l; x < r; x++) {
          const i = y * w + x;
          if (mask[i * 4])
            pixels[i] = 0xff000000 | mix(pixels[i], color, mask[i * 4] / 255);
        }
    }
  } finally {
    win.DeleteDC(dc);
    if (bitmap) win.DeleteObject(bitmap);
    for (const handle of fonts.values()) win.DeleteObject(handle);
  }
}

function card(win, scale, height, paint) {
  const px = (n) => Math.round(n * scale);
  const w = px(width),
    h = px(height);
  const pixels = new Uint32Array(w * h);
  const labels = [];
  const image = { width: w, height: h, pixels };
  function rounded(x, y, a, b, r, color) {
    const l = px(x),
      t = px(y),
      right = px(x + a),
      bottom = px(y + b),
      radius = r * scale;
    for (let row = t; row < bottom; row++) {
      const dy = Math.max(
        0,
        radius - Math.min(row + 0.5 - t, bottom - row - 0.5),
      );
      for (let col = l; col < right; col++) {
        const dx = Math.max(
          0,
          radius - Math.min(col + 0.5 - l, right - col - 0.5),
        );
        const alpha = Math.min(
          1,
          Math.max(0, radius + 0.5 - (dx || dy ? Math.hypot(dx, dy) : 0)),
        );
        const i = row * w + col;
        const old = pixels[i];
        pixels[i] =
          (Math.round((old >>> 24) * (1 - alpha) + 255 * alpha) << 24) |
          mix(old, color, alpha);
      }
    }
  }
  function label(
    text,
    x,
    y,
    a,
    b,
    color = 0xffffff,
    size = 14,
    bold = false,
    center = false,
  ) {
    labels.push({
      text,
      rect: new Int32Array([x, y, x + a, y + b].map(px)),
      color,
      size,
      bold,
      center,
    });
  }
  rounded(0, 0, width, height, 21, 0x536889);
  rounded(1, 1, width - 2, height - 2, 20, 0x12213d);
  paint(rounded, label);
  glyphs(win, image, labels, px);
  return image;
}

const controls = [
  ["mic", "语音输入"],
  ["live", "连续对话"],
  ["chat", "边看边聊"],
  ["control", "电脑操作"],
];
const controlGap = 8;
const controlWidth =
  (width - 28 - controlGap * (controls.length - 1)) / controls.length;
const controlLeft = (i) => 14 + (controlWidth + controlGap) * i;
const realtimeButton = [256, 8, 84, 30];
const unifiedButton = [345, 8, 72, 30];
function plainText(text) {
  if (typeof text !== "string") return "";
  return text
    .slice(0, 4000)
    .toWellFormed()
    .replace(/\r\n?|[\p{Zl}\p{Zp}]/gu, "\n")
    .replace(/(?!\n|\u200d)[\p{Cc}\p{Cf}]/gu, " ")
    .trim();
}
// Measure in the same GDI font, at the current physical DPI. Text remains
// inert and neither a wide character nor an emoji cluster is split in two.
const segments = new Intl.Segmenter("zh", { granularity: "grapheme" });
function wrap(win, scale, text, available = 422) {
  const dc = win.CreateCompatibleDC(0);
  if (!dc) throw Error("Could not prepare text measurement.");
  let face;
  const lines = [];
  try {
    face = font(win, Math.round(14 * scale));
    if (!win.SelectObject(dc, face))
      throw Error("Could not select the reply font.");
    const size = new Int32Array(2);
    const limit = Math.floor(available * scale);
    for (const paragraph of text.split("\n")) {
      if (!paragraph) {
        lines.push("");
        continue;
      }
      const chars = Array.from(segments.segment(paragraph), (s) => s.segment);
      for (let i = 0; i < chars.length;) {
        let end = i,
          high = Math.min(i + 128, chars.length);
        while (end < high) {
          const middle = Math.ceil((end + high) / 2);
          const sample = chars.slice(i, middle).join("");
          if (!win.GetTextExtentPoint32W(dc, sample, sample.length, size))
            throw Error("Could not measure the reply.");
          if (size[0] <= limit) end = middle;
          else high = middle - 1;
        }
        if (end === i) end++;
        if (end < chars.length && /[a-z0-9]/i.test(chars[end])) {
          for (let j = end - 1; j > i + (end - i) * 0.65; j--) {
            if (chars[j] === " ") {
              end = j + 1;
              break;
            }
          }
        }
        lines.push(chars.slice(i, end).join(""));
        i = end;
      }
    }
    return lines;
  } finally {
    win.DeleteDC(dc);
    if (face) win.DeleteObject(face);
  }
}
// Keep the hotkey/stop hit target and the answer together on one bitmap.
// Model output is inert plain text, never a window title or a new command.
export function withCaption(win, scale, pill, text) {
  const message = plainText(text);
  if (!message) return pill;
  const tail = message.slice(-240).toWellFormed().replace(/\s+/gu, " ");
  const wrapped = wrap(win, scale, tail, 408);
  const lines = wrapped.slice(-3);
  if (wrapped.length > 3 || message.length > 240) lines[0] = "…" + lines[0];
  const below = card(win, scale, 18 + 22 * lines.length, (_, label) => {
    lines.forEach((line, i) =>
      label(line, 16, 9 + 22 * i, 432, 22, 0xe5f2ff, 14, false, true),
    );
  });
  const offset = pill.height + Math.round(5 * scale);
  const height = offset + below.height;
  const pixels = new Uint32Array(below.width * height);
  for (let i = 0; i < pill.height; i++) {
    pixels.set(
      pill.pixels.subarray(i * pill.width, (i + 1) * pill.width),
      i * below.width + Math.floor((below.width - pill.width) / 2),
    );
  }
  pixels.set(below.pixels, offset * below.width);
  return { width: below.width, height, pixels };
}
function paletteImage(win, scale, voice, reading, isError) {
  const height = !reading
    ? 146
    : reading.pages > 1
      ? reading.footer + 40
      : 158 + 22 * reading.lines.length;
  return card(win, scale, height, (rounded, label) => {
    [8, 16, 22, 14, 7].forEach((h, i) =>
      rounded(20 + 4 * i, 23 - h / 2, 2.8, h, 1.4, 0x66d7ff),
    );
    label("DSH-Sky", 48, 8, 78, 30, 0xffffff, 16, true);
    label(
      voiceLabels[voice],
      130,
      8,
      124,
      30,
      voice === "cloud" ? 0xffca88 : 0xbfd3f4,
      13,
    );
    const ready = voice !== "off";
    const background = ready ? 0x253c61 : 0x1b2d4c;
    rounded(...realtimeButton, 10, background);
    label(
      "实时音视频",
      ...realtimeButton,
      ready ? 0x98e5d7 : 0x8399b9,
      13,
      true,
      true,
    );
    rounded(...unifiedButton, 10, ready ? 0x225adc : background);
    label(
      "语音操控",
      ...unifiedButton,
      ready ? 0xffffff : 0x8399b9,
      13,
      true,
      true,
    );
    label("×", 420, 6, 34, 34, 0xddeaff, 22, false, true);
    rounded(14, 45, 436, 45, 13, 0xffffff);
    rounded(372, 50, 73, 35, 10, 0x225adc);
    label("执行", 372, 50, 73, 35, 0xffffff, 14, true, true);
    controls.forEach(([action, name], i) => {
      const left = controlLeft(i);
      const x = left + (controlWidth - 118) / 2;
      const enabled = ready || action === "control";
      rounded(left, 100, controlWidth, 32, 10, enabled ? 0x253c61 : 0x1b2d4c);
      const ink = enabled ? 0xe2efff : 0x8399b9;
      const highlight = enabled
        ? action === "chat"
          ? 0x98e5d7
          : 0x76dcff
        : ink;
      if (action === "mic") {
        rounded(x + 18, 108, 8, 11, 4, highlight);
        rounded(x + 15, 113, 14, 9, 4, highlight);
        rounded(x + 16.5, 111, 11, 9.5, 3, background);
        rounded(x + 18, 108, 8, 11, 4, highlight);
        rounded(x + 21, 121, 2, 4, 1, highlight);
      } else if (action === "live") {
        [6, 12, 17, 8].forEach((n, j) =>
          rounded(x + 14 + j * 4, 116 - n / 2, 2.6, n, 1.3, highlight),
        );
      } else if (action === "chat") {
        rounded(x + 13, 109, 18, 13, 3, highlight);
        rounded(x + 15, 111, 14, 9, 1, background);
        for (let j = 0; j < 3; j++)
          rounded(x + 17 + 4 * j, 114, 2, 3, 1, highlight);
      } else {
        rounded(x + 13, 108, 18, 13, 3, highlight);
        rounded(x + 15, 110, 14, 9, 1, 0x253c61);
        rounded(x + 21, 120, 2, 4, 1, highlight);
        rounded(x + 16, 123, 12, 2, 1, highlight);
      }
      label(name, x + 37, 100, 66, 32, ink, 14);
    });
    if (!reading) return;
    const { index, pages, lines, rows, footer } = reading;
    lines.slice(index * rows, (index + 1) * rows).forEach((line, i) => {
      if (line)
        label(line, 19, 144 + i * 22, 426, 22, isError ? 0xffca88 : 0xdce8ff);
    });
    if (pages > 1) {
      for (const [x, name, enabled] of [
        [19, "上一页", index > 0],
        [357, "下一页", index + 1 < pages],
      ]) {
        rounded(x, footer, 88, 28, 9, enabled ? 0x253c61 : 0x1b2d4c);
        label(
          name,
          x,
          footer,
          88,
          28,
          enabled ? 0xdce8ff : 0x8399b9,
          13,
          false,
          true,
        );
      }
      label(
        index + 1 + " / " + pages,
        112,
        footer,
        240,
        28,
        0xa1b8d8,
        13,
        false,
        true,
      );
    }
  });
}

const confirmationTop = (lines) => 69 + 23 * (lines.length - 1);
function confirmationImage(win, scale, lines, offerVisual, voiceGrant) {
  const y = confirmationTop(lines);
  return card(win, scale, y + 49, (rounded, label) => {
    label("DSH-Sky   /   本机操作确认", 19, 6, 280, 27, 0xffce91, 14, true);
    label("Ctrl+Alt+J 取消", 317, 6, 132, 27, 0xa9c4e9, 13, false, true);
    lines.forEach((line, i) => label(line, 19, 34 + i * 23, 426, 25));
    if (offerVisual) {
      rounded(14, y, 104, 35, 10, 0xe1edff);
      label("取消", 14, y, 104, 35, 0x12213d, 14, true, true);
      rounded(127, y, 148, 35, 10, 0x304867);
      label("仅控件", 127, y, 148, 35, 0xffffff, 14, true, true);
      rounded(284, y, 166, 35, 10, 0x304867);
      label("控件＋画面", 284, y, 166, 35, 0xffd5a0, 14, true, true);
      return;
    }
    rounded(14, y, 212, 35, 11, 0xe1edff);
    label("取消", 14, y, 212, 35, 0x12213d, 14, true, true);
    rounded(236, y, 214, 35, 11, 0x304867);
    label(
      voiceGrant
        ? "仅本次会话"
        : lines[0].startsWith("授权「")
          ? "仅允许本次任务"
          : "仅允许这一次",
      236,
      y,
      214,
      35,
      0xffd5a0,
      14,
      true,
      true,
    );
  });
}

export function createPalette(win, post) {
  let id, surface, field, editFont, scale;
  let confirm,
    approvalId,
    voiceGrant = false,
    reading,
    offerVisual = false,
    avoidY;
  let voice = "off",
    cueVisible = false,
    pressed,
    note = "",
    isError = false;
  function hide() {
    let failed = false;
    if (field && !win.DestroyWindow(field)) failed = true;
    if (surface && !win.DestroyWindow(surface)) failed = true;
    if (editFont && !win.DeleteObject(editFont)) failed = true;
    surface = field = editFont = pressed = confirm = avoidY = undefined;
    approvalId = undefined;
    voiceGrant = false;
    offerVisual = false;
    note = "";
    reading = undefined;
    isError = false;
    if (failed) throw Error("Could not release the desktop palette.");
  }
  function render() {
    surface ||= win.CreateWindowExW(
      layerStyle,
      "STATIC",
      "DSH-Sky",
      0x80000100,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    );
    if (!surface) throw Error("Could not create the desktop palette.");
    const area = Buffer.alloc(16);
    scale = win.GetDpiForWindow(surface) / 96;
    if (
      !(scale >= 0.75 && scale <= 6) ||
      !win.SystemParametersInfoW(0x30, 0, area, 0)
    )
      throw Error("Desktop work area unavailable.");
    const h = area.readInt32LE(12) - area.readInt32LE(4);
    // Keep the stop indicator at its native size above any scaled prompt.
    const gap = confirm ? Math.round(58 * scale) : 0;
    const required = confirm ? confirmationTop(confirm) + 49 : 218;
    scale = Math.min(scale, fitWidth(area), (h - gap - 2) / required);
    if (scale < 0.75) throw Error("Insufficient room for the palette.");
    if (!confirm) {
      if (note) {
        const rows = Math.max(
          1,
          Math.min(6, Math.floor(((h - 2) / scale - 196) / 22)),
        );
        if (
          !reading ||
          reading.text !== note ||
          reading.scale !== scale ||
          reading.rows !== rows
        ) {
          const lines = wrap(win, scale, note);
          reading = {
            lines,
            rows,
            scale,
            text: note,
            pages: Math.ceil(lines.length / rows),
            index: 0,
            footer: 146 + 22 * rows,
          };
        }
      } else reading = undefined;
    }
    const px = (n) => Math.round(n * scale);
    const image = confirm
      ? confirmationImage(win, scale, confirm, offerVisual, voiceGrant)
      : paletteImage(win, scale, voice, reading, isError);
    const left = Math.round(
      (area.readInt32LE() + area.readInt32LE(8) - image.width) / 2,
    );
    let top = area.readInt32LE(4) + (confirm ? gap : px(10));
    if (
      confirm &&
      Number.isSafeInteger(avoidY) &&
      avoidY >= top - px(32) &&
      avoidY <= top + image.height + px(32)
    ) {
      top = area.readInt32LE(12) - image.height - 2;
      if (avoidY >= top - px(32))
        throw Error("Insufficient room to review this point.");
    }
    if (left < area.readInt32LE() || top + image.height > area.readInt32LE(12))
      throw Error("Insufficient room for the palette.");
    drawLayer(win, surface, { ...image, left, top });
    if (
      !win.SetWindowPos(
        surface,
        -1,
        left,
        top,
        image.width,
        image.height,
        showInactive,
      ) ||
      !win.IsWindowVisible(surface)
    )
      throw Error("Could not display the desktop palette.");
    if (confirm) return;
    if (!field) {
      field = win.CreateWindowExW(
        toolStyle,
        "EDIT",
        "",
        0x80000080,
        0,
        0,
        0,
        0,
        surface,
        0,
        0,
        0,
      );
      if (!field) throw Error("Could not create a text input.");
      win.SendMessageW(field, 0xc5, 2000, 0); // EM_SETLIMITTEXT
    }
    cueVisible = !!win.SetCue(
      field,
      0x1501,
      1,
      voice === "off"
        ? "输入任务点电脑操作 · Ctrl+Alt+J"
        : "电脑操作留空开麦 · Ctrl+Alt+J 停止",
    );
    const previous = editFont;
    editFont = font(win, px(16));
    win.SendMessageW(field, 0x30, editFont, 1); // WM_SETFONT
    if (previous) win.DeleteObject(previous);
    if (
      !win.SetWindowPos(
        field,
        -1,
        left + px(24),
        top + px(56),
        px(340),
        px(25),
        showInactive,
      ) ||
      !win.IsWindowVisible(field)
    )
      throw Error("Could not display the text input.");
  }
  function update(message) {
    if (typeof message?.id !== "string" || !requestId.test(message.id)) return;
    if (message.value === "open") {
      hide();
      id = message.id;
      voice = "off";
    } else if (message.id !== id) return;
    if (message.value === "close") return dispose();
    if (message.value === "cancelConfirm") {
      // Barge-in retires this prompt, not the palette or the live stop bar.
      if (confirm) hide();
      return;
    }
    if (message.value === "confirm") {
      hide();
      const { text } = message;
      if (message.approvalId !== undefined) {
        if (
          typeof message.approvalId !== "string" ||
          !requestId.test(message.approvalId)
        )
          return post({ type: "action", id, action: "decline" });
        approvalId = message.approvalId;
        voiceGrant = message.appGrant === true && message.voiceGrant === true;
      }
      if (
        typeof text !== "string" ||
        text.length > (message.appGrant === true ? 165 : 90) ||
        !text.trim() ||
        !text.isWellFormed() ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)
      )
        return post({
          type: "action",
          id,
          action: "decline",
          ...(approvalId && { approvalId }),
        });
      offerVisual = message.offerVisual === true;
      avoidY = message.avoidY;
      confirm = text.match(/.{1,23}/gu);
      return render();
    }
    if (
      typeof message.voice === "string" &&
      Object.hasOwn(voiceLabels, message.voice) &&
      voice !== message.voice
    ) {
      // A pending click must not gain voice capability half-way through.
      pressed = undefined;
      voice = message.voice;
    }
    if (message.value === "ready" && !field) return;
    if (!["open", "ready", "reply", "error", "draft"].includes(message.value))
      return;
    // A failing task may end while the application permission prompt is up.
    if (confirm) hide();
    if (message.value === "reply" || message.value === "error") {
      note = plainText(message.text);
      reading = pressed = undefined;
      isError = message.value === "error";
    }
    render();
    if (message.value === "draft") {
      const draft = message.text;
      if (
        typeof draft !== "string" ||
        draft.length > 2000 ||
        !draft.isWellFormed() ||
        draft.includes("\0") ||
        !win.SetWindowTextW(field, draft.replace(/[\r\n]+/g, " "))
      )
        throw Error("Invalid voice draft.");
    }
  }
  function dispose() {
    hide();
    id = undefined;
    voice = "off";
  }
  function act(action) {
    if (!surface || !id) return;
    if (confirm) {
      const prompt = approvalId;
      hide();
      post({
        type: "action",
        id,
        ...(prompt && { approvalId: prompt }),
        action: ["approve", "approveVisual"].includes(action)
          ? action
          : "decline",
      });
      return;
    }
    if (action === "close") {
      const event = { type: "action", id, action };
      dispose();
      post(event);
      return;
    }
    if (action === "previous" || action === "next") {
      if (!reading) return;
      const index = reading.index + (action === "next" ? 1 : -1);
      if (index < 0 || index >= reading.pages) return;
      reading.index = index;
      render();
      return;
    }
    const acceptsText = action === "send" || action === "control";
    if (!field || (voice === "off" && !acceptsText)) return;
    const buffer = Buffer.alloc(4004);
    const n = win.GetWindowTextW(field, buffer, 2002);
    const text = buffer.toString("utf16le", 0, n * 2).trim();
    if (!text && action === "send") return;
    if (action === "control" && text.length > 500) {
      note = "电脑操作任务请缩短到 500 个字符以内。";
      isError = true;
      render();
      return;
    }
    if (!text && (action === "control" || action === "unified")) {
      // A failed text read also returns zero. Check WM_GETTEXTLENGTH on
      // our own edit and require an explicit, visible voice prompt.
      if (
        n ||
        voice === "off" ||
        !cueVisible ||
        Number(win.SendMessageW(field, 0xe, 0, 0)) !== 0
      ) {
        note =
          action === "unified"
            ? "请清空输入框并确认转写方式后再试。"
            : "请输入任务，再点电脑操作。";
        isError = true;
        render();
        return;
      }
      if (action === "control") action = "controlMic";
    }
    if (
      (text && !acceptsText) ||
      text.length > 2000 ||
      !text.isWellFormed() ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)
    ) {
      note = acceptsText
        ? "请移除特殊控制字符后重试"
        : "请先执行或清空输入框中的草稿";
      isError = true;
      render();
      return;
    }
    hide();
    post({ type: "action", id, action, ...(text ? { text } : {}) });
  }
  function hit(x, y) {
    if (confirm) {
      const top = confirmationTop(confirm);
      if (y < top || y >= top + 35) return;
      if (offerVisual) {
        if (x >= 14 && x < 118) return "decline";
        if (x >= 127 && x < 275) return "approve";
        if (x >= 284 && x < 450) return "approveVisual";
        return;
      }
      if (x >= 14 && x < 226) return "decline";
      if (x >= 236 && x < 450) return "approve";
      return;
    }
    if (x >= 420 && x < 454 && y >= 6 && y < 40) return "close";
    const inside = ([left, top, w, h]) =>
      x >= left && x < left + w && y >= top && y < top + h;
    if (inside(realtimeButton)) return "realtime";
    if (inside(unifiedButton)) return "unified";
    if (x >= 372 && x < 445 && y >= 50 && y < 85) return "send";
    if (reading?.pages > 1 && y >= reading.footer && y < reading.footer + 28) {
      if (x >= 19 && x < 107) return "previous";
      if (x >= 357 && x < 445) return "next";
    }
    if (y >= 100 && y < 132)
      return controls.find(
        (_, i) => x >= controlLeft(i) && x < controlLeft(i) + controlWidth,
      )?.[0];
  }
  function message(msg) {
    if (!surface) return false;
    const target = msg.readBigUInt64LE(),
      type = msg.readUInt32LE(8),
      key = msg.readUInt32LE(16);
    const edit = field && target === BigInt(field);
    if (target !== BigInt(surface) && !edit) return false;
    if (
      type === 0x10 ||
      (type === 0x100 && (key === 27 || (confirm && key === 13)))
    ) {
      act("close");
      return true;
    }
    if (edit) {
      if (type === 0x102 && key === 13) act("send");
      else {
        win.TranslateMessage(msg);
        win.DispatchMessageW(msg);
      }
      return true;
    }
    if (type === 0x201 || type === 0x202) {
      const action = hit(
        msg.readInt16LE(24) / scale,
        msg.readInt16LE(26) / scale,
      );
      if (
        action === "approve" ||
        action === "approveVisual" ||
        action === "control" ||
        action === "unified"
      ) {
        // Query the origin of this particular queued pointer event. Reject
        // posted or injected input and unknown sources on either edge.
        const source = new Uint32Array(2);
        if (
          !win.GetCurrentInputMessageSource(source) ||
          source[1] !== 1 ||
          ![2, 4, 8, 16].includes(source[0])
        ) {
          pressed = undefined;
          if (action === "approve" || action === "approveVisual")
            act("decline");
          return true;
        }
      }
      if (type === 0x201) pressed = action;
      else {
        const selected = pressed;
        pressed = undefined;
        if (action && action === selected) act(action);
      }
      return true;
    }
    if (type === 0x102) return false;
    win.DispatchMessageW(msg);
    return true;
  }
  function dismiss() {
    if (!surface) return false;
    // The global stop also ends a live microphone loop during confirmation.
    const event = { type: "action", id, action: "close" };
    dispose();
    post(event);
    return true;
  }
  return {
    update,
    message,
    hide,
    dispose,
    dismiss,
    matches: (next) => !!id && next === id,
    confirming: () => !!confirm,
    reposition() {
      pressed = undefined;
      if (surface) render();
    },
  };
}
