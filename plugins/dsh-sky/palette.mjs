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

const night = 0x151a26;
const capsule = {
  background: 0xffffff,
  border: 0xccd2dc,
  muted: 0x566175,
  fill: 0xeef1f6,
  warning: 0x924500,
  voice: 0x3063ee,
  sharing: 0x007d68,
};
function rounder({ width: w, pixels }, scale, offset = 0) {
  const px = (n) => Math.round(n * scale);
  return function rounded(x, y, a, b, r, color) {
    const l = offset + px(x),
      t = px(y),
      right = offset + px(x + a),
      bottom = px(y + b),
      radius = r * scale;
    for (let row = t; row < bottom; row++) {
      if (radius === 0) {
        pixels.fill(0xff000000 | color, row * w + l, row * w + right);
        continue;
      }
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
  };
}
function card(win, scale, height, paint, size = width, corner = 18) {
  const px = (n) => Math.round(n * scale);
  const w = px(size),
    h = px(height);
  const pixels = new Uint32Array(w * h);
  const labels = [];
  const image = { width: w, height: h, pixels };
  const rounded = rounder(image, scale);
  function label(
    text,
    x,
    y,
    a,
    b,
    color = night,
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
  rounded(0, 0, size, height, corner, capsule.border);
  rounded(1, 1, size - 2, height - 2, corner - 1, capsule.background);
  paint(rounded, label);
  glyphs(win, image, labels, px);
  return image;
}

function wave(
  rounded,
  x,
  y,
  color = capsule.voice,
  heights = [7, 14, 21, 12, 6],
) {
  for (const [i, h] of heights.entries())
    rounded(x + 5 * i, y - h / 2, 3, h, 1.5, color);
}

// Reuse the existing label, stop icon and caption pixels. The pill is
// centered in the layer when a wider caption is present.
export function paintMeter(layer, scale, pillWidth, sharing) {
  const rounded = rounder(
    layer,
    scale,
    Math.floor((layer.width - pillWidth) / 2),
  );
  return (heights) => {
    rounded(17, 5, 23, 32, 0, capsule.background);
    wave(rounded, 17, 21, sharing ? capsule.sharing : capsule.voice, heights);
  };
}

// The entire non-activating pill is a stop target. Keep shortcuts in its
// accessible title, and reserve the pixels for the live state and stop icon.
export function statusImage(win, scale, label, zh, sharing) {
  const w = zh
    ? Math.max(164, 100 + label.length * 15)
    : Math.max(180, 106 + label.length * 9);
  return card(
    win,
    scale,
    42,
    (rounded, draw) => {
      wave(rounded, 17, 21, sharing ? capsule.sharing : capsule.voice);
      draw(label, 44, 0, w - 87, 42, night, 14, false, true);
      rounded(w - 36, 6, 30, 30, 15, night);
      rounded(w - 26, 16, 10, 10, 2.5, capsule.background);
    },
    w,
    21,
  );
}
const standbyZh = Intl.DateTimeFormat()
  .resolvedOptions()
  .locale.startsWith("zh");
const standbyWidth = standbyZh ? 164 : 187;
const startLabel = standbyZh ? "点击开始" : "Click to start";
function standbyImage(win, scale) {
  return card(
    win,
    scale,
    42,
    (rounded, label) => {
      rounded(10, 7, 28, 28, 14, 0xeaf0ff);
      label("▶", 11, 6, 28, 30, capsule.voice, 13, false, true);
      label(startLabel, 41, 0, standbyWidth - 84, 42, night, 14, false, true);
      label("×", standbyWidth - 38, 4, 34, 34, capsule.muted, 21, false, true);
    },
    standbyWidth,
    21,
  );
}
const entries = {
  mic: ["mic", "语音输入"],
  live: ["live", "连续问答"],
  view: ["chat", "边看边聊"],
  realtime: ["realtime", "实时音视频"],
};
const editable = (mode) => mode === "text" || mode === "control";
const sizeOf = (mode) =>
  editable(mode) ? width : mode === "loading" ? 170 : 346;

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
    // Single-line replies can hug their contents without a second GDI surface.
    let single = 0;
    if (lines.length === 1 && lines[0]) {
      if (!win.GetTextExtentPoint32W(dc, lines[0], lines[0].length, size))
        throw Error("Could not measure the caption.");
      single = Math.ceil(size[0] / scale);
    }
    return { lines, single };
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
  const { lines: wrapped, single } = wrap(win, scale, tail, 408);
  const lines = wrapped.slice(-3);
  if (wrapped.length > 3 || message.length > 240) lines[0] = "…" + lines[0];
  const size =
    single && message.length <= 240
      ? Math.max(Math.ceil(pill.width / scale), single + 40)
      : width;
  const below = card(
    win,
    scale,
    18 + 22 * lines.length,
    (_, label) => {
      lines.forEach((line, i) =>
        label(line, 16, 9 + 22 * i, size - 32, 22, night, 14, false, true),
      );
    },
    size,
  );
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
function paletteImage(win, scale, voice, reading, isError, mode) {
  const size = sizeOf(mode);
  const height = !reading
    ? 52
    : reading.pages > 1
      ? reading.footer + 40
      : 76 + 22 * reading.lines.length;
  return card(
    win,
    scale,
    height,
    (rounded, label) => {
      label("×", size - 44, 9, 34, 34, capsule.muted, 21, false, true);
      if (mode === "loading") {
        wave(rounded, 17, 26);
        label("准备中", 52, 9, 74, 34);
        return;
      }
      if (!editable(mode)) {
        wave(rounded, 17, 26);
        label(
          voiceLabels[voice],
          51,
          9,
          148,
          34,
          voice === "cloud" ? capsule.warning : capsule.muted,
          13,
        );
        rounded(201, 9, 99, 34, 17, voice === "off" ? capsule.fill : night);
        label(
          entries[mode][1],
          201,
          9,
          99,
          34,
          voice === "off" ? capsule.muted : capsule.background,
          14,
          true,
          true,
        );
        return;
      }
      rounded(8, 7, 329, 38, 13, capsule.border);
      rounded(9, 8, 327, 36, 12, capsule.background);
      rounded(345, 9, 67, 34, 17, night);
      label(
        mode === "control" ? "操作" : "发送",
        345,
        9,
        67,
        34,
        capsule.background,
        14,
        true,
        true,
      );
      if (!reading) return;
      const { index, pages, lines, rows, footer } = reading;
      lines.slice(index * rows, (index + 1) * rows).forEach((line, i) => {
        if (line)
          label(
            line,
            19,
            60 + i * 22,
            426,
            22,
            isError ? capsule.warning : night,
          );
      });
      if (pages > 1) {
        for (const [x, name, enabled] of [
          [19, "上一页", index > 0],
          [357, "下一页", index + 1 < pages],
        ]) {
          rounded(
            x,
            footer,
            88,
            28,
            9,
            enabled ? capsule.fill : capsule.background,
          );
          label(
            name,
            x,
            footer,
            88,
            28,
            enabled ? night : capsule.muted,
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
          capsule.muted,
          13,
          false,
          true,
        );
      }
    },
    size,
    reading ? 18 : 23,
  );
}

const onboardingTop = 153;
function onboardingImage(win, scale, cloud) {
  return card(
    win,
    scale,
    onboardingTop + 52,
    (rounded, label) => {
      wave(rounded, 21, 29);
      label("允许 DSH-Sky 持续收音？", 55, 12, 308, 34, night, 17, true);
      const rows = [
        cloud
          ? "录音上传至 DeepSeek，转写和模型可能计费。"
          : "录音在本机转写，文字交给模型，模型可能计费。",
        "跨应用收音最多 10 分钟，点语音栏停止。",
        "共享窗口和操作应用需另行授权。",
        "以后主动唤起即开麦，可在设置中撤销。",
      ];
      rows.forEach((line, i) =>
        label(
          line,
          21,
          48 + i * 23,
          340,
          23,
          i === 0 ? capsule.warning : night,
        ),
      );
      rounded(17, onboardingTop, 160, 36, 18, capsule.fill);
      label("暂不开启", 17, onboardingTop, 160, 36, night, 14, false, true);
      rounded(187, onboardingTop, 176, 36, 18, night);
      label(
        "允许并开始",
        187,
        onboardingTop,
        176,
        36,
        capsule.background,
        14,
        true,
        true,
      );
    },
    380,
    21,
  );
}

const confirmationTop = (lines) => 69 + 23 * (lines.length - 1);
function confirmationImage(
  win,
  scale,
  lines,
  offerVisual,
  voiceGrant,
  rememberApp,
) {
  const y = confirmationTop(lines);
  return card(win, scale, y + 49, (rounded, label) => {
    wave(rounded, 19, 20);
    label(
      rememberApp ? "应用授权" : "确认操作",
      52,
      6,
      247,
      27,
      night,
      14,
      true,
    );
    label("Ctrl+Alt+J 取消", 317, 6, 132, 27, capsule.muted, 13, false, true);
    lines.forEach((line, i) => label(line, 19, 34 + i * 23, 426, 25));
    if (offerVisual) {
      rounded(14, y, 104, 35, 10, night);
      label("取消", 14, y, 104, 35, capsule.background, 14, true, true);
      rounded(127, y, 148, 35, 10, capsule.fill);
      label(
        rememberApp ? "记住 · 仅控件" : "仅控件",
        127,
        y,
        148,
        35,
        night,
        14,
        true,
        true,
      );
      rounded(284, y, 166, 35, 10, capsule.fill);
      label(
        rememberApp ? "记住＋本次画面" : "控件＋画面",
        284,
        y,
        166,
        35,
        capsule.warning,
        14,
        true,
        true,
      );
      return;
    }
    rounded(14, y, 212, 35, 11, night);
    label("取消", 14, y, 212, 35, capsule.background, 14, true, true);
    rounded(236, y, 214, 35, 11, capsule.fill);
    label(
      rememberApp
        ? "允许并记住"
        : voiceGrant
          ? "仅本次会话"
          : lines[0].startsWith("授权「")
            ? "仅允许本次任务"
            : "仅允许这一次",
      236,
      y,
      214,
      35,
      capsule.warning,
      14,
      true,
      true,
    );
  });
}

export function createPalette(win, post) {
  let id, surface, field, editFont, scale;
  let mode = "text",
    onboarding = false;
  let confirm,
    approvalId,
    voiceGrant = false,
    rememberApp = false,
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
    onboarding = false;
    voiceGrant = false;
    rememberApp = false;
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
      mode === "standby" ? "DSH-Sky · " + startLabel : "DSH-Sky",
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
    const gap = confirm && !onboarding ? Math.round(58 * scale) : 0;
    const required = onboarding
      ? onboardingTop + 62
      : confirm
        ? confirmationTop(confirm) + 49
        : 136;
    scale = Math.min(scale, fitWidth(area), (h - gap - 2) / required);
    if (scale < 0.75) throw Error("Insufficient room for the palette.");
    if (!confirm) {
      if (note) {
        const rows = Math.max(
          1,
          Math.min(6, Math.floor(((h - 2) / scale - 114) / 22)),
        );
        if (
          !reading ||
          reading.text !== note ||
          reading.scale !== scale ||
          reading.rows !== rows
        ) {
          const { lines } = wrap(win, scale, note);
          reading = {
            lines,
            rows,
            scale,
            text: note,
            pages: Math.ceil(lines.length / rows),
            index: 0,
            footer: 62 + 22 * rows,
          };
        }
      } else reading = undefined;
    }
    const px = (n) => Math.round(n * scale);
    const image =
      mode === "standby"
        ? standbyImage(win, scale)
        : onboarding
          ? onboardingImage(win, scale, voice === "cloud")
          : confirm
            ? confirmationImage(
                win,
                scale,
                confirm,
                offerVisual,
                voiceGrant,
                rememberApp,
              )
            : paletteImage(win, scale, voice, reading, isError, mode);
    const left = Math.round(
      (area.readInt32LE() + area.readInt32LE(8) - image.width) / 2,
    );
    let top = area.readInt32LE(4) + (gap || px(10));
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
    if (confirm || !editable(mode)) return;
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
      mode !== "control"
        ? "输入问题，回车发送"
        : voice === "off"
          ? "输入电脑操作任务"
          : voice === "cloud"
            ? "留空开麦 · 云端转写可能计费"
            : "留空开麦 · 本机转写",
    );
    const previous = editFont;
    editFont = font(win, px(15));
    win.SendMessageW(field, 0x30, editFont, 1); // WM_SETFONT
    if (previous) win.DeleteObject(previous);
    if (
      !win.SetWindowPos(
        field,
        -1,
        left + px(19),
        top + px(15),
        px(306),
        px(23),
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
      mode = "text";
      voice = "off";
      if (message.mode === "standby") {
        mode = "standby";
        return render();
      }
    } else if (message.id !== id) return;
    if (message.value === "close") return dispose();
    if (mode === "standby") return;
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
        rememberApp = message.appGrant === true && message.rememberApp === true;
      }
      if (
        typeof text !== "string" ||
        (message.rememberApp === true && !rememberApp) ||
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
      if (message.onboarding === true) {
        if (
          !approvalId ||
          message.appGrant ||
          message.offerVisual ||
          !["cloud", "local"].includes(message.voice)
        ) {
          return post({
            type: "action",
            id,
            action: "decline",
            ...(approvalId && { approvalId }),
          });
        }
        onboarding = true;
        voice = message.voice;
      }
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
    if (message.value === "ready" && (!surface || confirm)) return;
    if (!["open", "ready", "reply", "error", "draft"].includes(message.value))
      return;
    // A failing task may end while the application permission prompt is up.
    if (confirm) hide();
    const next = message.value === "draft" ? "text" : message.mode;
    if (next && mode !== next) {
      if (field && message.value === "ready") return;
      if (
        !editable(next) &&
        !Object.hasOwn(entries, next) &&
        next !== "loading"
      )
        return;
      hide();
      mode = next;
    }
    if (
      (message.value === "reply" || message.value === "error") &&
      !editable(mode)
    ) {
      hide();
      mode = "text";
    }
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
    if (action === "close" || (mode === "standby" && action === "restart")) {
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
    if (!field) {
      if (
        !Object.hasOwn(entries, mode) ||
        entries[mode][0] !== action ||
        voice === "off"
      )
        return;
      hide();
      post({ type: "action", id, action });
      return;
    }
    if (action !== "send" && action !== "control") return;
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
    if (!text && action === "control") {
      // A failed text read also returns zero. Check WM_GETTEXTLENGTH on
      // our own edit and require an explicit, visible voice prompt.
      if (
        n ||
        voice === "off" ||
        !cueVisible ||
        Number(win.SendMessageW(field, 0xe, 0, 0)) !== 0
      ) {
        note = "请输入任务，再点「操作」。";
        isError = true;
        render();
        return;
      }
      action = "controlMic";
    }
    if (
      text.length > 2000 ||
      !text.isWellFormed() ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)
    ) {
      note = "请移除特殊控制字符后重试";
      isError = true;
      render();
      return;
    }
    hide();
    post({ type: "action", id, action, ...(text ? { text } : {}) });
  }
  function hit(x, y) {
    if (mode === "standby") {
      if (y < 4 || y >= 38) return;
      if (x >= 5 && x < standbyWidth - 43) return "restart";
      if (x >= standbyWidth - 38 && x < standbyWidth - 4) return "close";
      return;
    }
    if (onboarding) {
      if (y < onboardingTop || y >= onboardingTop + 36) return;
      if (x >= 17 && x < 177) return "decline";
      if (x >= 187 && x < 363) return "approve";
      return;
    }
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
    const size = sizeOf(mode);
    if (y >= 9 && y < 43) {
      if (x >= size - 44 && x < size - 10) return "close";
      if (editable(mode) && x >= 345 && x < 412)
        return mode === "control" ? "control" : "send";
      if (
        Object.hasOwn(entries, mode) &&
        x >= 201 &&
        x < 300 &&
        voice !== "off"
      )
        return entries[mode][0];
    }
    if (reading?.pages > 1 && y >= reading.footer && y < reading.footer + 28) {
      if (x >= 19 && x < 107) return "previous";
      if (x >= 357 && x < 445) return "next";
    }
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
      if (type === 0x102 && key === 13) {
        if (mode === "text") act("send");
      } else {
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
        action === "restart" ||
        (action && entries[mode]?.[0] === action)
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
  function dismiss(action = "close") {
    // The status layer owns pointer stops while the editor itself is hidden.
    // A standby hotkey goes back to the host as a fresh wake instead.
    if (!id || mode === "standby" || (!surface && action !== "stop"))
      return false;
    const event = { type: "action", id, action };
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
