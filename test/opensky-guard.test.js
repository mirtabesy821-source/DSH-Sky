const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createEngine } = require("../plugins/opensky/engine.mjs");
const signal = new AbortController().signal;
const model = { provider: "test", model: "vision", vision: true };
const scope = {
  get(name) {
    throw Error("unexpected host service " + name);
  },
};
function fixture() {
  const log = [];
  const engine = createEngine(scope, {
    resolveModel: async () => model,
    parseLaunch: (text) =>
      text === "打开微信" ? { id: "wechat", label: "微信" } : null,
    launch: async (_, intent) => {
      log.push(intent.id);
      return "已请求打开微信";
    },
    infer: async (_, req) => {
      log.push({ text: req.text, history: [...req.history] });
      return "回答";
    },
  });
  return { engine, log };
}
test("opening a known app requires native confirmation and never calls the model", async () => {
  const { engine, log } = fixture();
  await engine.ask({ text: "打开微信", signal, confirm: async () => false });
  assert.deepEqual(log, []);
  await engine.ask({ text: "打开微信", signal, confirm: async () => true });
  assert.deepEqual(log, ["wechat"]);
});
test("follow-ups live only in the palette and never touch a session", async () => {
  const { engine, log } = fixture();
  const ask = (text) => engine.ask({ text, signal });
  await ask("第一问");
  await ask("追问");
  assert.equal(log[1].history[0].text, "第一问");
  engine.clear();
  await ask("重新打开");
  assert.deepEqual(log[2].history, []);
});
test("cancellation while a confirmation is visible cannot launch", async () => {
  const { engine, log } = fixture();
  const ctl = new AbortController();
  await assert.rejects(
    engine.ask({
      text: "打开微信",
      signal: ctl.signal,
      confirm: async () => {
        ctl.abort();
        return true;
      },
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(log, []);
});
test("model text containing an action remains inert", async () => {
  const api = createEngine(scope, {
    resolveModel: async () => model,
    infer: async () => "打开微信",
    parseLaunch: () => null,
    launch: assert.fail,
  });
  assert.equal(
    await api.ask({ text: "你好", signal, confirm: assert.fail }),
    "打开微信",
  );
});
