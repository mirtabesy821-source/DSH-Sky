const test = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const { readReply } = require("../plugins/dsh-sky/src/turn");

const local = { lang: "zh-CN", localService: true };
const cloud = { lang: "zh-CN", localService: false };
function audio(t, voices = [cloud, local]) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const synth = new EventTarget();
  const messages = [];
  let cancellations = 0;
  synth.getVoices = () => voices;
  synth.speak = (u) => {
    synth.speaking = true;
    messages.push(u);
  };
  synth.cancel = () => {
    synth.speaking = false;
    cancellations++;
  };
  const browser = {
    speechSynthesis: synth,
    SpeechSynthesisUtterance: class {
      constructor(text) {
        this.text = text;
      }
    },
  };
  const say = (text = "你好") => readReply(text, controller.signal, browser);
  t.after(() => {
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(getEventListeners(synth, "voiceschanged").length, 0);
  });
  return {
    synth,
    messages,
    say,
    controller,
    cancellations: () => cancellations,
  };
}

test("speech waits for local Chinese voices and waits after playback to prevent echo", async (t) => {
  const voices = [];
  const a = audio(t, voices);
  let done = false;
  const reading = a.say("中".repeat(359) + "😀" + "长".repeat(100)).then(() => {
    done = true;
  });
  voices.push(cloud, { lang: "en-US", localService: true }, local);
  a.synth.dispatchEvent(new Event("voiceschanged"));
  const [message] = a.messages;
  assert.equal(message.voice, local);
  assert.equal(message.lang, "zh-CN");
  assert.match(message.text, /😀。后续/);
  assert.equal(a.messages.length, 1);
  a.synth.speaking = false;
  message.onend();
  t.mock.timers.tick(349);
  await Promise.resolve();
  assert.equal(done, false);
  t.mock.timers.tick(1);
  await reading;
});

test("missing local speech is explicit and never routed to an online voice", async (t) => {
  const a = audio(t, [
    cloud,
    { lang: "zh-CN" },
    { lang: "en-GB", localService: true },
  ]);
  await assert.rejects(a.say(), /本机中文/);
  await assert.rejects(readReply("中文", null, {}), /本机中文/);
  a.synth.getVoices = () => [];
  const pending = a.say();
  t.mock.timers.tick(2000);
  await assert.rejects(pending, /本机中文/);
  assert.equal(a.messages.length, 0);
});

test("existing speech and post-playback cancellation never cancel someone else's voice", async (t) => {
  const a = audio(t);
  a.synth.speaking = true;
  await assert.rejects(a.say(), /已有语音/);
  a.synth.speaking = false;
  const speaking = a.say();
  a.messages[0].onend();
  a.controller.abort();
  await assert.rejects(speaking, { name: "AbortError" });
  assert.equal(a.cancellations(), 0);
});

test("cancel only stops an owned utterance, and late events cannot resume recording", async (t) => {
  const a = audio(t);
  const speaking = a.say();
  a.controller.abort();
  await assert.rejects(speaking, { name: "AbortError" });
  assert.equal(a.cancellations(), 1);
  assert.equal(a.messages[0].onend, null);
  await assert.rejects(a.say(), { name: "AbortError" });
  assert.equal(a.messages.length, 1);
});

test("playback error and stalled playback surface explicit errors", async (t) => {
  const a = audio(t);
  const first = a.say();
  a.messages[0].onerror();
  await assert.rejects(first, /朗读失败/);
  a.synth.speaking = false;
  const second = a.say();
  t.mock.timers.tick(120000);
  await assert.rejects(second, /朗读超时/);
  assert.equal(a.cancellations(), 1);
});

test("speech stops waiting without clearing a newly shared queue", async (t) => {
  const a = audio(t);
  const reading = a.say();
  a.synth.pending = true;
  a.controller.abort();
  await assert.rejects(reading, { name: "AbortError" });
  assert.equal(a.cancellations(), 0);
});

test("unavailable speech uses local diagnostics", async () => {
  await assert.rejects(
    readReply("中文", null, {
      get speechSynthesis() {
        throw Error("driver detail");
      },
    }),
    /本机朗读失败/,
  );
});
