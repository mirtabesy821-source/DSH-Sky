// Offscreen integration check. Start in the installed Windows x64 desktop
// runtime with ELECTRON_RUN_AS_NODE=1. No live window, recording or network.
import assert from "node:assert/strict";
import path from "node:path";
import { bindWindows } from "../plugins/dsh-sky/native.mjs";
import { statusImage, withCaption } from "../plugins/dsh-sky/palette.mjs";
import { labels } from "../plugins/dsh-sky/status.mjs";
const anchor = path.join(
  path.dirname(process.execPath),
  "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js",
);
const win = bindWindows(anchor);
try {
  for (const scale of [1, 1.25, 1.5, 2]) {
    const pill = statusImage(win, scale, "正在听", true, false);
    const ys = [];
    for (let y = 1; y < pill.height - 1; y++) {
      for (
        let x = Math.ceil(44 * scale);
        x < pill.width - Math.ceil(43 * scale);
        x++
      ) {
        if ((pill.pixels[y * pill.width + x] & 255) < 180) ys.push(y);
      }
    }
    assert.ok(ys.length > 0);
    const center = (ys[0] + ys.at(-1) + 1) / 2;
    assert.ok(
      Math.abs(center - pill.height / 2) <= 2 * scale,
      "Status text is not vertically centered",
    );
    const hint = withCaption(win, scale, pill, "没有听清 · 请再说一次");
    const shades = new Set();
    for (
      let y = pill.height + Math.round(10 * scale);
      y < hint.height - Math.round(6 * scale);
      y++
    ) {
      for (
        let x = Math.round(18 * scale);
        x < hint.width - Math.round(18 * scale);
        x++
      ) {
        const color = hint.pixels[y * hint.width + x];
        assert.equal(color >>> 24, 255);
        shades.add(color & 255);
      }
    }
    console.log(scale, "caption shades:", shades.size);
    assert.ok(shades.size > 32, "Caption lost its antialiasing detail");
    const measured = (gap) =>
      win.text.measure("输入问题", 15, false, gap, scale);
    assert.ok(measured(0.6) > measured(0) + scale);
    for (const pair of Object.values(labels)) {
      for (const [i, label] of pair.entries()) {
        const image = statusImage(win, scale, label, i === 0, false);
        assert.ok(image.width <= Math.round(464 * scale));
        assert.equal(image.pixels[0], 0);
      }
    }
  }
} finally {
  win.text?.dispose();
}
