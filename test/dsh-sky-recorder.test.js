const test = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const { captureVoice } = require("../plugins/dsh-sky/src/recorder");

// Synthetic microphone. The final chunk is only delivered after stop().
const tone = (seconds) =>
  Float32Array.from({ length: seconds * 16000 }, (_, i) =>
    Math.sin((Math.PI * i) / 2),
  );

function microphone(t, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  const stop = Promise.withResolvers();
  const levels = [];
  const track = new EventTarget();
  track.getSettings = () => ({
    echoCancellation: options.echoCancellation ?? true,
  });
  const mic = {
    calls: 0,
    releases: 0,
    closes: 0,
    level: 0,
    stream: { getTracks: () => [track], getAudioTracks: () => [track] },
    track,
    controller,
    stop: stop.resolve,
    ready: ready.promise,
    levels,
  };
  track.stop = () => mic.releases++;
  const browser = {
    navigator: {
      mediaDevices: {
        async getUserMedia(request) {
          mic.request = request;
          mic.calls++;
          assert.ok(request.audio);
          assert.equal(request.video, false);
          return options.permission ?? mic.stream;
        },
      },
    },
    AudioContext: class {
      constructor({ sampleRate }) {
        this.sampleRate = sampleRate;
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createScriptProcessor(size) {
        const processor = {
          connect() {},
          disconnect() {
            mic.disconnected = true;
          },
        };
        mic.frame = (amplitude, count = 1) => {
          const data = Float32Array.from({ length: size }, (_, i) =>
            i % 2 ? -amplitude : amplitude,
          );
          for (let i = 0; i < count; i++) {
            const output = new Float32Array(size).fill(1);
            processor.onaudioprocess?.({
              inputBuffer: { getChannelData: () => data },
              outputBuffer: { getChannelData: () => output },
            });
            if (processor.onaudioprocess)
              assert.ok(output.every((value) => value === 0));
          }
        };
        return processor;
      }
      createAnalyser() {
        return {
          getFloatTimeDomainData: (data) => data.fill(mic.level),
          disconnect() {},
        };
      }
      async resume() {
        return options.resume;
      }
      async close() {
        mic.closes++;
      }
      async decodeAudioData(bytes) {
        assert.deepEqual([...new Uint8Array(bytes)], [10, 20]);
        const samples = options.samples ?? tone(0.3);
        return {
          sampleRate: this.sampleRate,
          length: samples.length,
          numberOfChannels: 1,
          getChannelData: () => samples,
        };
      }
    },
    MediaRecorder: class {
      state = "inactive";
      start() {
        this.state = "recording";
        this.ondataavailable({ data: new Blob([Uint8Array.of(10)]) });
      }
      stop() {
        this.state = "inactive";
        queueMicrotask(() => {
          this.ondataavailable?.({ data: new Blob([Uint8Array.of(20)]) });
          this.onstop?.();
        });
      }
    },
  };
  mic.record = (overrides = {}) =>
    captureVoice(
      {
        signal: controller.signal,
        stop: stop.promise,
        onLevel: (level) => levels.push(level),
        onReady: ready.resolve,
        ...overrides,
      },
      browser,
    );
  mic.cleanup = () => {
    assert.equal(mic.releases, 1);
    assert.equal(mic.closes, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(getEventListeners(track, "ended").length, 0);
  };
  return mic;
}

test("the recorder reports linear RMS without opening another microphone or retaining a stale meter", async (t) => {
  const mic = microphone(t);
  const result = mic.record();
  await mic.ready;
  for (const sample of [0, 0.125, -0.25, 1.25]) {
    mic.level = sample;
    t.mock.timers.tick(32);
  }
  mic.track.muted = true;
  t.mock.timers.tick(32);
  mic.stop();
  await result;
  t.mock.timers.tick(160);
  assert.deepEqual(mic.levels, [0, 0.125, 0.25, 1, 0]);
  assert.equal(mic.calls, 1);
  mic.cleanup();
});

test("manual stop waits for the last chunk and returns bare mono PCM16 WAV base64", async (t) => {
  const mic = microphone(t);
  const result = mic.record();
  await mic.ready;
  mic.level = 0.9;
  t.mock.timers.tick(200);
  mic.level = 0;
  t.mock.timers.tick(1500);
  assert.equal(mic.releases, 0);
  assert.ok(mic.levels.some((level) => level > 0));
  assert.ok(mic.levels.every((level) => level >= 0 && level <= 1));
  mic.stop();
  const wave = Buffer.from(await result, "base64");
  assert.equal(wave.length, 44 + 9600);
  assert.equal(wave.toString("ascii", 0, 4), "RIFF");
  assert.equal(wave.readUInt32LE(4), wave.length - 8);
  assert.equal(wave.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(wave.readUInt32LE(16), 16);
  assert.equal(wave.readUInt16LE(20), 1);
  assert.equal(wave.readUInt16LE(22), 1);
  assert.equal(wave.readUInt32LE(24), 16000);
  assert.equal(wave.readUInt32LE(28), 32000);
  assert.equal(wave.readUInt16LE(32), 2);
  assert.equal(wave.readUInt16LE(34), 16);
  assert.equal(wave.toString("ascii", 36, 40), "data");
  assert.equal(wave.readUInt32LE(40), 9600);
  assert.equal(wave.readInt16LE(46), 32767);
  assert.equal(wave.readInt16LE(50), -32768);
  mic.cleanup();
});

test("duplex refuses to play or capture when echo cancellation cannot be verified", async (t) => {
  const mic = microphone(t, { echoCancellation: false });
  const result = mic.record({
    handsFree: true,
    duplex: { onReady: assert.fail, playing: () => true },
  });
  await assert.rejects(result, /回声/);
  assert.deepEqual(mic.request.audio.echoCancellation, { exact: true });
  assert.equal(mic.releases, 1);
  assert.deepEqual(mic.levels, []);
});

test("duplex discards long readback and clicks but preserves the quiet first syllable and loud interruption", async (t) => {
  const mic = microphone(t);
  let playing = true;
  let ready = 0,
    heard = 0;
  const result = mic.record({
    handsFree: true,
    maxSeconds: 2,
    duplex: {
      onReady() {
        ready++;
      },
      playing: () => playing,
    },
    onVoice() {
      heard++;
      playing = false;
    },
  });
  await new Promise(setImmediate);
  assert.ok(mic.frame);
  mic.frame(0.002, 1250);
  assert.equal(ready, 1);
  mic.frame(0.75, 2);
  assert.equal(mic.levels.at(-1), 0.75);
  mic.frame(0.002, 25);
  assert.equal(heard, 0);
  mic.frame(0.015, 3);
  mic.frame(0.12, 5);
  assert.equal(heard, 1);
  mic.frame(0.08, 8);
  mic.frame(0, 23);
  assert.equal(mic.levels.at(-1), 0);
  const wave = Buffer.from(await result, "base64");
  assert.equal(wave.readUInt32LE(24), 16000);
  assert.ok(wave.length < 64044);
  assert.equal(wave.indexOf(Buffer.from([0xff, 0x5f]), 44), -1);
  assert.ok(wave.indexOf(Buffer.from([0xec, 0x01]), 44) > 0);
  assert.equal(heard, 1);
  assert.ok(mic.disconnected);
  mic.cleanup();
});

test("hands-free stops after speech and a one-second pause, not initial silence", async (t) => {
  const mic = microphone(t);
  const result = mic.record({ handsFree: true });
  await mic.ready;
  t.mock.timers.tick(1250);
  mic.level = 0.09;
  t.mock.timers.tick(300);
  mic.level = 0;
  t.mock.timers.tick(700);
  assert.equal(mic.releases, 0);
  t.mock.timers.tick(450);
  assert.ok(await result);
  mic.cleanup();
});

test("a silent recording is rejected even after a manual stop", async (t) => {
  const mic = microphone(t, { samples: new Float32Array(16000) });
  const result = mic.record();
  await mic.ready;
  mic.stop();
  await assert.rejects(result, /没.*声音/);
  mic.cleanup();
});

test("continuous silence reaches the default 30-second deadline without submitting", async (t) => {
  const mic = microphone(t);
  const result = mic.record({ handsFree: true });
  await mic.ready;
  t.mock.timers.tick(30000);
  await assert.rejects(result, { code: "NO_SPEECH", message: /没.*声音/ });
  mic.cleanup();
});

test("a deadline never submits a partial command", async (t) => {
  const mic = microphone(t);
  const result = mic.record({ maxSeconds: 2 });
  await mic.ready;
  mic.level = 0.2;
  t.mock.timers.tick(2000);
  await assert.rejects(result, /过长/);
  mic.cleanup();
});

test("long audio is rejected even if the deadline was delayed", async (t) => {
  const mic = microphone(t, { samples: tone(2) });
  const result = mic.record({ maxSeconds: 1 });
  await mic.ready;
  mic.stop();
  await assert.rejects(result, /过长/);
  mic.cleanup();
});

test("abort while awaiting permission rejects now and releases a late grant", async (t) => {
  const permission = Promise.withResolvers();
  const mic = microphone(t, { permission: permission.promise });
  const result = mic.record();
  mic.controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  permission.resolve(mic.stream);
  await new Promise(setImmediate);
  assert.equal(mic.releases, 1);
  assert.equal(mic.closes, 0);
});

test("abort while recording immediately stops the microphone", async (t) => {
  const mic = microphone(t);
  const result = mic.record();
  await mic.ready;
  mic.controller.abort();
  assert.equal(mic.releases, 1);
  await assert.rejects(result, { name: "AbortError" });
  mic.stop();
  t.mock.timers.tick(32000);
  assert.deepEqual(mic.levels, []);
  mic.cleanup();
});

test("track loss fails without transcribing audio", async (t) => {
  const mic = microphone(t);
  const result = mic.record();
  await mic.ready;
  mic.track.dispatchEvent(new Event("ended"));
  await assert.rejects(result, /中断/);
  mic.cleanup();
});

test("denied microphone access is reported in Chinese", async (t) => {
  const permission = Promise.withResolvers();
  const mic = microphone(t, { permission: permission.promise });
  const result = mic.record();
  permission.reject(new DOMException("", "NotAllowedError"));
  await assert.rejects(result, /允许访问麦克风/);
  assert.equal(mic.closes, 0);
  assert.equal(mic.releases, 0);
});

test("a stalled AudioContext cannot hold an open microphone indefinitely", async (t) => {
  const resume = Promise.withResolvers();
  const mic = microphone(t, { resume: resume.promise });
  const failure = assert.rejects(mic.record(), /中断/);
  await new Promise(setImmediate);
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(mic.releases, 1);
  await failure;
  resume.resolve();
  await new Promise(setImmediate);
  mic.cleanup();
});

test("invalid durations and an already aborted request never open a device", async (t) => {
  const mic = microphone(t);
  for (const maxSeconds of [NaN, Infinity, -1, 0, 121]) {
    await assert.rejects(mic.record({ maxSeconds }), /时限/);
  }
  mic.controller.abort();
  await assert.rejects(mic.record(), { name: "AbortError" });
  assert.equal(mic.calls, 0);
});
