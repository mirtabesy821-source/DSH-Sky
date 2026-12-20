const test = require("node:test");
const assert = require("node:assert/strict");
const { converse } = require("../plugins/dsh-sky/src/live");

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
    bridge: {
      voice: async () => provider,
      transcribe: async (text) => text,
      ask: async (text, signal) => {
        assert.equal(signal, controller.signal);
        log.push("ask:" + text);
        return "收到" + text;
      },
    },
  };
  return { controller, options, log, clips };
}
test("the final visual response never starts another recording in duplex mode", async () => {
  const { options, log } = scenario();
  options.duplex = true;
  options.bridge.exhausted = () => true;
  await converse(options);
  assert.equal(log.filter((x) => x === "mic").length, 1);
  assert.ok(log.includes("speech:收到开始"));
  assert.ok(log.includes("readback"));
});
test("successive questions only reopen the microphone after local readback, stop phrases stay local", async () => {
  const { options, log } = scenario();
  await converse(options);
  assert.deepEqual(
    log.filter((x) => /^(ask|mic|speech)/.test(x)),
    [
      "mic",
      "ask:开始",
      "speech:收到开始",
      "mic",
      "ask:第二步",
      "speech:收到第二步",
      "mic",
    ],
  );
  assert.deepEqual(
    log.filter((x) => x.startsWith("reply:")),
    ["reply:收到开始", "reply:收到第二步"],
  );
  assert.equal(log.filter((x) => x === "working").length, 2);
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
    log.filter((s) => /^(ask:|playing|ready|cut)/.test(s)),
    ["ask:打开记事本", "ready", "playing", "cut", "ask:换成写字板"],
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
      log.filter((s) => s.startsWith("ask:")),
      ["ask:打开记事本"],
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
      log.filter((s) => s.startsWith("ask:")),
      ["ask:打开"],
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
  assert.ok(!log.some((x) => x.startsWith("ask:")));
});
test("failed or empty responses retain drafts without recording again", async () => {
  for (const answer of [undefined, "  ", Error("未知")]) {
    const { options, log } = scenario();
    options.bridge.ask = async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    };
    await assert.rejects(
      converse(options),
      answer instanceof Error ? /未知/ : /回复/,
    );
    assert.equal(log.filter((s) => s === "mic").length, 1);
    assert.deepEqual(
      log.filter((s) => s.startsWith("draft:")),
      ["draft:开始"],
    );
    assert.ok(!log.some((s) => s.startsWith("reply:")));
  }
});
test("the microphone stays closed until the answer settles and cancellation prevents late playback", async () => {
  for (const abort of [true, false]) {
    const { options, log, controller, clips } = scenario();
    const entered = Promise.withResolvers(),
      answer = Promise.withResolvers();
    options.bridge.ask = (text, signal) => {
      assert.equal(signal, controller.signal);
      entered.resolve();
      return answer.promise;
    };
    clips.splice(1, 1);
    const done = converse(options);
    await entered.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(log.filter((s) => s === "mic").length, 1);
    if (abort) controller.abort();
    answer.resolve("收到");
    if (abort) await assert.rejects(done, { name: "AbortError" });
    else await done;
    assert.equal(log.filter((s) => s === "mic").length, abort ? 1 : 2);
    assert.equal(log.includes("reply:收到"), !abort);
    assert.equal(log.includes("speech:收到"), !abort);
  }
});
test("recognizer changes during recording block upload, including when playing a reply", async () => {
  for (const duplex of [false, true]) {
    const { options, log } = scenario();
    options.duplex = duplex;
    let current = options.provider;
    let transcriptions = 0;
    options.bridge.voice = async () => current;
    options.bridge.transcribe = async (clip) => {
      transcriptions++;
      return clip;
    };
    options.capture = async (signal, limit, heard, channel) => {
      if (duplex && !channel) return "打开";
      channel?.onReady();
      current = { ...current, id: "replaced" };
      return "不能上传";
    };
    await assert.rejects(converse(options), /转写设置/);
    assert.equal(transcriptions, duplex ? 1 : 0);
    assert.ok(!log.includes("ask:不能上传"));
  }
});
test("spoken stops stay local even if the reply discusses stopping", async () => {
  for (const phrase of [
    "停止",
    "暂停录音！",
    "退出 连续语音对话。",
    "结束共享",
    "停止任务",
  ]) {
    const { options, log } = scenario();
    options.duplex = true;
    options.capture = async (signal, limit, heard, channel) => {
      if (!channel) return "怎么结束";
      channel.onReady();
      heard();
      return phrase;
    };
    options.bridge.ask = async (text) => {
      log.push("ask:" + text);
      return "说" + phrase;
    };
    await converse(options);
    assert.deepEqual(
      log.filter((s) => s.startsWith("ask:")),
      ["ask:怎么结束"],
    );
  }
});
test("duplex without readback stays sequential and requires no playback channel", async () => {
  const { options, log } = scenario();
  options.duplex = true;
  delete options.speak;
  delete options.stage;
  delete options.check;
  delete options.indicator;
  delete options.draft;
  const capture = options.capture;
  options.capture = (signal, limit, heard, channel) => {
    assert.equal(channel, undefined);
    return capture();
  };
  await converse(options);
  assert.deepEqual(log, [
    "mic",
    "ask:开始",
    "reply:收到开始",
    "mic",
    "ask:第二步",
    "reply:收到第二步",
    "mic",
  ]);
});
test("a missed clip reopens listening without replaying the previous answer", async () => {
  const { options, log } = scenario();
  options.bridge.transcribe = async (text) => (text === "第二步" ? null : text);
  await converse(options);
  assert.equal(log.filter((s) => s === "mic").length, 3);
  assert.deepEqual(
    log.filter((s) => /^(ask|speech):/.test(s)),
    ["ask:开始", "speech:收到开始"],
  );
});

test("empty transcriptions fail closed", async () => {
  const { options, log } = scenario();
  options.bridge.transcribe = async () => "  ";
  await assert.rejects(converse(options), /听清/);
  assert.equal(log.filter((x) => x === "mic").length, 1);
  assert.ok(!log.some((s) => s.startsWith("ask:")));
});

test("a live preference object cannot silently switch an existing capture to cloud", async () => {
  const { options } = scenario();
  let uploads = 0;
  options.capture = async () => {
    options.provider.cloud = true;
    return "停止";
  };
  options.bridge.transcribe = async (text) => {
    uploads++;
    return text;
  };
  await assert.rejects(converse(options), /转写设置/);
  assert.equal(uploads, 0);
});

test("stopping on a stage change prevents the next operation", async () => {
  for (const phase of ["listening", "working"]) {
    const { options, controller, log } = scenario();
    options.stage = (stage) => {
      if (stage === phase) controller.abort();
    };
    await assert.rejects(converse(options), { name: "AbortError" });
    assert.equal(log.includes("mic"), phase === "working");
    assert.ok(!log.some((s) => s.startsWith("ask:")));
  }
});
