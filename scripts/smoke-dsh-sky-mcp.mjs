// Optional Windows integration check. Uses the installed MCP interpreter but
// passes an in-memory cua object into the fixed program, never the desktop API.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createCuaMcp } from "../plugins/dsh-sky/cua-mcp.mjs";
import { createCuaWindow } from "../plugins/dsh-sky/cua-window.mjs";
import { createBackend } from "../plugins/dsh-sky/backend.mjs";
import { runControl } from "../plugins/dsh-sky/control.mjs";

const executable = process.argv[2];
assert.ok(executable, "Pass the absolute path to DeepSeek Harness.exe");
const target = {
  app: "Example.exe",
  path: "C:\\Example\\Example.exe",
  title: "Example",
  pid: 41,
  tid: 13,
  hwnd: 47n,
  started: 1n,
};
function fixture(first) {
  function discover(value) {
    if (!first) throw Error("Unexpected application rediscovery");
    return value;
  }
  const app = { id: "C:\\Example\\Example.exe", isRunning: true };
  const win = {
    windowId: "demo",
    title: "Example",
    isOnScreen: true,
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    getAccessibilityTree: async () =>
      [
        '- [1/1] Edit focused valueWritable=true "搜索" = "" patterns=["Value"] bounds=[0,0,30,20]',
        '- [1/2] Button "发送" patterns=["Invoke"] bounds=[0,30,30,20]',
        '- [1/3] Pane "列表" patterns=["Scroll"] bounds=[5,55,100,80]',
      ].join("\n"),
    listActions: async (id) => [
      {
        "1/1": "Value.SetValue",
        "1/2": "Invoke.Invoke",
        "1/3": "Scroll.ScrollVertical",
      }[id],
    ],
    performAction: async (id, name, arg) => ({
      dispatched:
        (id === "1/1" && name === "Value.SetValue" && arg === "天气") ||
        (id === "1/2" && name === "Invoke.Invoke" && arg === undefined) ||
        (id === "1/3" &&
          name === "Scroll.ScrollVertical" &&
          (arg === "SmallIncrement" || arg === "SmallDecrement")),
    }),
  };
  return {
    getCapabilities: async () => ({
      sessionLocked: false,
      permissions: { accessibility: true },
    }),
    findApps: async () => discover([app]),
    listApps: async () => discover([app]),
    getApp: async () =>
      discover({
        appHandle: "example-handle",
        getWindows: async () => [win],
        getWindow: async () => win,
      }),
  };
}
const selected = { provider: "deepseek-account", model: "fixture" };
const services = {
  agentDefaultModel: { currentSelection: () => selected },
  cuaAccess: {
    applications: async () => ({
      persistentAvailable: true,
      allowedApps: [],
      blockedApps: [],
    }),
  },
};
const steps = [
  { action: "type", node: 0, text: "天气" },
  { action: "scroll", node: 2, lines: -1 },
  { action: "click", node: 1 },
  { action: "done", status: "completed", message: "已核对" },
];
const confirmations = [];
const local = process.argv.includes("--local");
const samples = [];
const start = performance.now();
let calls = 0,
  readyMs;
const life = new AbortController();
const result = await runControl(
  { get: (name) => services[name] },
  {
    text: local
      ? "向下滚动，再向上滚动，再向下滚动"
      : "填写天气后滚动查看并发送",
    onTiming: (sample) => samples.push(sample),
    signal: life.signal,
    caption: () => {},
    confirm: async (question) => {
      confirmations.push(question);
      return true;
    },
  },
  {
    desktop: () => ({
      current: () => target,
      locate: () => ({ kind: "found", target, foreground: true }),
    }),
    delay: (ms, signal) => sleep(ms, null, { signal }),
    resolve: async () => selected,
    infer: async (_, params) => {
      assert.ok(!local, "Local steps must not call the model.");
      const state = JSON.parse(params.text);
      assert.equal(state.elements.length, 3);
      assert.equal(state.steps.length, 4 - steps.length);
      return JSON.stringify(steps.shift());
    },
    backend(options) {
      const rust = createBackend(options);
      return {
        ...rust,
        request: async (req) =>
          ["arm", "pause", "check"].includes(req.op)
            ? { kind: "guarding" }
            : rust.request(req),
      };
    },
    window: createCuaWindow,
    mcp({ signal, confirm, beforeRun }) {
      // Deny every real elicitation. Simulate the single application grant
      // independently, with no requests to native CUA, the microphone or LLM.
      const service = createCuaMcp({
        signal,
        beforeRun,
        executable,
        confirm: async () => false,
      });
      return {
        ...service,
        async ready() {
          await service.ready();
          readyMs = performance.now() - start;
        },
        async run(code, s) {
          if (!calls++) assert.ok(await confirm("Example", "Example"));
          const sandbox =
            "await (async (cua) => { " +
            code +
            " })((" +
            fixture +
            ")(" +
            (calls === 1) +
            "));";
          return service.run(sandbox, s);
        },
      };
    },
  },
);
if (local) {
  assert.match(result, /已投递 3 步/);
  assert.equal(confirmations.length, 1);
  assert.ok(samples.every((s) => s.modelMs === 0));
} else {
  // The synthetic window never changes. A model's claim is insufficient.
  assert.match(result, /尚未核实/);
  assert.equal(confirmations.length, 2);
  assert.match(confirmations[1], /发送/);
}
assert.equal(samples.length, 3);
console.log(
  JSON.stringify({
    mode: local ? "local" : "simulated planner",
    mcpReadyMs: Math.round(readyMs),
    stepsMs: samples.map((s) => Math.round(s.stepMs)),
    totalMs: Math.round(performance.now() - start),
  }),
);
assert.equal(calls, 7);
console.log(
  "Rust and Harness MCP passed 4 synthetic observations and 3 synthetic actions. Application approval and planner were simulated.",
);
