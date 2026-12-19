const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { apply } = require("../plugins/opensky/index.mjs");

const voice = () => ({ kind: "user", rpcId: "opensky:" + randomUUID() });

test("visual questions and automatic narration cannot operate the computer, even if steered", () => {
  const { claim, check } = host();
  const agent = { session: {} };
  for (const marker of ["view:", "view:steer:4:"]) {
    claim(agent, 4, {
      kind: "user",
      rpcId: "opensky:" + marker + randomUUID(),
    });
    claim(agent, 4, voice());
    for (const tool of ["cua_run_code", "skill", "cua", "pwsh", "other"])
      assert.match(
        check(agent, tool, { name: "computer-use" }, {}),
        /read-only/,
      );
  }
  claim(agent, 5, voice());
  assert.equal(check(agent, "cua_run_code"), undefined);
});

// Only stand in for the Host's documented services. No desktop input or model.
function host() {
  const hooks = new Map();
  let guard;
  const scope = {
    on(event, listener) {
      hooks.set(event, listener);
    },
    agents: { turnBoundaryOf: (session) => session.boundary },
    tools: {
      guard(check) {
        guard = check;
      },
    },
  };
  apply({
    inject(services, install) {
      if (services.every((name) => scope[name])) install(scope);
    },
  });
  return {
    claim(agent, turn, source) {
      agent.session.boundary = { lastTurn: turn, openTurnStartSeq: 1 };
      hooks.get("agent/inbox/claimed")({ agent, message: { source }, turn });
    },
    check: (agent, name, args = {}, parent) =>
      guard({ agent, name, arguments: args, parent }),
  };
}

test("an Opensky turn cannot run other tools or change another session", () => {
  const { claim, check } = host();
  const agent = { session: {} };
  const other = { session: {} };
  claim(agent, 1, voice());
  claim(other, 1, { kind: "user", rpcId: randomUUID() });
  for (const name of [
    "bash",
    "pwsh",
    "read_file",
    "run_code",
    "subagent",
    "web_fetch",
  ]) {
    assert.match(check(agent, name), /Opensky/);
    assert.equal(check(other, name), undefined);
  }
  agent.session.boundary.openTurnStartSeq = null;
  assert.equal(check(agent, "bash"), undefined);
  claim(agent, 2, { kind: "user", rpcId: randomUUID() });
  assert.equal(check(agent, "bash"), undefined);
});

test("only the Computer Use skill and its program and nested calls reach Harness checks", () => {
  const { claim, check } = host();
  const agent = { session: {} };
  const parent = { token: Symbol(), host: undefined };
  claim(agent, 1, voice());
  claim(agent, 1, { kind: "user", rpcId: randomUUID() });
  // An undefined result leaves every other guard and native approval in force.
  assert.equal(check(agent, "skill", { name: "computer-use" }), undefined);
  assert.equal(check(agent, "cua_run_code", { code: "void 0" }), undefined);
  assert.equal(check(agent, "cua", {}, parent), undefined);
  assert.match(check(agent, "cua"), /Opensky/);
  assert.match(check(agent, "skill", { name: "other" }), /Opensky/);
  assert.match(check(agent, "skill", null), /Opensky/);
  assert.match(check(agent, "bash", {}, parent), /Opensky/);
});

test("only user messages with an exact opensky UUID v4 mark a turn", () => {
  const { claim, check } = host();
  const agent = { session: {} };
  const { rpcId } = voice();
  for (const source of [
    undefined,
    { kind: "user" },
    { kind: "retry", rpcId },
    { kind: "runtime-context", rpcId },
    { kind: "user", rpcId: "opensky:other" },
    { kind: "user", rpcId: "opensky:00000000-0000-0000-0000-000000000000" },
    { kind: "user", rpcId: rpcId + "x" },
    { kind: "user", rpcId: "x" + rpcId },
    { kind: "user", rpcId: [rpcId] },
  ]) {
    claim(agent, 1, source);
    assert.equal(check(agent, "run_code"), undefined);
  }
  assert.equal(check(undefined, "run_code"), undefined);
});

test("the desktop program stays under the current sandbox policy", () => {
  const { claim, check } = host();
  const agent = { session: {} };
  claim(agent, 1, voice());
  const request = {
    code: "void 0",
    sandbox_permissions: "full-access",
    justification: "test",
  };
  assert.match(check(agent, "cua_run_code", request), /Opensky/);
  claim(agent, 2, { kind: "user", rpcId: randomUUID() });
  assert.equal(check(agent, "cua_run_code", request), undefined);
});

test("an interruption admitted after its intended turn cannot operate the desktop", () => {
  const { claim, check } = host();
  const agent = { session: {} };
  const message = { kind: "user", rpcId: "opensky:steer:5:" + randomUUID() };
  claim(agent, 5, message);
  assert.equal(check(agent, "cua_run_code"), undefined);
  assert.match(check(agent, "bash"), /Opensky/);
  claim(agent, 6, message);
  claim(agent, 6, voice());
  assert.match(check(agent, "cua_run_code"), /Opensky/);
  assert.match(check(agent, "cua", {}, {}), /Opensky/);
  claim(agent, 7, { kind: "user", rpcId: randomUUID() });
  assert.equal(check(agent, "bash"), undefined);
});
