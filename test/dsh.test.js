const test = require("node:test");
const assert = require("node:assert/strict");
const { Harness } = require("../app/dsh");
const { endpoint } = require("../app/local-services");

function client({ approve = true, speech = [] } = {}) {
  const events = [];
  const bot = new Harness(
    "",
    {
      language: "zh",
      arm() {},
      status() {},
      cancel() {},
      frame: assert.fail,
      error: assert.fail,
      done: (answer) => events.push(answer),
      act: async (steps, local) => {
        assert.equal(local, true);
        events.push(steps);
        return "Local";
      },
      confirm: async (request) => {
        events.push(request);
        return approve;
      },
      delegateTask: async (args) => {
        assert.equal(args.signal.aborted, false);
        assert.equal(args.text, events.at(-1).text);
        assert.equal(args.audio, undefined);
        assert.equal(args.frame, undefined);
        return "Answered";
      },
    },
    async (url, init) => {
      assert.equal(url, endpoint("whisper") + "/inference");
      assert.equal(init.body.get("language"), "zh");
      assert.equal(await init.body.get("file").text(), "audio");
      return Response.json({ text: speech.shift() });
    },
  );
  return { bot, events };
}

test("typed tasks require consent and go to Harness without an Opensky screenshot", async () => {
  const { bot, events } = client();
  const text = "解释这个错误";
  await bot.ask(text);
  assert.deepEqual(events, [{ kind: "task", text }, "Answered"]);
});

test("a rejection never starts a Harness process", async () => {
  const { bot, events } = client({ approve: false });
  bot.delegateTask = assert.fail;
  await bot.ask("Read");
  assert.deepEqual(events, [{ kind: "task", text: "Read" }, "Task cancelled."]);
});

test("local Mandarin commands stay local and only the final transcript goes to Harness", async () => {
  const text = "解释这段代码的作用";
  const { bot, events } = client({ speech: ["向下滚动", text] });
  const audio = "data:audio/wav;base64,YXVkaW8=";
  assert.equal(bot.rate, 16000);
  await bot.ask(null, audio);
  await bot.ask(null, audio);
  assert.deepEqual(events, [
    [{ action: "scroll", dy: 600 }],
    "Local",
    { kind: "task", text },
    "Answered",
  ]);
});

test("stop during task review prevents a late approval from sending text", async () => {
  const { bot, events } = client();
  const gate = Promise.withResolvers();
  bot.confirm = () => gate.promise;
  bot.delegateTask = assert.fail;
  const task = bot.ask("Read");
  bot.interrupt();
  gate.resolve(true);
  await task;
  assert.deepEqual(events, []);
});
