const test = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const vm = require("node:vm");
const { openStreamAudio } = require("../plugins/opensky/src/stream-audio");

// Local-only Web Audio harness. A silent output graph stands in for the
// renderer, and all samples are generated in the test.
function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const track = new EventTarget();
  const f = {
    controller,
    track,
    stream: { getAudioTracks: () => [track], getTracks: () => [track] },
    stopped: 0,
    closed: 0,
    calls: 0,
    errors: [],
    frames: [],
    settings: { echoCancellation: true, autoGainControl: false },
  };
  track.stop = () => f.stopped++;
  track.getSettings = () => f.settings;
  const node = () => ({
    connect(to) {
      this.connected = to;
    },
    disconnect() {
      this.connected = null;
    },
  });
  const browser = (f.browser = {
    navigator: {
      mediaDevices: {
        async getUserMedia(req) {
          f.calls++;
          f.request = req;
          return f.permission ?? f.stream;
        },
      },
    },
    AudioContext: class extends EventTarget {
      constructor(options) {
        super();
        f.context = this;
        this.sampleRate = options.sampleRate;
        this.currentTime = 0;
        this.destination = {};
      }
      async resume() {
        return f.resume;
      }
      createMediaStreamSource(stream) {
        assert.equal(stream, f.stream);
        return (f.source = node());
      }
      createScriptProcessor(size, inputs, outputs) {
        assert.deepEqual([size, inputs, outputs], [512, 1, 1]);
        return (f.processor = node());
      }
      async close() {
        f.closed++;
        this.state = "closed";
        this.dispatchEvent(new Event("statechange"));
      }
    },
  });
  f.open = (overrides = {}) =>
    openStreamAudio(
      {
        signal: controller.signal,
        onAudio: (bytes) => f.frames.push(bytes),
        onError: (error) => f.errors.push(error),
        ...overrides,
      },
      browser,
    );
  f.frame = (samples = new Float32Array(512)) => {
    const output = new Float32Array(512).fill(1);
    f.processor.onaudioprocess({
      inputBuffer: { getChannelData: () => samples },
      outputBuffer: { getChannelData: () => output },
    });
    assert.ok(output.every((sample) => sample === 0));
  };
  f.released = () => {
    assert.equal(f.stopped, 1);
    assert.equal(f.closed, 1);
    assert.equal(getEventListeners(track, "ended").length, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(getEventListeners(f.context, "statechange").length, 0);
    assert.ok(!f.source?.connected);
    assert.ok(!f.processor?.connected);
  };
  return f;
}

function worklet(f) {
  const browser = f.browser;
  let source, processor, name;
  f.revoked = 0;
  browser.Blob = Blob;
  browser.URL = {
    createObjectURL(blob) {
      source = blob;
      return "blob:dsh-app://app/test";
    },
    revokeObjectURL() {
      f.revoked++;
    },
  };
  browser.AudioContext = class extends browser.AudioContext {
    audioWorklet = {
      addModule: async (url) => {
        assert.equal(url, "blob:dsh-app://app/test");
        if (f.moduleFailure) throw f.moduleFailure;
        if (f.modulePause) await f.modulePause;
        vm.runInNewContext(await source.text(), {
          registerProcessor(id, ctor) {
            name = id;
            processor = ctor;
          },
          AudioWorkletProcessor: class {
            port = {
              postMessage(value) {
                const packet = structuredClone(value);
                f.processor.port.onmessage?.({ data: packet });
              },
            };
          },
          currentTime: 0,
        });
      },
    };
  };
  browser.AudioWorkletNode = class {
    constructor(context, id, options) {
      assert.equal(context, f.context);
      assert.equal(id, name);
      assert.equal(options.channelCount, 1);
      f.processor = this;
      f.worklet = new processor();
      this.port = {
        postMessage(value) {
          if (!f.stalled) f.worklet.port.onmessage?.({ data: value });
        },
        close() {
          f.portClosed = true;
        },
      };
    }
    connect(to) {
      this.connected = to;
    }
    disconnect() {
      this.connected = null;
    }
  };
  f.block = (length = 128, value = 0.5) => {
    const input = new Float32Array(length).fill(value);
    const output = new Float32Array(length).fill(1);
    f.worklet.process([[input]], [[output]]);
    assert.ok(output.every((sample) => sample === 0));
  };
}

test("the preferred worklet batches arbitrary render quanta in order without losing or doubling samples", async (t) => {
  const f = fixture(t);
  worklet(f);
  const audio = await f.open();
  assert.equal(f.revoked, 1);
  f.block(128, -1);
  f.block(256, -0.5);
  assert.equal(f.frames.length, 0);
  f.block(256, 0.5);
  f.block(384, 1);
  assert.equal(f.frames.length, 2);
  const samples = f.frames.map((bytes) => new DataView(bytes.buffer));
  assert.deepEqual(
    samples.map((view) => [
      view.getInt16(0, true),
      view.getInt16(256, true),
      view.getInt16(1022, true),
    ]),
    [
      [-32768, -16384, 16384],
      [16384, 32767, 32767],
    ],
  );
  await audio.close();
  assert.equal(f.portClosed, true);
  f.released();
});

test("streams signed PCM16LE at 16kHz in 32ms blocks during independent local speech with no sidetone", async (t) => {
  const f = fixture(t);
  f.browser.speechSynthesis = { speaking: true, cancel: assert.fail };
  const audio = await f.open();
  assert.equal(f.context.sampleRate, 16000);
  assert.deepEqual(f.request.audio.echoCancellation, { exact: true });
  assert.equal(f.request.audio.autoGainControl, false);
  assert.equal(f.request.video, false);
  assert.equal(f.source.connected, f.processor);
  assert.equal(f.processor.connected, f.context.destination);
  const samples = new Float32Array(512);
  samples.set([-1, -0.5, 0, 0.5, 1]);
  f.frame(samples);
  f.frame();
  assert.equal(f.frames.length, 2);
  assert.ok(f.frames[0] instanceof Uint8Array);
  assert.equal(f.frames[0].length, 1024);
  assert.deepEqual(
    [...f.frames[0].slice(0, 10)],
    [0, 128, 0, 192, 0, 0, 0, 64, 255, 127],
  );
  assert.ok(f.frames[1].every((value) => value === 0));
  await audio.close();
  await audio.close();
  f.released();
  assert.deepEqual(f.errors, []);
});

test("silence remains live but 5 seconds of muted microphone stops capture", async (t) => {
  const f = fixture(t);
  const audio = await f.open();
  for (let i = 0; i < 1000; i++) {
    f.frame();
    t.mock.timers.tick(32);
  }
  assert.equal(f.frames.length, 1000);
  assert.deepEqual(f.errors, []);
  f.track.muted = true;
  f.frame();
  t.mock.timers.tick(5000);
  assert.equal(f.frames.length, 1000);
  assert.match(f.errors[0].message, /中断/);
  await audio.close();
  f.released();
});

for (const cause of ["ended", "closed", "stalled", "processorerror"]) {
  test("reports capture loss only once: " + cause, async (t) => {
    const f = fixture(t);
    worklet(f);
    const audio = await f.open();
    const late = f.processor.port.onmessage;
    if (cause === "ended") f.track.dispatchEvent(new Event("ended"));
    if (cause === "closed") await f.context.close();
    if (cause === "stalled") t.mock.timers.tick(5000);
    if (cause === "processorerror") f.processor.onprocessorerror();
    assert.equal(f.errors.length, 1);
    assert.match(f.errors[0].message, /中断/);
    late({ data: { bytes: new Uint8Array(1024), at: 0 } });
    assert.equal(f.frames.length, 0);
    t.mock.timers.tick(10000);
    await audio.close();
    assert.equal(f.errors.length, 1);
    f.released();
  });
}

test("a previous abort prevents opening a microphone", async (t) => {
  const f = fixture(t);
  f.controller.abort();
  await assert.rejects(f.open(), { name: "AbortError" });
  assert.equal(f.calls, 0);
});

test("stops a late grant without constructing an audio graph", async (t) => {
  const f = fixture(t);
  const grant = Promise.withResolvers();
  f.permission = grant.promise;
  const opening = f.open();
  f.controller.abort();
  await assert.rejects(opening, { name: "AbortError" });
  grant.resolve(f.stream);
  await new Promise(setImmediate);
  assert.equal(f.stopped, 1);
  assert.equal(f.closed, 0);
  assert.deepEqual(f.errors, []);
});

test("cancelling worklet initialization revokes the URL and prevents late connections", async (t) => {
  const f = fixture(t);
  worklet(f);
  const pending = Promise.withResolvers();
  f.modulePause = pending.promise;
  const opening = f.open();
  await new Promise(setImmediate);
  f.controller.abort();
  await assert.rejects(opening, { name: "AbortError" });
  assert.equal(f.revoked, 1);
  pending.resolve();
  await new Promise(setImmediate);
  assert.equal(f.revoked, 1);
  assert.ok(!f.processor);
  assert.deepEqual(f.errors, []);
  f.released();
});

test("aborting an active graph releases the microphone immediately", async (t) => {
  const f = fixture(t);
  const audio = await f.open();
  const late = f.processor.onaudioprocess;
  f.controller.abort();
  f.released();
  late({ outputBuffer: { getChannelData: () => new Float32Array(512) } });
  t.mock.timers.tick(10000);
  await audio.close();
  assert.equal(f.frames.length, 0);
  assert.deepEqual(f.errors, []);
  f.released();
});

test("a stuck AudioContext.resume does not keep a granted microphone alive", async (t) => {
  const f = fixture(t);
  const pending = Promise.withResolvers();
  f.resume = pending.promise;
  const opening = f.open();
  await new Promise(setImmediate);
  t.mock.timers.tick(5000);
  await assert.rejects(opening, /中断/);
  pending.resolve();
  await new Promise(setImmediate);
  assert.ok(!f.source);
  f.released();
});

test("if blob modules are blocked the graph still captures locally and revokes its URL", async (t) => {
  const f = fixture(t);
  worklet(f);
  f.moduleFailure = new DOMException("private path", "SecurityError");
  const audio = await f.open();
  f.frame();
  assert.equal(f.frames.length, 1);
  assert.equal(f.revoked, 1);
  await audio.close();
  f.released();
});

test("unexpected worklet errors do not silently start a fallback recorder", async (t) => {
  const f = fixture(t);
  worklet(f);
  f.moduleFailure = new SyntaxError("private path");
  await assert.rejects(f.open(), /中断/);
  assert.equal(f.revoked, 1);
  assert.ok(!f.processor);
  f.released();
});

test("reports permission denial without device details", async (t) => {
  const f = fixture(t);
  f.permission = Promise.reject(
    new DOMException("private path", "NotAllowedError"),
  );
  await assert.rejects(f.open(), { message: "请允许 Harness 使用麦克风。" });
  assert.equal(f.stopped, 0);
  assert.equal(getEventListeners(f.controller.signal, "abort").length, 0);
});

for (const setting of [
  { echoCancellation: false },
  { echoCancellation: "remote-only" },
  {},
  { echoCancellation: true, autoGainControl: true },
]) {
  test(
    "rejects unsafe microphone processing " + JSON.stringify(setting),
    async (t) => {
      const f = fixture(t);
      f.settings = setting;
      await assert.rejects(f.open(), /回声消除|自动增益/);
      assert.equal(f.stopped, 1);
      assert.ok(!f.context);
    },
  );
}

test("the worklet limits outstanding audio to 8 packets", async (t) => {
  const f = fixture(t);
  worklet(f);
  f.stalled = true;
  await f.open();
  for (let i = 0; i < 9; i++) f.block(512);
  assert.equal(f.frames.length, 8);
  assert.match(f.errors[0].message, /及时/);
  f.released();
});

test("stale audio is never delivered to the recognizer", async (t) => {
  const f = fixture(t);
  worklet(f);
  await f.open();
  f.context.currentTime = 1;
  f.block(512);
  assert.equal(f.frames.length, 0);
  assert.match(f.errors[0].message, /及时/);
  f.released();
});

test("legacy callback also rejects delayed input", async (t) => {
  const f = fixture(t);
  await f.open();
  f.context.currentTime = 1;
  f.processor.onaudioprocess({ playbackTime: 0 });
  assert.equal(f.frames.length, 0);
  assert.match(f.errors[0].message, /及时/);
  f.released();
});

test("worklet accepts more than 8 packets with timely acknowledgements", async (t) => {
  const f = fixture(t);
  worklet(f);
  const audio = await f.open();
  for (let i = 0; i < 32; i++) f.block(512);
  assert.equal(f.frames.length, 32);
  assert.deepEqual(f.errors, []);
  await audio.close();
  f.released();
});

for (const [reason, onAudio] of [
  ["declines a frame", () => false],
  [
    "throws",
    () => {
      throw Error("private details");
    },
  ],
]) {
  test("stops if the consumer " + reason, async (t) => {
    const f = fixture(t);
    await f.open({ onAudio });
    f.frame();
    assert.equal(f.errors.length, 1);
    assert.match(f.errors[0].message, /停止实时录音/);
    assert.doesNotMatch(f.errors[0].message, /private/);
    f.released();
  });
}
