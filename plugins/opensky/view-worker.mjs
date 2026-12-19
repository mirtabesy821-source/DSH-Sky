import { parentPort, workerData } from "node:worker_threads";

// Compare small tiles with the last *accepted* keyframe, so slow movement
// accumulates. Use RGB differences, not brightness alone, for coloured icons.
export function difference(a, b, width, height) {
  if (!a) return { changed: true };
  let left = width,
    top = height,
    right = 0,
    bottom = 0,
    count = 0;
  const tile = 16;
  for (let y = 0; y < height; y += tile) {
    for (let x = 0; x < width; x += tile) {
      let hits = 0;
      for (let dy = y; dy < Math.min(y + tile, height); dy += 3) {
        for (let dx = x; dx < Math.min(x + tile, width); dx += 3) {
          const i = (dy * width + dx) * 4;
          const delta =
            Math.abs(a[i] - b[i]) +
            Math.abs(a[i + 1] - b[i + 1]) +
            Math.abs(a[i + 2] - b[i + 2]);
          if (delta > 90) hits++;
        }
      }
      if (hits < 3) continue;
      count++;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + tile);
      bottom = Math.max(bottom, y + tile);
    }
  }
  if (count < 2) return { changed: false };
  const x = Math.max(0, Math.floor(((left - 6) * 1000) / width));
  const y = Math.max(0, Math.floor(((top - 6) * 1000) / height));
  const w = Math.min(1000, Math.ceil(((right + 6) * 1000) / width)) - x;
  const h = Math.min(1000, Math.ceil(((bottom + 6) * 1000) / height)) - y;
  return { changed: true, box: w * h < 300000 ? { x, y, w, h } : undefined };
}

const confirmationMs = 21000;
function samePixels(frame, last) {
  const { rgba, width, height } = frame;
  return (
    width === last.width &&
    height === last.height &&
    rgba instanceof Uint8Array &&
    Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength).equals(last.rgba)
  );
}

export function createViewer(source, overlay, confirm, pointer) {
  let target,
    last,
    highlighted,
    motion,
    readOnly,
    seq = 0,
    disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    highlighted = last = target = undefined;
    try {
      overlay.dispose();
    } finally {
      source.dispose();
    }
  }
  function click({ seq: requested, mark, cancel }) {
    // A visual highlight can be consumed only once, including a failed or
    // cancelled attempt. Ordinary narration and motion boxes never arm it.
    const candidate = highlighted;
    highlighted = undefined;
    if (!candidate) throw Error("No active confirmation mark");
    try {
      if (
        !(cancel instanceof SharedArrayBuffer) ||
        cancel.byteLength !== 4 ||
        requested !== seq ||
        candidate.seq !== seq ||
        !mark ||
        Array.isArray(mark) ||
        !["x", "y", "w", "h"].every((key) => mark[key] === candidate.mark[key])
      )
        throw Error("Invalid click request");
      const flag = new Int32Array(cancel);
      function validate() {
        if (
          !overlay.isVisible() ||
          performance.now() >= candidate.expires ||
          Atomics.load(flag, 0) !== 0
        )
          throw Error("Stale confirmation");
      }
      validate();
      // Unlike narration, even a one-pixel change invalidates a click.
      if (!samePixels(source.frame(target), last)) throw Error("Changed frame");
      validate();
      pointer.click(target, candidate.mark, validate);
      return { type: "clicked" };
    } finally {
      overlay.clear();
    }
  }
  function handle(message) {
    if (disposed) throw Error("Closed");
    if (message.type === "start" && !target) {
      const chosen = source.select();
      const mode = {
        realtime: message.realtime === true,
        voice: message.voice,
      };
      if (!confirm(chosen, message.modelLabel, mode)) {
        dispose();
        return { ok: false, reason: "declined" };
      }
      target = chosen;
      readOnly = mode.realtime;
      motion = message.motion;
      return { ok: true, app: chosen.app };
    }
    if (!target) throw Error("Window not selected");
    if (
      readOnly &&
      (message.type === "click" ||
        (message.type === "mark" && message.highlight === true))
    )
      throw Error("Realtime window sharing is read-only");
    if (message.type === "click") return click(message);
    if (message.type === "unmark") {
      highlighted = undefined;
      overlay.clear();
      return { ok: true };
    }
    if (message.type === "mark") {
      highlighted = undefined;
      const armed = message.highlight === true;
      if (
        armed &&
        (!last ||
          message.seq !== seq ||
          !Array.isArray(message.marks) ||
          message.marks.length !== 1)
      )
        throw Error("Invalid confirmation mark");
      if (message.seq === seq && last && message.marks.length) {
        const ttl = armed ? confirmationMs : 3800;
        const expires = performance.now() + ttl;
        if (!overlay.show(target, message.marks, ttl))
          throw Error("Stale target");
        if (armed)
          highlighted = {
            seq,
            expires,
            mark: Object.freeze({ ...message.marks[0] }),
          };
      }
      return { ok: true };
    }
    if (message.type !== "frame") throw Error("Unexpected operation");
    // PrintWindow reads the selected window's surface only, so a separate
    // topmost overlay cannot become part of the next frame.
    const { width, height, rgba } = source.frame(target);
    if (
      !(rgba instanceof Uint8Array) ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width > 1280 ||
      height > 1280 ||
      width * height * 4 !== rgba.length ||
      (last && (last.width !== width || last.height !== height))
    )
      throw Error("Invalid frame");
    const { changed, box } = difference(last?.rgba, rgba, width, height);
    if (highlighted && !samePixels({ width, height, rgba }, last)) {
      highlighted = undefined;
      overlay.clear();
    }
    if (changed) {
      last = { width, height, rgba };
      seq++;
      overlay.clear();
      if (motion && box && !overlay.show(target, [box], 650))
        throw Error("Stale target");
    }
    const bytes = new Uint8Array(12 + (changed ? rgba.length : 0));
    const header = new DataView(bytes.buffer);
    header.setUint32(0, seq, true);
    if (changed) {
      header.setUint32(4, width, true);
      header.setUint32(8, height, true);
      bytes.set(rgba, 12);
    }
    return { ok: true, bytes };
  }
  return { handle, dispose };
}

async function start() {
  const anchor = workerData.viewAnchor;
  const { createCapture, confirmShare } = await import("./capture.mjs");
  const { createOverlay } = await import("./overlay.mjs");
  const { createPointer } = await import("./pointer.mjs");
  const viewer = createViewer(
    createCapture(anchor),
    createOverlay(anchor),
    (target, label, mode) =>
      confirmShare(anchor, target, label, undefined, mode),
    createPointer(anchor),
  );
  function close() {
    viewer.dispose();
    parentPort.close();
  }
  parentPort.on("message", (message) => {
    if (message.type === "dispose") return close();
    try {
      const result = viewer.handle(message);
      parentPort.postMessage(result, result.bytes ? [result.bytes.buffer] : []);
    } catch {
      parentPort.postMessage({ ok: false });
      close();
    }
  });
  parentPort.once("close", () => viewer.dispose());
}
if (parentPort && workerData?.viewAnchor) void start();
