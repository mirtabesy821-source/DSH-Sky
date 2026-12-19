const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { WhisperGateway } = require("./vercel");
const { resolveHarness } = require("./dsh-launch");
const { runHarness } = require("./dsh-runtime");

// The external runtime cannot open a path inside Electron's app.asar.
// Materialize just the reviewed patch, with no user text or credentials.
async function desktopTask({ directory, text, signal, confirm }) {
  const launch = resolveHarness();
  const cwd = path.join(directory, "harness");
  fs.mkdirSync(cwd, { recursive: true });
  const patch = path.join(cwd, randomUUID() + ".yml");
  const profile = fs.readFileSync(path.join(__dirname, "dsh-profile.yml"));
  fs.writeFileSync(patch, profile, { flag: "wx", mode: 0o600 });
  try {
    return await runHarness({ launch, cwd, patch, text, signal, confirm });
  } finally {
    fs.unlinkSync(patch);
  }
}

class Harness extends WhisperGateway {
  static label = "DeepSeek Harness";

  async delegate(text, signal) {
    signal.throwIfAborted();
    if (typeof text !== "string" || !text.trim())
      throw Error("Task cancelled.");
    this.status("Thinking…");
    if ((await this.confirm({ kind: "task", text }, signal)) !== true)
      return "Task cancelled.";
    signal.throwIfAborted();
    const run = this.delegateTask ?? desktopTask;
    return run({
      directory: this.directory,
      text,
      signal,
      confirm: this.confirm,
    });
  }
}

module.exports = { Harness };
