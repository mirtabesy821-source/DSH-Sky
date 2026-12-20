const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  meterLevel,
  createLevelSender,
} = require("../plugins/dsh-sky/src/panel");

test("the level display has a quiet floor, logarithmic gain and a bounded peak", () => {
  for (const quiet of [NaN, Infinity, -1, 0, 0.004, 0.005])
    assert.equal(meterLevel(quiet), 0);
  assert.deepEqual(
    [0.01, 0.02, 0.04, 0.08, 0.25, 1].map(meterLevel),
    [5, 11, 16, 22, 31, 31],
  );
});

test("the meter coalesces peaks, refreshes sustained input and never posts silent heartbeats", async () => {
  const levels = [];
  const controller = new AbortController();
  const { signal } = controller;
  const job = { id: "desk", job: "voice" };
  let now = 0;
  const wake = {
    post(...args) {
      levels.push(args);
    },
  };
  const update = createLevelSender(wake, job, signal, () => now);
  for (const [time, rms] of [
    [0, 0.004],
    [32, 0.01],
    [64, 0.4],
    [96, 0.01],
    [128, 0.01],
    [224, 0.25],
    [288, 0.25],
    [320, 0.25],
    [416, 0],
    [640, 0],
  ]) {
    now = time;
    update(rms);
    await Promise.resolve();
  }
  controller.abort();
  now = 720;
  update(0.15);
  assert.deepEqual(
    levels,
    ["5", "31", "31", "0"].map((level) => ["level", job, { level, signal }]),
  );
});

test("backpressure and a paused input cannot replay old microphone activity", async () => {
  const request = Promise.withResolvers();
  const sent = [];
  let now = 0;
  const update = createLevelSender(
    {
      post(method, job, { level }) {
        sent.push(level);
        return request.promise;
      },
    },
    {},
    new AbortController().signal,
    () => now,
  );
  update(0.01);
  now = 160;
  update(0.25);
  request.resolve();
  await request.promise;
  now = 192;
  update(0);
  await Promise.resolve();
  now = 224;
  update(0.25);
  now = 510;
  update(0);
  assert.deepEqual(sent, ["5", "0"]);
});

test("a failed display request cannot interrupt audio capture and warns once", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  let now = 0;
  const update = createLevelSender(
    {
      post() {
        throw Error("Display is offline");
      },
    },
    {},
    new AbortController().signal,
    () => now,
  );
  update(0.25);
  now = 192;
  update(0.25);
  assert.equal(warning.mock.callCount(), 1);
});
