import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const unavailable = "无法运行 DSH-Sky 原生后台，请核对插件版本和文件完整性。";
const filename = fileURLToPath(new URL("./dsh-sky.exe", import.meta.url));

// One private pair of pipes per task. No TCP listener or inherited account
// tokens. A spontaneous stop interrupts the host even mid-model or mid-MCP.
export function createBackend({ signal, onStop, autonomous = false }) {
  signal.throwIfAborted();
  const child = spawn(filename, autonomous === true ? ["--autonomous"] : [], {
    cwd: dirname(filename),
    windowsHide: true,
    shell: false,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let closed = false,
    pending,
    buffer = "";
  const stopped = Promise.withResolvers();
  const abort = () => close(signal.reason);
  function close(error = new DOMException("操作已停止。", "AbortError")) {
    if (closed) return stopped.promise;
    closed = true;
    signal.removeEventListener("abort", abort);
    pending?.reject(error);
    pending = null;
    child.stdin.end();
    const timer = setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
    }, 800);
    timer.unref();
    stopped.promise.then(() => clearTimeout(timer));
    return stopped.promise;
  }
  function fail(reason) {
    if (closed) return;
    const error = Error(reason || unavailable);
    close(error);
    onStop(error);
  }
  signal.addEventListener("abort", abort, { once: true });
  child.on("error", () => fail());
  child.stdin.on("error", () => fail());
  child.stdout.on("error", () => fail());
  child.once("close", () => {
    stopped.resolve();
    fail();
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let offset;
    while (!closed && (offset = buffer.indexOf("\n")) >= 0) {
      let reply;
      try {
        reply = JSON.parse(buffer.slice(0, offset));
      } catch {
        return fail();
      }
      buffer = buffer.slice(offset + 1);
      if (reply?.kind === "stop") return fail(reply.message);
      if (!pending || typeof reply?.kind !== "string") return fail();
      pending.resolve(reply);
      pending = null;
    }
    if (buffer.length > 262144) fail();
  });
  async function request(data) {
    signal.throwIfAborted();
    if (closed || pending) throw Error(unavailable);
    const line = JSON.stringify(data) + "\n";
    if (Buffer.byteLength(line) > 524288) throw Error("窗口控件过多，已停止。");
    const call = (pending = Promise.withResolvers());
    const timer = setTimeout(() => fail("原生后台响应超时，已停止。"), 5000);
    try {
      child.stdin.write(line);
      return await call.promise;
    } finally {
      clearTimeout(timer);
    }
  }
  return { request, close };
}
