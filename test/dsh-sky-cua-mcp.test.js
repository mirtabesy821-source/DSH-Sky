const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { existsSync } = require("node:fs");
const path = require("node:path");
const {
  createCuaMcp,
  prepareCuaMcp,
} = require("../plugins/dsh-sky/cua-mcp.mjs");

const exe = "D:\\测试 桌面\\DeepSeek Harness.exe";
const program = {
  name: "cua_run_code",
  inputSchema: {
    type: "object",
    properties: { code: { type: "string" }, description: { type: "string" } },
    required: ["code", "description"],
  },
};
const hello = {
  serverInfo: { name: "dsh_cua", version: "0.3.0-rc.4" },
  protocolVersion: "2025-06-18",
  capabilities: { tools: { listChanged: false } },
};
const sample = [{ type: "text", text: "中文\n" }];
function fixture(t, options = {}, create = createCuaMcp) {
  const task = new AbortController();
  const calls = [],
    starts = [];
  const f = { task, calls, starts };
  const spawn = (...args) => {
    starts.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    const end = () => {
      child.stdout.end();
      child.emit("close", 0, null);
    };
    child.kill = end;
    child.stdin.on("finish", end);
    f.receive = (data) => {
      const bytes = Buffer.from(
        JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n",
      );
      // Split every UTF-8 sequence across reads.
      for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
    };
    child.stdin.on("data", (buf) => {
      const rpc = JSON.parse(buf);
      calls.push(rpc);
      queueMicrotask(() => {
        const { id, method } = rpc;
        if (f.handle?.(rpc, child)) return;
        if (method === "initialize") f.receive({ id, result: hello });
        if (method === "tools/list")
          f.receive({ id, result: { tools: [program] } });
        if (method === "tools/call")
          f.receive({ id, result: { content: sample } });
      });
    });
    return child;
  };
  const mcp = create({
    signal: task.signal,
    confirm: async () => false,
    executable: exe,
    spawn,
    ...options,
  });
  f.mcp = mcp;
  t.after(() => mcp.close());
  return f;
}

test("preparing a palette only negotiates MCP and the first task takes exclusive ownership", async (t) => {
  const f = fixture(t, {}, prepareCuaMcp);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["initialize", "notifications/initialized", "tools/list"],
  );
  assert.equal(f.mcp.run, undefined);
  const checks = [];
  const opts = {
    signal: f.task.signal,
    beforeRun: () => checks.push("guard"),
    confirm: async (_prompt, name) => {
      checks.push(name);
      return true;
    },
  };
  const client = f.mcp.claim(opts);
  t.after(() => client.close());
  assert.throws(() => f.mcp.claim(opts));
  await f.mcp.close();
  await client.ready();
  assert.equal(f.starts.length, 1);
  assert.deepEqual(checks, []);
  elicit(f, askApp());
  assert.deepEqual(await client.run("inspect(1)"), sample);
  assert.deepEqual(checks, ["guard", "示例应用"]);
  f.task.abort();
  await assert.rejects(client.run("inspect(2)"), { name: "AbortError" });
  assert.equal(f.calls.filter((c) => c.method === "tools/call").length, 1);
});

test("a warm handoff requires all three task gates, and abandoned negotiation is terminal", async (t) => {
  for (const missing of ["signal", "confirm", "beforeRun"]) {
    const f = fixture(t, {}, prepareCuaMcp);
    f.handle = () => true;
    const scope = {
      signal: f.task.signal,
      confirm: () => true,
      beforeRun() {},
    };
    assert.throws(() => f.mcp.claim({ ...scope, [missing]: undefined }));
    await f.mcp.close();
    assert.throws(() => f.mcp.claim(scope));
    assert.equal(existsSync(f.starts[0][2].env.DSH_HOME), false);
    assert.deepEqual(
      f.calls.map((c) => c.method),
      ["initialize"],
    );
  }
});

test("a failed background handshake surfaces at handoff and cannot fall back to another process", async (t) => {
  const f = fixture(t, {}, prepareCuaMcp);
  f.handle = ({ id }) => {
    f.receive({ id, result: { ...hello, serverInfo: { name: "other" } } });
    return true;
  };
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(
    () =>
      f.mcp.claim({
        signal: f.task.signal,
        confirm: () => true,
        beforeRun() {},
      }),
    /响应异常/,
  );
  await f.mcp.close();
  assert.equal(f.starts.length, 1);
  assert.equal(existsSync(f.starts[0][2].env.DSH_HOME), false);
});

test("one private lazy connection carries only DSH CUA programs and is removed on close", async (t) => {
  let checks = 0;
  const { starts, calls, mcp } = fixture(t, {
    beforeRun: async () => checks++,
  });
  assert.equal(starts.length, 0);
  await Promise.all([mcp.ready(), mcp.ready()]);
  assert.equal(checks, 0);
  assert.deepEqual(await mcp.run("inspect(1)"), sample);
  assert.deepEqual(await mcp.run("inspect(2)"), sample);
  assert.equal(checks, 2);
  assert.equal(starts.length, 1);
  const [file, args, options] = starts[0];
  assert.equal(file, exe);
  assert.deepEqual(args, [
    "--expose-internals",
    "D:\\测试 桌面\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js",
    "--profile",
    "cua-mcp",
  ]);
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  const env = options.env;
  assert.equal(env.DSH_CUA_CONSENT, "elicit");
  assert.equal(env.DSH_PERMISSION_MODE, "read-only");
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(env.DSH_CUA_WORKSPACE, options.cwd);
  assert.notEqual(env.HOME, process.env.HOME);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.DEEPSEEK_API_KEY, undefined);
  assert.ok(existsSync(env.DSH_HOME));
  assert.equal(path.dirname(env.DSH_HOME), path.dirname(options.cwd));
  assert.deepEqual(
    calls.map((m) => m.method),
    [
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
      "tools/call",
    ],
  );
  assert.deepEqual(calls[0].params.capabilities, { elicitation: { form: {} } });
  assert.equal(calls[3].params.name, "cua_run_code");
  assert.equal(calls[3].params.arguments.code, "inspect(1)");
  assert.equal(typeof calls[3].params.arguments.description, "string");
  await mcp.close();
  assert.equal(existsSync(path.dirname(env.DSH_HOME)), false);

  await assert.rejects(mcp.run("inspect(3)"));
  assert.equal(starts.length, 1);
});

function askApp(name = "示例应用", remember = true) {
  const labels = ["Allow for this session", "Deny"];
  if (remember) labels.push("Always allow", "Always deny");
  const detail = remember
    ? "Once allowed, the agent can view and operate this app. You can manage app permissions anytime in plugin settings."
    : "Once allowed, the agent can view and operate this app for this session.";
  return {
    id: 0,
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        "Allow computer use to launch if needed, read, capture, and control " +
        name +
        "?\n\n" +
        detail,
      requestedSchema: {
        type: "object",
        properties: {
          decision: { type: "string", title: "Decision", enum: labels },
        },
        required: ["decision"],
      },
    },
  };
}
function elicit(f, question) {
  let call;
  f.handle = ({ id, method, result }) => {
    if (method === "tools/call") {
      call = id;
      f.receive(question);
      return true;
    }
    if (result?.action === "accept")
      f.receive({ id: call, result: { content: sample } });
  };
}
for (const remember of [true, false]) {
  test(
    "only native confirmation can accept an application for the session, remember offered " +
      remember,
    async (t) => {
      const seen = [];
      const f = fixture(t, {
        confirm: async (prompt, name) => {
          seen.push([prompt, name]);
          return true;
        },
      });
      elicit(f, askApp("示例应用", remember));
      assert.deepEqual(await f.mcp.run("inspect(1)"), sample);
      assert.equal(seen.length, 1);
      assert.match(seen[0][0], /示例应用/);
      assert.ok(seen[0][0].length <= 90);
      assert.equal(seen[0][1], "示例应用");
      assert.deepEqual(f.calls.at(-1).result, {
        action: "accept",
        content: { decision: "Allow for this session" },
      });
    },
  );
}
test("a denied application stops the operation and cannot be replayed", async (t) => {
  const f = fixture(t);
  elicit(f, askApp());
  await assert.rejects(f.mcp.run("inspect(1)"), /拒绝|未授权/);
  assert.equal(f.calls.find((r) => r.id === 0)?.result.action, "decline");
  await assert.rejects(f.mcp.run("inspect(2)"));
  assert.equal(f.calls.filter((c) => c.method === "tools/call").length, 1);
});

test("a system keyboard request, permanent offer, forged subject or URL never reaches confirmation", async (t) => {
  const pointer = askApp();
  pointer.params.message =
    "Allow the agent to directly control your keyboard and mouse?\n\nOnce allowed, the agent can send keystrokes.";
  const always = askApp();
  always.params.requestedSchema.properties.decision.enum = [
    "Always allow",
    "Deny",
  ];
  const external = askApp();
  external.params.mode = "url";
  for (const question of [
    pointer,
    always,
    external,
    askApp("foo\u202ehidden"),
    askApp("a\nb"),
  ]) {
    let confirmations = 0;
    const f = fixture(t, {
      confirm: async () => {
        confirmations++;
        return true;
      },
    });
    elicit(f, question);
    await assert.rejects(f.mcp.run("inspect(1)"), /已拒绝/);
    assert.equal(confirmations, 0);
    assert.equal(f.calls.find((r) => r.id === 0)?.result.action, "decline");
  }
});
test("takeover cancels in-flight CUA without waiting for or accepting a late native decision", async (t) => {
  const decision = Promise.withResolvers();
  const shown = Promise.withResolvers();
  const f = fixture(t, {
    confirm: () => {
      shown.resolve();
      return decision.promise;
    },
  });
  elicit(f, askApp());
  const run = f.mcp.run("inspect(1)");
  await shown.promise;
  f.task.abort();
  await assert.rejects(run, { name: "AbortError" });
  const request = f.calls.find((c) => c.method === "tools/call");
  assert.equal(
    f.calls.find((c) => c.method === "notifications/cancelled")?.params
      .requestId,
    request.id,
  );
  decision.resolve(true);
  await f.mcp.close();
  assert.equal(
    f.calls.some((c) => c.result?.action === "accept"),
    false,
  );
});
test("beforeRun can veto after handshake and before dispatch", async (t) => {
  const f = fixture(t, {
    beforeRun: async () => {
      throw Error("原窗口已关闭。");
    },
  });
  await assert.rejects(f.mcp.run("inspect(1)"), /原窗口已关闭/);
  assert.equal(f.calls.at(-1).method, "tools/list");
});

test("the predispatch check is interruptible, even when desktop policy lookup stalls", async (t) => {
  const stalled = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const controller = new AbortController();
  const f = fixture(t, {
    beforeRun: () => {
      entered.resolve();
      return stalled.promise;
    },
  });
  const run = f.mcp.run("inspect(1)", controller.signal);
  await entered.promise;
  controller.abort();
  const result = await Promise.race([
    run.catch((e) => e.name),
    new Promise((resolve) => setTimeout(() => resolve("delayed"), 80)),
  ]);
  stalled.resolve();
  assert.equal(result, "AbortError");
  assert.equal(f.calls.at(-1).method, "tools/list");
});

test("unknown services and missing providers fail before any program reaches a tool", async (t) => {
  for (const key of ["initialize", "tools/list"]) {
    const f = fixture(t);
    f.handle = ({ id, method }) => {
      if (method !== key) return;
      f.receive({
        id,
        result:
          key === "initialize"
            ? { ...hello, serverInfo: { name: "other" } }
            : { tools: [] },
      });
      return true;
    };
    await assert.rejects(f.mcp.run("inspect(1)"));
    assert.equal(
      f.calls.some((c) => c.method === "tools/call"),
      false,
    );
  }
});

test("a second program never queues behind an ambiguous dispatch and timeout never retries", async (t) => {
  const f = fixture(t, { timeoutMs: 80 });
  const entered = Promise.withResolvers();
  f.handle = ({ method }) => {
    if (method === "tools/call") {
      entered.resolve();
      return true;
    }
  };
  const run = f.mcp.run("inspect(1)");
  await entered.promise;
  await assert.rejects(f.mcp.run("inspect(2)"), /上一个/);
  await assert.rejects(run, /超时/);
  await assert.rejects(f.mcp.run("inspect(1)"), /超时/);
  assert.equal(f.calls.filter((c) => c.method === "tools/call").length, 1);
});

test("worker exits, protocol and provider errors cannot leak raw diagnostics or retry input", async (t) => {
  for (const fault of ["exit", "message", "id", "tool", "cancel"]) {
    const f = fixture(t, { timeoutMs: 200 });
    f.handle = ({ method, id }, child) => {
      if (method !== "tools/call") return;
      if (fault === "exit") child.emit("close", 1);
      if (fault === "message") child.stdout.write("private-data\n");
      if (fault === "id") f.receive({ id: 100, result: { content: sample } });
      if (fault === "tool")
        f.receive({
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: "private-data" }],
          },
        });
      if (fault === "cancel")
        f.receive({
          method: "notifications/cancelled",
          params: { requestId: id },
        });
      return true;
    };
    await assert.rejects(
      f.mcp.run("inspect(1)"),
      (e) => !e.message.includes("private-data") && !e.message.includes("超时"),
    );
    assert.equal(f.calls.filter((c) => c.method === "tools/call").length, 1);
  }
});

test("cold prewarm is abortable and cannot be restarted", async (t) => {
  const f = fixture(t);
  f.handle = ({ method }) => method === "initialize";
  const warm = f.mcp.ready();
  f.task.abort();
  await assert.rejects(warm, { name: "AbortError" });
  await assert.rejects(f.mcp.ready(), { name: "AbortError" });
  await f.mcp.close();
  assert.equal(f.starts.length, 1);
});

test("launch errors are sanitized, no child is started from a substitute executable", async (t) => {
  let privateHome;
  const f = fixture(t, {
    spawn: (_exe, _args, { env }) => {
      privateHome = env.DSH_HOME;
      throw Error("private data");
    },
  });
  await assert.rejects(f.mcp.ready(), /无法连接本机 Harness/);
  await f.mcp.close();
  assert.equal(existsSync(privateHome), false);
  const other = fixture(t, { executable: "node.exe" });
  await assert.rejects(other.mcp.ready(), /无法连接本机 Harness/);
  assert.equal(other.starts.length, 0);
});

test("an asynchronous confirmation failure cannot grant access or expose native errors", async (t) => {
  const f = fixture(t, {
    confirm: () => Promise.reject(Error("private data")),
  });
  elicit(f, askApp());
  await assert.rejects(f.mcp.run("inspect(1)"), /未授权/);
  assert.equal(
    f.calls.some((c) => c.result?.action === "accept"),
    false,
  );
});
