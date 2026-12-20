import { spawn as spawnProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";

const protocol = "2025-06-18";
const unavailable = "无法连接本机 Harness 的电脑操作服务。";
const invalid = "Harness 电脑操作响应异常，任务已停止。";
const timeout = "电脑操作服务超时，请检查应用当前状态。";
const aborted = () => new DOMException("操作已停止。", "AbortError");

// A cua-mcp profile can persist logs, attachments and application decisions.
// Give each task its own disposable home and no parent credentials or plugins.
function launch(executable, spawn, root) {
  const make = (name) => {
    const folder = join(root, name);
    mkdirSync(folder);
    return folder;
  };
  const cwd = make("workspace"),
    home = make("user"),
    temp = make("temp");
  const env = {
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    APPDATA: make("roaming"),
    LOCALAPPDATA: make("local"),
    PROGRAMDATA: make("data"),
    TEMP: temp,
    TMP: temp,
    DSH_HOME: make("profile"),
    DSH_CUA_WORKSPACE: cwd,
    DSH_CUA_CONSENT: "elicit",
    DSH_PERMISSION_MODE: "read-only",
    DSH_TELEMETRY_DISABLED: "1",
    ELECTRON_RUN_AS_NODE: "1",
    NO_UPDATE_NOTIFIER: "1",
    PNPM_CONFIG_OFFLINE: "true",
    npm_config_offline: "true",
    npm_config_ignore_scripts: "true",
  };
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "SYSTEMDRIVE",
    "ComSpec",
    "PATHEXT",
    "PROCESSOR_ARCHITECTURE",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (env.SystemRoot)
    env.Path = win32.join(env.SystemRoot, "System32") + ";" + env.SystemRoot;
  const cli = win32.join(
    win32.dirname(executable),
    "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js",
  );
  return spawn(
    executable,
    ["--expose-internals", cli, "--profile", "cua-mcp"],
    {
      cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
    },
  );
}

// dsh-cua 0.3.0-rc.4 uses the same approval labels for both app and
// system-input prompts. Check the complete app question and matching options.
const sessionLabel = "Allow for this session";
function application(params) {
  const schema = params?.requestedSchema;
  const field = schema?.properties?.decision;
  const labels = field?.enum;
  if (
    params?.mode !== "form" ||
    typeof params.message !== "string" ||
    schema?.type !== "object" ||
    field?.type !== "string" ||
    field.title !== "Decision" ||
    Object.keys(schema.properties).length !== 1 ||
    !Array.isArray(schema.required) ||
    schema.required.length !== 1 ||
    schema.required[0] !== "decision" ||
    !Array.isArray(labels)
  )
    return;
  const expected = [sessionLabel, "Deny"];
  const remember = labels.length === 4;
  if (remember) expected.push("Always allow", "Always deny");
  if (
    labels.length !== expected.length ||
    labels.some((s, i) => s !== expected[i])
  )
    return;
  const detail = remember
    ? "Once allowed, the agent can view and operate this app. You can manage app permissions anytime in plugin settings."
    : "Once allowed, the agent can view and operate this app for this session.";
  const match =
    /^Allow computer use to launch if needed, read, capture, and control (.{1,48})\?\n\n(.+)$/u.exec(
      params.message,
    );
  if (
    match?.[2] !== detail ||
    !match[1].isWellFormed() ||
    !match[1].trim() ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}「」]/u.test(match[1])
  )
    return;
  return match[1];
}

// One stdio connection belongs to one task. Only the trusted UI adapter
// supplies programs, never model-generated text or a renderer request.
export function createCuaMcp(options) {
  return createSession(options).claim(options);
}

// This handle can negotiate a blank session but cannot execute any program.
// Only the native control path can bind the task's actual gates and signal.
export function prepareCuaMcp(options = {}) {
  return createSession(options).prepare();
}

function createSession({
  executable = process.execPath,
  spawn = spawnProcess,
  timeoutMs = 35000,
}) {
  const parent = resolve(tmpdir());
  const ended = Promise.withResolvers();
  const life = new AbortController();
  let owner;
  let child, root, opening, pending, cleanup, timer;
  let busy = false,
    exited = false,
    serial = 0;
  let buffer = "";

  function write(data) {
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
    } catch {
      stop(Error(unavailable));
    }
  }

  function stop(error) {
    if (cleanup) return;
    cleanup = ended.promise.then(async () => {
      if (!root) return;
      if (
        dirname(root) !== parent ||
        !basename(root).startsWith("dsh-sky-cua-")
      )
        throw Error("电脑操作临时目录异常。");
      try {
        await rm(root, {
          recursive: true,
          force: true,
          maxRetries: 4,
          retryDelay: 120,
        });
      } catch {
        throw Error("电脑操作临时目录清理失败。");
      }
    });
    cleanup.catch(() =>
      console.warn("DSH-Sky: could not clear temporary CUA profile."),
    );
    life.abort(error);
    owner?.signal?.removeEventListener("abort", cancel);
    const active = pending;
    pending = undefined;
    if (active) {
      clearTimeout(active.timer);
      active.reject(error);
    }
    if (!child || exited) {
      ended.resolve();
    } else {
      if (active?.method === "tools/call") {
        write({
          method: "notifications/cancelled",
          params: { requestId: active.id },
        });
      }
      // EOF disposes the DSH agent and releases any held input. Only our
      // private child may be terminated if DSH fails to shut down in time.
      timer = setTimeout(() => {
        if (!exited) child.kill();
      }, 2500);
      child.stdin.end();
    }
  }

  function cancel() {
    stop(aborted());
  }
  function close() {
    cancel();
    return cleanup;
  }
  function request(method, params) {
    life.signal.throwIfAborted();
    if (pending) throw Error(invalid);
    const id = ++serial;
    const result = Promise.withResolvers();
    const timer = setTimeout(() => stop(Error(timeout)), timeoutMs);
    pending = {
      id,
      method,
      timer,
      resolve: result.resolve,
      reject: result.reject,
    };
    write({ id, method, params });
    return result.promise;
  }
  async function ask({ id, params }, call) {
    const name = application(params);
    const prompt =
      "允许本次任务按需启动、查看并操作「" + name + "」吗？仅本次有效。";
    const ok =
      name && prompt.length <= 90 && (await owner.confirm?.(prompt, name));
    if (cleanup || call !== pending) return;
    if (ok !== true) {
      write({ id, result: { action: "decline" } });
      stop(
        Error(
          name ? "已拒绝本次应用访问。" : "已拒绝系统输入或不支持的权限请求。",
        ),
      );
      return;
    }
    call.asking = false;
    write({
      id,
      result: { action: "accept", content: { decision: sessionLabel } },
    });
  }
  function receive(message) {
    if (message?.jsonrpc !== "2.0") throw Error(invalid);
    if (message.method === "ping") return write({ id: message.id, result: {} });
    if (message.method === "notifications/cancelled") return stop(aborted());
    if (
      message.method?.startsWith("notifications/") &&
      message.id === undefined
    )
      return;
    if (pending?.asking) throw Error(invalid);
    if (
      message.method === "elicitation/create" &&
      pending?.method === "tools/call" &&
      (Number.isSafeInteger(message.id) || typeof message.id === "string")
    ) {
      pending.asking = true;
      void ask(message, pending).catch(() =>
        stop(Error("未授权本次电脑操作。")),
      );
      return;
    }
    if (
      message.method !== undefined ||
      !pending ||
      pending.id !== message.id ||
      message.error !== undefined ||
      !message.result
    )
      throw Error(invalid);
    const call = pending;
    pending = undefined;
    clearTimeout(call.timer);
    call.resolve(message.result);
  }

  function read(chunk) {
    if (cleanup) return;
    try {
      let offset = buffer.length;
      buffer += chunk;
      if (buffer.length > 12 * 1024 * 1024) throw Error(invalid);
      let end;
      while (!cleanup && (end = buffer.indexOf("\n", offset)) >= 0) {
        offset = 0;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        receive(JSON.parse(line));
      }
    } catch {
      stop(Error(invalid));
    }
  }

  async function connect() {
    if (
      !win32.isAbsolute(executable) ||
      win32.basename(executable).toLowerCase() !== "deepseek harness.exe"
    )
      throw Error(unavailable);
    try {
      root = mkdtempSync(join(parent, "dsh-sky-cua-"));
      child = launch(executable, spawn, root);
    } catch {
      throw Error(unavailable);
    }
    const failed = () => stop(Error(unavailable));
    child.once("close", () => {
      exited = true;
      clearTimeout(timer);
      ended.resolve();
      failed();
    });
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.stdout.on("end", failed);
    child.stdout.setEncoding("utf8").on("data", read);
    const init = await request("initialize", {
      protocolVersion: protocol,
      capabilities: { elicitation: { form: {} } },
      clientInfo: { name: "dsh-sky", version: "0.10.0-beta.2" },
    });
    if (
      init.protocolVersion !== protocol ||
      init.serverInfo?.name !== "dsh_cua" ||
      !init.capabilities?.tools
    )
      throw Error(invalid);
    write({ method: "notifications/initialized" });
    const { tools } = await request("tools/list", {});
    if (
      !Array.isArray(tools) ||
      !tools.some(
        (t) =>
          t?.name === "cua_run_code" &&
          t.inputSchema?.properties?.code?.type === "string" &&
          t.inputSchema?.properties?.description?.type === "string",
      )
    )
      throw Error("当前 Harness 没有可用的电脑操作工具。");
  }
  async function ready() {
    life.signal.throwIfAborted();
    opening ??= connect().catch((error) => {
      stop(error);
      throw error;
    });
    await opening;
    life.signal.throwIfAborted();
  }
  async function checkBeforeDispatch() {
    const { beforeRun } = owner;
    if (!beforeRun) return;
    const gate = Promise.withResolvers();
    const abort = () => gate.reject(life.signal.reason);
    const clock = setTimeout(() => stop(Error(timeout)), timeoutMs);
    life.signal.addEventListener("abort", abort, { once: true });
    try {
      await Promise.race([gate.promise, beforeRun(life.signal)]);
    } finally {
      clearTimeout(clock);
      life.signal.removeEventListener("abort", abort);
    }
  }
  async function run(code, actionSignal) {
    life.signal.throwIfAborted();
    actionSignal?.throwIfAborted();
    if (busy) throw Error("上一个电脑操作尚未结束。");
    if (
      typeof code !== "string" ||
      !code.trim() ||
      code.length > 65536 ||
      !code.isWellFormed()
    )
      throw Error("无效的电脑操作。");
    busy = true;
    actionSignal?.addEventListener("abort", cancel, { once: true });
    try {
      await ready();
      life.signal.throwIfAborted();
      await checkBeforeDispatch();
      life.signal.throwIfAborted();
      const result = await request("tools/call", {
        name: "cua_run_code",
        arguments: {
          code,
          description: "Operate the user-selected window through Harness",
          timeoutMs,
        },
      });
      life.signal.throwIfAborted();
      if (result.isError) throw Error("电脑操作未完成，请先检查应用状态。");
      if (
        !Array.isArray(result.content) ||
        result.content.some((block) =>
          block?.type === "text"
            ? typeof block.text !== "string"
            : block?.type !== "image" ||
              typeof block.data !== "string" ||
              typeof block.mimeType !== "string",
        )
      )
        throw Error(invalid);
      return result.content;
    } catch (error) {
      stop(error);
      throw error;
    } finally {
      busy = false;
      actionSignal?.removeEventListener("abort", cancel);
    }
  }
  function claim({ signal, confirm, beforeRun }) {
    life.signal.throwIfAborted();
    if (owner) throw Error(invalid);
    owner = { signal, confirm, beforeRun };
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    return { ready, run, close };
  }
  function prepare() {
    // stop records a handshake failure on life.signal for a later claim.
    void ready().catch(stop);
    return {
      claim(task) {
        if (
          !(task?.signal instanceof AbortSignal) ||
          typeof task.confirm !== "function" ||
          typeof task.beforeRun !== "function"
        )
          throw Error(invalid);
        return claim(task);
      },
      close: () => (owner ? undefined : close()),
    };
  }
  return { claim, prepare };
}
