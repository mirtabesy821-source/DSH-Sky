const test = require("node:test");
const assert = require("node:assert/strict");
const { converse } = require("../plugins/opensky/src/live");

function scenario() {
  const controller = new AbortController();
  const log = [];
  const provider = {
    id: "local",
    cloud: false,
    language: "zh",
    maxSeconds: 30,
  };
  const clips = ["开始", "第二步", "结束对话。"];
  const options = {
    signal: controller.signal,
    provider,
    indicator: async (state) => log.push(state),
    stage: () => {},
    reply: (text) => log.push("reply:" + text),
    draft: (text) => log.push("draft:" + text),
    capture: async () => {
      log.push("mic");
      return clips.shift();
    },
    check: () => {},
    speak: async (text) => log.push("speech:" + text),
    watch: () => {},
    bridge: {
      current: () => ({ running: false }),
      voice: async () => provider,
      desktop: async () => {},
      transcribe: async (text) => text,
      send: async (text, mode) => {
        log.push(mode + ":" + text);
        return {
          done: Promise.resolve({ text: "收到" + text }),
          dispose: () => log.push("disposed"),
        };
      },
    },
  };
  return { controller, options, log, clips };
}
test("the final visual turn never starts a further microphone for steering or duplex", async () => {
  const { options, log } = scenario();
  options.duplex = true;
  options.bridge.exhausted = () => true;
  await converse(options);
  assert.equal(log.filter((x) => x === "mic").length, 1);
  assert.ok(log.includes("speech:收到开始"));
  assert.ok(log.includes("readback"));
});
test("two successive turns only reopen the microphone after local readback, stop phrases stay local", async () => {
  const { options, log } = scenario();
  await converse(options);
  assert.deepEqual(
    log.filter((x) => /^(queue|steer|mic|speech)/.test(x)),
    [
      "mic",
      "queue:开始",
      "speech:收到开始",
      "mic",
      "queue:第二步",
      "speech:收到第二步",
      "mic",
    ],
  );
  assert.equal(log.filter((x) => x === "disposed").length, 2);
  assert.ok(log.indexOf("listening") < log.indexOf("mic"));
});
test("duplex starts recording before playback and keeps the same recording when a user interrupts", async () => {
  const { options, log } = scenario();
  options.duplex = true;
  const started = Promise.withResolvers();
  let captures = 0;
  options.capture = async (signal, max, heard, duplex) => {
    if (++captures === 1) return "打开记事本";
    if (captures === 3) {
      duplex.onReady();
      return "结束对话";
    }
    assert.ok(duplex);
    log.push("ready");
    duplex.onReady();
    await started.promise;
    assert.equal(duplex.playing(), true);
    heard();
    assert.ok(log.includes("cut"));
    signal.throwIfAborted();
    return "换成写字板";
  };
  options.speak = async (text, signal) => {
    if (!text.includes("记事本")) return;
    assert.ok(log.includes("ready"));
    log.push("playing");
    started.resolve();
    await new Promise((_, reject) =>
      signal.addEventListener(
        "abort",
        () => {
          log.push("cut");
          reject(signal.reason);
        },
        { once: true },
      ),
    );
  };
  await converse(options);
  assert.equal(captures, 3);
  assert.deepEqual(
    log.filter((s) => /^(queue:|playing|ready|cut)/.test(s)),
    ["queue:打开记事本", "ready", "playing", "cut", "queue:换成写字板"],
  );
});
test("switching recognizers or losing the overlay stops before capture", async () => {
  for (const override of ["provider", "indicator", "access"]) {
    const { options, log } = scenario();
    if (override === "provider")
      options.bridge.voice = async () => ({ ...options.provider, cloud: true });
    if (override === "indicator")
      options.indicator = async () => {
        throw Error("no overlay");
      };
    if (override === "access")
      options.check = () => {
        throw Error("focus");
      };
    await assert.rejects(converse(options));
    assert.ok(!log.includes("mic"));
  }
});

test("echoes, approximate echoes and mixed readback/commands remain unsent drafts", async () => {
  for (const text of [
    "打开，记事本。",
    "收到打开记事本",
    "收到打卡记事本",
    "打开记事本换成写字板",
  ]) {
    const { options, log } = scenario();
    options.duplex = true;
    options.provider.cloud = true;
    let sent = false;
    options.capture = async (cancel, limit, heard, audio) => {
      if (!audio) return "打开记事本";
      audio.onReady();
      if (sent) return "停止";
      sent = true;
      heard();
      return text;
    };
    await assert.rejects(converse(options), /回声/);
    assert.ok(log.includes("draft:" + text));
    assert.deepEqual(
      log.filter((s) => s.startsWith("queue:")),
      ["queue:打开记事本"],
    );
  }
});

test("a failed duplex stream, failed local voice or stop closes both channels without late submissions", async () => {
  for (const reason of ["no-aec", "no-voice", "stream", "stop"]) {
    const { options, log, controller } = scenario();
    options.duplex = true;
    const started = Promise.withResolvers();
    let micClosed = false,
      voiceClosed = false;
    options.capture = async (signal, max, heard, audio) => {
      if (!audio) return "打开";
      try {
        if (reason === "no-aec") throw Error("未启用回声消除");
        audio.onReady();
        await started.promise;
        if (reason === "stream") throw Error("音轨中断");
        if (reason === "stop") controller.abort();
        signal.throwIfAborted();
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        );
      } finally {
        micClosed = true;
      }
    };
    options.speak = async (text, signal) => {
      try {
        started.resolve();
        if (reason === "no-voice") throw Error("缺少本机中文语音");
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        );
      } finally {
        voiceClosed = true;
      }
    };
    await assert.rejects(
      converse(options),
      {
        "no-aec": /回声/,
        "no-voice": /中文语音/,
        stream: /音轨/,
        stop: { name: "AbortError" },
      }[reason],
    );
    assert.equal(micClosed, true);
    assert.equal(voiceClosed, reason !== "no-aec");
    assert.equal(log.filter((s) => s === "transcribing").length, 1);
    assert.deepEqual(
      log.filter((s) => s.startsWith("queue:")),
      ["queue:打开"],
    );
  }
});
test("stopping during transcription never dispatches late text", async () => {
  const { options, controller, log } = scenario();
  options.bridge.transcribe = async () => {
    controller.abort();
    return "迟到";
  };
  await assert.rejects(converse(options), { name: "AbortError" });
  assert.ok(!log.some((x) => x.startsWith("queue:")));
});
test("uncertain acceptance retains a draft without retrying", async () => {
  const { options, log } = scenario();
  options.bridge.send = async () => {
    throw Error("未知");
  };
  await assert.rejects(converse(options), /未知/);
  assert.equal(log.filter((x) => x === "mic").length, 1);
  assert.ok(log.includes("draft:开始"));
});
test("a matched but unsuccessful turn does not rearm", async () => {
  const { options, log } = scenario();
  options.bridge.send = async () => ({
    done: Promise.reject(Error("blocked")),
    dispose: () => log.push("disposed"),
  });
  await assert.rejects(converse(options), /blocked/);
  assert.equal(log.filter((x) => x === "mic").length, 1);
  assert.ok(log.includes("disposed"));
});
test("silence while a slow task runs does not discard the reply or send another instruction", async () => {
  const { options, log } = scenario();
  const result = Promise.withResolvers();
  let running = false;
  options.interruptAfter = 0;
  options.bridge.current = () => ({ running });
  options.bridge.send = async () => {
    running = true;
    return { done: result.promise, owns: () => running, dispose() {} };
  };
  let count = 0;
  options.capture = async () => {
    count++;
    if (count === 1) return "打开";
    if (count === 2) {
      setImmediate(() => {
        running = false;
        result.resolve({ text: "完成" });
      });
      throw Object.assign(Error("quiet"), { code: "NO_SPEECH" });
    }
    return "停止";
  };
  await converse(options);
  assert.equal(count, 3);
  assert.ok(log.includes("reply:完成"));
});
test("speech overlapping completion remains an unsent draft", async () => {
  const { options, log } = scenario();
  let running = false;
  options.interruptAfter = 0;
  const result = Promise.withResolvers();
  options.bridge.current = () => ({ running });
  options.bridge.send = async () => {
    running = true;
    log.push("sent");
    return { done: result.promise, owns: () => running, dispose() {} };
  };
  options.capture = async (_signal, _limit, heard) => {
    if (!running) return "打开";
    heard();
    running = false;
    result.resolve({ text: "完成" });
    return "换一个";
  };
  await assert.rejects(converse(options), /保留/);
  assert.equal(log.filter((s) => s === "sent").length, 1);
  assert.ok(log.includes("draft:换一个"));
});
test("follow-up speech goes to the running turn, never automatically queues after a race", async () => {
  const { options, log } = scenario();
  let running = false;
  options.interruptAfter = 0;
  options.bridge.current = () => ({ running });
  options.bridge.send = async (text, mode) => {
    log.push(mode + ":" + text);
    running = mode === "queue";
    return {
      done: running
        ? new Promise(() => {})
        : Promise.resolve({ text: "已更正" }),
      owns: () => running,
      dispose: () => {},
    };
  };
  await converse(options);
  assert.deepEqual(
    log.filter((x) => /^(queue|steer)/.test(x)),
    ["queue:开始", "steer:第二步"],
  );
});
