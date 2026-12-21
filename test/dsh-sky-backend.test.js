const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createBackend } = require("../plugins/dsh-sky/backend.mjs");

test(
  "the packaged Rust process owns the observation, approval and verification sequence",
  { skip: process.platform !== "win32" },
  async (t) => {
    const life = new AbortController();
    const engine = createBackend({
      signal: life.signal,
      onStop: (e) => life.abort(e),
    });
    t.after(() => engine.close());
    const command = engine.request;
    assert.equal(
      (await command({ op: "start", goal: "在草稿中输入天气，点击发送" })).kind,
      "observe",
    );
    const seen = {
      op: "seen",
      app: "Example.exe",
      nodes: [
        { id: "e1", role: "Edit", name: "草稿", typeable: true, focused: true },
        { id: "b1", role: "Button", name: "发送" },
      ],
    };
    const first = await command(seen);
    assert.equal(first.kind, "plan");
    assert.match(first.input, /草稿/);
    const type = await command({
      op: "propose",
      reply: JSON.stringify({ action: "type", node: 0, text: "天气" }),
    });
    assert.deepEqual(type.action, { kind: "type", id: "e1", text: "天气" });
    assert.equal(type.kind, "execute");
    assert.equal((await command({ op: "acted" })).kind, "observe");
    assert.equal((await command(seen)).kind, "plan");
    const send = await command({
      op: "propose",
      reply: '{"action":"click","node":1}',
    });
    assert.equal(send.kind, "confirm");
    assert.match(send.prompt, /发送/);
    assert.deepEqual((await command({ op: "approve" })).action, {
      kind: "click",
      id: "b1",
    });
    await command({ op: "acted" });
    await command(seen);
    const final = await command({
      op: "propose",
      reply: '{"action":"done","status":"completed","message":"已完成"}',
    });
    assert.equal(final.kind, "done");
    assert.equal(final.status, "verify");
    assert.equal(final.message, undefined);
  },
);
