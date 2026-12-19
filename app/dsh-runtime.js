const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { createInterface } = require("node:readline");

const startup =
  "DeepSeek Harness could not start. Check the desktop version and sign-in.";
const failed =
  "DeepSeek Harness stopped without completing the task. Check the app before trying again.";
const incompatible =
  "DeepSeek Harness needs an update. The desktop protocol did not match.";

// One child and one new session per task. No shell, command-line prompt,
// inherited API keys, resumed grants, or replay on a broken connection.
function runHarness({
  launch,
  cwd,
  patch,
  text,
  signal,
  confirm,
  timeoutMs = 180000,
}) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const sessionId = "session-" + randomUUID().replaceAll("-", "");
    const child = spawn(
      launch.command,
      [...launch.args, "--profile", "sdk", "--patch", patch],
      {
        cwd,
        env: launch.env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    let stage = 0,
      finished = false,
      receipt,
      inserted,
      reason,
      answer,
      question;
    const input = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const timeout = setTimeout(
      () =>
        fail(
          "DeepSeek Harness did not respond in time. Check the app before trying again.",
        ),
      timeoutMs,
    );
    const abort = () => fail("Task cancelled.");
    signal.addEventListener("abort", abort, { once: true });

    function clean() {
      finished = true;
      question?.controller.abort();
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      input.close();
    }
    function fail(message) {
      if (finished) return;
      clean();
      child.kill();
      reject(Error(message));
    }
    function send(message) {
      if (!finished)
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n",
        );
    }
    const request = (method, params) => send({ id: ++stage, method, params });

    function hostRequest({ method, id, params }) {
      if (method === "approval/request")
        return send({ id, result: { outcome: "rejected" } });
      if (method !== "user-question/ask") return fail(incompatible);
      const { sessionId: owner, requestId, questions } = params;
      const q =
        Array.isArray(questions) && questions.length === 1 && questions[0];
      const name = q?.intent?.subject?.name;
      const allow = "Allow for this session";
      if (
        (stage !== 2 && stage !== 3) ||
        owner !== sessionId ||
        question ||
        typeof requestId !== "string" ||
        !requestId ||
        typeof name !== "string" ||
        q.id !== "cua-app-access" ||
        q.intent.kind !== "approval" ||
        q.intent.approve !== allow ||
        q.intent.reject !== "Deny" ||
        !Array.isArray(q.options) ||
        !q.options.some((o) => o.label === allow) ||
        !q.options.some((o) => o.label === "Deny")
      ) {
        return send({ id, result: { cancelled: true } });
      }
      const controller = new AbortController();
      question = { controller, requestId };
      confirm({ kind: "app", name }, controller.signal)
        .then((approved) => {
          if (controller.signal.aborted) return;
          question = undefined;
          if (approved !== true) return abort();
          send({ id, result: { answers: [{ id: q.id, selected: [allow] }] } });
        })
        .catch(() => fail(failed));
    }

    // Events for a prompt can arrive before its messageId is returned.
    function notification({ method, params }) {
      if (params?.sessionId !== sessionId) return;
      if (
        method === "user-question.cancelled" &&
        question &&
        question.requestId === params.requestId
      ) {
        question.controller.abort();
        question = undefined;
      }
      if (method !== "session.event") return;
      const { type, data } = params.event;
      if (type === "agent/inbox/spliced" && !inserted)
        inserted = data.inserted.map((item) => item.id);
      if (!inserted) return;
      // A failed CUA tool can still be followed by a normal model turn-end.
      // Stop here rather than letting the model retry a partially applied input.
      if (type === "tool/result" && (data.error || data.message?.isError))
        return fail(failed);
      if (type === "assistant/message") {
        answer = data.message.content
          .filter(
            (block) => block.type === "text" && typeof block.text === "string",
          )
          .map((block) => block.text)
          .join("")
          .trim();
      }
      if (type === "turn/end") {
        if (data.reason.error?.code === "ACCOUNT_SIGN_IN_REQUIRED")
          return fail("Open DeepSeek Harness and sign in, then try again.");
        reason = data.reason.kind;
      }
    }
    function receive(message) {
      if (finished) return;
      if (message?.jsonrpc !== "2.0") return fail(incompatible);
      const { method, id, result, error } = message;
      if (method && id === undefined) return notification(message);
      if (method) return hostRequest(message);
      if (id !== stage) return fail(incompatible);
      if (error) return fail(stage === 1 ? startup : failed);
      if (stage === 1) {
        if (result?.serverInfo?.name !== "deepseek-harness-sdk-runtime")
          return fail(incompatible);
        request("session/prompt", {
          sessionId,
          contentBlocks: [{ type: "text", text }],
        });
      } else if (stage === 2) {
        receipt = result?.messageId;
        if (typeof receipt !== "string" || !receipt) return fail(incompatible);
        request("session/wait", { sessionId });
      } else if (stage === 3) {
        if (!inserted?.includes(receipt) || reason !== "completed" || !answer)
          return fail(failed);
        request("shutdown");
      } else if (stage === 4) {
        stage++;
        child.stdin.end();
      } else fail(incompatible);
    }
    child.once("error", () => fail(startup));
    child.stdin.on("error", () => fail(failed));
    input.on("error", () => fail(failed));
    input.on("line", (line) => {
      try {
        receive(JSON.parse(line));
      } catch {
        fail(incompatible);
      }
    });
    child.once("close", (code) => {
      if (finished) return;
      if (stage !== 5 || code !== 0)
        return fail(stage === 1 ? startup : failed);
      clean();
      resolve(answer);
    });
    request("initialize", {
      cwd,
      provider: "deepseek-account",
      model: "deepseek-flash",
      approvalRequests: true,
      capabilities: { userQuestions: true },
    });
  });
}
module.exports = { runHarness };
