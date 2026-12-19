const test = require("node:test");
const assert = require("node:assert/strict");
const { createViewer } = require("../plugins/opensky/view-worker.mjs");

function harness(realtime = false) {
  const target = { hwnd: 12n, app: "notepad.exe" };
  const mark = { x: 50, y: 20, w: 120, h: 45 };
  const state = {
    visible: false,
    observations: 0,
    ttl: 0,
    clicks: [],
    pixel: 0,
  };
  const source = {
    select: () => target,
    frame(window) {
      assert.equal(window, target);
      state.observations++;
      state.onFrame?.();
      const rgba = new Uint8Array(64 * 48 * 4);
      rgba[3] = state.pixel;
      return { width: 64, height: 48, rgba };
    },
    dispose() {},
  };
  const overlay = {
    show(t, marks, ttl) {
      state.ttl = ttl;
      state.visible = true;
      return true;
    },
    clear() {
      state.visible = false;
    },
    isVisible: () => state.visible,
    dispose() {
      state.visible = false;
    },
  };
  const pointer = {
    click(t, box, validate) {
      state.beforeDispatch?.();
      validate();
      state.clicks.push([t, box]);
    },
  };
  const viewer = createViewer(source, overlay, () => true, pointer);
  const start = viewer.handle({ type: "start", realtime, voice: "local" });
  const frame = () => viewer.handle({ type: "frame" });
  frame();
  const show = (opts = {}) =>
    viewer.handle({
      type: "mark",
      seq: 1,
      marks: [mark],
      highlight: true,
      ...opts,
    });
  const cancel = new SharedArrayBuffer(4);
  const click = (opts = {}) =>
    viewer.handle({
      type: "click",
      mark: { ...mark },
      seq: 1,
      cancel,
      ...opts,
    });
  return { viewer, state, mark, target, show, click, frame, start, cancel };
}

test("a realtime viewer cannot arm a confirmation mark even if asked directly", () => {
  const h = harness(true);
  h.show({ highlight: false });
  assert.equal(h.state.ttl, 3800);
  assert.throws(() => h.show(), /read-only/);
  assert.throws(() => h.click(), /read-only/);
  assert.deepEqual(h.state.clicks, []);
  assert.equal(h.state.observations, 1);
  h.viewer.dispose();
});

test("only the shown confirmation mark can consume a fresh image for one targeted click", () => {
  const h = harness();
  assert.deepEqual(h.start, { ok: true, app: "notepad.exe" });
  h.show({ highlight: false });
  assert.equal(h.state.ttl, 3800);
  assert.throws(() => h.click());
  h.show();
  assert.equal(h.state.ttl, 21000);
  assert.deepEqual(h.click(), { type: "clicked" });
  assert.equal(h.state.observations, 2);
  assert.equal(h.state.visible, false);
  assert.throws(() => h.click());
  assert.deepEqual(h.state.clicks, [[h.target, h.mark]]);
});

test("stale or superseded highlights and even one changed sample cannot dispatch", () => {
  for (const change of [
    (h) => {
      h.state.visible = false;
    },
    (h) => {
      h.state.pixel = 1;
    },
    (h) => {
      h.state.pixel = 1;
      h.frame();
      h.state.pixel = 0;
    },
    (h) => {
      h.show({ highlight: false });
    },
    (h) => {
      h.show({ marks: [{ ...h.mark, w: 2 }] });
    },
    (h) => {
      h.viewer.dispose();
    },
  ]) {
    const h = harness();
    h.show();
    change(h);
    assert.throws(() => h.click());
    assert.deepEqual(h.state.clicks, []);
  }
});

test("multiple marks, mismatched sequence and missing shared cancellation state fail closed", () => {
  for (const options of [
    { mark: null },
    { mark: { x: 10 } },
    { seq: 2 },
    { cancel: null },
    { cancel: new ArrayBuffer(4) },
    { cancel: new SharedArrayBuffer(8) },
  ]) {
    const h = harness();
    assert.throws(() => h.show({ marks: [h.mark, h.mark] }));
    assert.throws(() => h.show({ seq: 2 }));
    h.show();
    assert.throws(() => h.click(options));
    assert.throws(() => h.click());
    assert.deepEqual(h.state.clicks, []);
  }
});

test("a cancellation before sampling, during capture or immediately before dispatch prevents the click", () => {
  for (const when of ["early", "onFrame", "beforeDispatch"]) {
    const h = harness();
    h.show();
    const abort = () => Atomics.store(new Int32Array(h.cancel), 0, 1);
    if (when === "early") abort();
    else h.state[when] = abort;
    assert.throws(() => h.click());
    assert.equal(h.state.observations, when === "early" ? 1 : 2);
    assert.deepEqual(h.state.clicks, []);
  }
});

test("expiry uses a monotonic clock even if an expensive capture delays the overlay timeout", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const h = harness();
  h.show();
  now = 20999;
  h.state.onFrame = () => {
    now = 21000;
  };
  assert.throws(() => h.click());
  assert.deepEqual(h.state.clicks, []);
});
