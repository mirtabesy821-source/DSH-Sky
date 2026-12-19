const test = require("node:test");
const assert = require("node:assert/strict");
const { runHarness } = require("../app/dsh-runtime");

// Exercise real process pipes without requiring a desktop installation.
function fixture(mode) {
  const assert = require("node:assert/strict");
  const input = require("node:readline").createInterface({
    input: process.stdin,
  });
  let sessionId;
  const send = (body) =>
    console.log(JSON.stringify({ jsonrpc: "2.0", ...body }));
  const event = (type, data) =>
    send({
      method: "session.event",
      params: { sessionId, event: { type, data } },
    });
  input.on("line", (line) => {
    const { id, method, params, result } = JSON.parse(line);
    switch (method) {
      case "initialize":
        assert.equal(params.provider, "deepseek-account");
        assert.equal(params.model, "deepseek-flash");
        assert.equal(params.capabilities.userQuestions, true);
        if (mode === "bad") return console.log("sensitive invalid data");
        if (mode === "exit") return process.exit(1);
        if (mode === "hang") return;
        return send({
          id,
          result: {
            serverInfo: {
              name: "deepseek-harness-sdk-runtime",
              version: "0.0.1",
            },
          },
        });
      case "session/prompt":
        assert.notEqual(mode, "preflight");
        sessionId = params.sessionId;
        assert.deepEqual(params.contentBlocks, [
          { type: "text", text: "合成任务" },
        ]);
        event("agent/inbox/spliced", { inserted: [{ id: "received" }] });
        return send({
          id,
          result: { messageId: mode === "mismatch" ? "wrong" : "received" },
        });
      case "session/wait":
        assert.equal(params.sessionId, sessionId);
        if (mode === "app" || mode === "unknown") {
          const q = {
            id: mode === "unknown" ? "unexpected" : "cua-app-access",
            intent: {
              kind: "approval",
              subject: { name: "Editor" },
              approve: "Allow for this session",
              reject: "Deny",
            },
            options: [
              { label: "Allow for this session" },
              { label: "Deny" },
              { label: "Always allow" },
            ],
          };
          return send({
            id: "access",
            method: "user-question/ask",
            params: { sessionId, requestId: "a", questions: [q] },
          });
        }
        if (mode === "login") {
          event("turn/end", {
            reason: {
              kind: "failed",
              error: { code: "ACCOUNT_SIGN_IN_REQUIRED" },
            },
          });
          return;
        }
        if (mode === "failed")
          event("tool/result", { message: { isError: true } });
        if (mode === "shell")
          return send({
            id: "shell",
            method: "approval/request",
            params: { sessionId },
          });
        break;
      case "shutdown":
        return send({ id, result: {} });
      case undefined:
        if (mode === "shell") assert.deepEqual(result, { outcome: "rejected" });
        else if (mode === "unknown")
          assert.deepEqual(result, { cancelled: true });
        else
          assert.deepEqual(result.answers, [
            { id: "cua-app-access", selected: ["Allow for this session"] },
          ]);
        break;
      default:
        assert.fail();
    }
    event("assistant/message", {
      message: { content: [{ type: "text", text: "Done" }] },
    });
    event("turn/end", { reason: { kind: "completed" } });
    send({ id: 3, result: {} });
  });
}

function run(mode, options = {}) {
  return runHarness({
    launch: {
      command: process.execPath,
      args: ["-e", "(" + fixture.toString() + ")(process.argv[1])", "--", mode],
      env: {},
    },
    cwd: __dirname,
    patch: "test.yml",
    text: "合成任务",
    signal: new AbortController().signal,
    confirm: assert.fail,
    timeoutMs: mode === "hang" ? 80 : 10000,
    ...options,
  });
}

test("preflight completes a handshake without sending a prompt", async () => {
  assert.equal(await run("preflight", { checkOnly: true }), undefined);
  await assert.rejects(run("bad", { checkOnly: true }), /protocol/);
});

test("DSH returns the answer after matching a receipt, turn and shutdown", async () => {
  assert.equal(await run("completed"), "Done");
  await assert.rejects(run("mismatch"), /without completing/);
});
test("only the requested app can receive a session grant", async () => {
  let count = 0;
  const confirm = async (request) => {
    count++;
    assert.deepEqual(request, { kind: "app", name: "Editor" });
    return true;
  };
  assert.equal(await run("app", { confirm }), "Done");
  assert.equal(count, 1);
  await assert.rejects(run("app", { confirm: async () => false }), /cancelled/);
  await run("unknown");
  await run("shell");
});
test("tool errors cannot be reported as success by a later model reply", async () => {
  await assert.rejects(run("failed"), /without completing/);
});
test("the account can require sign-in after a successful handshake", async () => {
  await assert.rejects(run("login"), /sign in/);
});
test("invalid frames, timeout and early exits do not expose the raw wire", async () => {
  await assert.rejects(run("bad"), /protocol did not match\.$/);
  await assert.rejects(run("hang"), /in time/);
  await assert.rejects(run("exit"), /could not start/);
});
test("cancelling a task aborts its access prompt and ignores a late yes", async () => {
  const control = new AbortController();
  let question;
  const task = run("app", {
    signal: control.signal,
    confirm: async (_, signal) => {
      question = signal;
      control.abort();
      return true;
    },
  });
  await assert.rejects(task, /cancelled/);
  assert.ok(question.aborted);
});
