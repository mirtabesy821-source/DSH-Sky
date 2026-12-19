const boxLine = /^\s*\[\[box:(\d{1,4}),(\d{1,4}),(\d{1,4}),(\d{1,4})\]\]\s*$/;

// The model can suggest geometry only. Never parse HTML, labels, or commands.
function cleanReply(text) {
  const marks = [],
    lines = [];
  for (const line of text.split("\n")) {
    const match = boxLine.exec(line);
    if (!match) {
      lines.push(line);
      continue;
    }
    const [x, y, w, h] = match.slice(1).map(Number);
    if (marks.length < 3 && w > 0 && h > 0 && x + w <= 1000 && y + h <= 1000)
      marks.push({ x, y, w, h });
  }
  return { marks, text: lines.join("\n").trim() };
}

function jpeg(width, height, pixels) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext("2d");
    context.putImageData(new ImageData(pixels, width, height), 0, 0);
    const url = canvas.toDataURL("image/jpeg", 0.83);
    if (!url.startsWith("data:image/jpeg;base64,"))
      throw Error("无法在本机编码画面。");
    return url.slice(23);
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function keyframes(encode = jpeg) {
  let frames = [];
  function accept(buffer, at) {
    if (buffer.byteLength < 12) throw Error("共享画面不完整。");
    const header = new DataView(buffer);
    const seq = header.getUint32(0, true),
      width = header.getUint32(4, true),
      height = header.getUint32(8, true);
    if (
      width === 0 &&
      height === 0 &&
      seq === frames.at(-1)?.seq &&
      buffer.byteLength === 12
    ) {
      frames = frames.filter(
        (frame) => frame.seq === seq || at - frame.at <= 8500,
      );
      return;
    }
    if (
      !width ||
      !height ||
      width > 1280 ||
      height > 1280 ||
      buffer.byteLength !== 12 + 4 * width * height ||
      seq !== (frames.at(-1)?.seq ?? 0) + 1
    )
      throw Error("共享画面格式异常，已停止。");
    frames.push({
      at,
      seq,
      width,
      height,
      data: encode(width, height, new Uint8ClampedArray(buffer, 12)),
    });
    frames = frames.filter((frame) => at - frame.at <= 8500).slice(-18);
  }
  function take() {
    if (!frames.length) throw Error("尚未取得共享画面。");
    if (frames.length <= 3) return [...frames];
    return [frames[0], frames[Math.floor(frames.length / 2)], frames.at(-1)];
  }
  return {
    accept,
    take,
    latest: () => frames.at(-1)?.seq,
    clear() {
      frames = [];
    },
  };
}

function wait(signal, ms) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function openView({
  sessionId,
  bridge,
  signal,
  indicator,
  motion,
  fail,
  check,
  stage,
  browser = globalThis,
  encode,
  delay = wait,
}) {
  if (
    browser.location.protocol !== "dsh-app:" ||
    browser.location.hostname !== "app"
  )
    throw Error("请在 Harness 桌面版使用窗口共享。");
  const token = crypto.randomUUID(),
    cache = keyframes(encode);
  let closed = false,
    started = false,
    pending = Promise.resolve(),
    timer,
    origin,
    batches = 0;
  async function request(action, headers = {}, timeout = 4500) {
    const stop = action === "stop";
    if (!stop) {
      signal.throwIfAborted();
      if (closed) throw Error("共享已结束。");
      check();
      bridge.current(signal);
    }
    const response = await browser.fetch("/opensky/v3/view", {
      method: "POST",
      headers: {
        "x-opensky-token": token,
        "x-opensky-action": action,
        ...headers,
      },
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: stop
        ? AbortSignal.timeout(2500)
        : AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    if (!response.ok && !stop) {
      if (response.status === 422)
        throw Error("当前会话没有可确认的视觉模型，请选择支持图片的模型。");
      if (response.status === 406) throw Error("已取消共享，没有发送画面。");
      if (response.status === 412) throw Error("模型已切换，已结束共享。");
      throw Error(
        "窗口共享已停止。请保持原窗口在前台，检查窗口保护、位置和连接。",
      );
    }
    return response;
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    cache.clear();
    signal.removeEventListener("abort", close);
    if (started)
      void request("stop").catch(() =>
        console.warn("Opensky: could not confirm window release."),
      );
  }
  signal.addEventListener("abort", close, { once: true });
  function enqueue(fn) {
    const work = pending.then(fn);
    pending = work.catch((error) => {
      if (!closed) {
        close();
        fail(error);
      }
    });
    return work;
  }
  async function sample() {
    const response = await request("frame");
    const buffer = await response.arrayBuffer();
    signal.throwIfAborted();
    if (closed) throw Error("共享已结束。");
    cache.accept(buffer, Date.now() - origin);
  }
  function pump() {
    if (closed) return;
    timer = setTimeout(() => {
      void enqueue(sample).then(pump, () => {});
    }, 400);
  }
  try {
    await bridge.desktop(signal);
    await indicator("choosing");
    for (let i = 4; i > 0; i--) {
      stage("请切到目标窗口 · " + i + " 秒后确认");
      await delay(signal, 1000);
    }
    stage("请在系统提示中核对窗口和模型");
    started = true;
    await request(
      "start",
      {
        "x-opensky-session": sessionId,
        "x-opensky-motion": motion ? "1" : "0",
      },
      49000,
    );
    signal.throwIfAborted();
    await indicator("sharing");
    origin = Date.now();
    await sample();
    pump();
  } catch (error) {
    close();
    throw error;
  }
  let sentSeq = 0;
  async function send(text, mode, cancel, watch, before, active) {
    if (batches >= 8) throw Error("本次共享已达 8 轮，请按需重新开始。");
    let seq;
    const tracker = await bridge.send(
      text,
      mode,
      cancel,
      watch,
      () => {
        if (closed) throw Error("共享已结束，未发送画面。");
        check();
        before?.();
      },
      active,
      async () => {
        await enqueue(sample);
        seq = cache.latest();
        return { frames: cache.take() };
      },
    );
    batches++;
    sentSeq = seq;
    // Keep the same tracker object: interruption ownership is identity-bound.
    tracker.done = tracker.done.then(async (result) => {
      const reply = cleanReply(result.text);
      if (!closed && seq === cache.latest() && reply.marks.length) {
        await enqueue(async () => {
          await sample();
          if (seq === cache.latest())
            await request("mark", {
              "x-opensky-mark": JSON.stringify({ seq, marks: reply.marks }),
            });
        });
      }
      if (!reply.text) throw Error("模型没有返回文字说明，请查看会话。");
      return { text: reply.text };
    });
    tracker.done.catch(() => {}); // may be disposed before watchTurn is awaited
    return tracker;
  }
  return {
    bridge: { ...bridge, send, exhausted: () => batches >= 8 },
    changed: () => sentSeq !== cache.latest(),
    close,
  };
}

// Autonomous narration is separate from voice Q&A. Never queue a second
// model turn while the previous one is active, or retry rejected requests.
async function observe({
  view,
  signal,
  watch,
  check,
  own,
  reply,
  speak,
  stage,
  topic,
  delay = wait,
}) {
  for (let n = 0; n < 8; n++) {
    signal.throwIfAborted();
    while (!view.changed()) {
      check();
      await delay(signal, 500);
    }
    check();
    stage("analyzing");
    const tracker = await view.bridge.send(
      topic || "解说窗口里正在发生的变化，指出当前最重要的位置。",
      "queue",
      signal,
      watch,
      check,
    );
    own(tracker);
    try {
      const result = await tracker.done;
      signal.throwIfAborted();
      reply(result.text);
      if (speak) {
        stage("speaking");
        await speak(result.text, signal);
      }
    } finally {
      tracker.dispose();
      own(null);
    }
    stage("observing");
    await delay(signal, 6000);
  }
}
module.exports = { cleanReply, keyframes, openView, observe };
