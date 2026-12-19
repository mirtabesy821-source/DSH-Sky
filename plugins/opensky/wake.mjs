import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { createVision, resolveViewModel } from "./vision.mjs";

const states = new Set([
  "idle",
  "listening",
  "transcribing",
  "working",
  "speaking",
  "sending",
  "choosing",
  "sharing",
  "seeing",
  "duplex",
  "sharingDuplex",
]);

export function isDesktop(p) {
  return (
    p.platform === "win32" &&
    p.connected === true &&
    win32.basename(p.execPath).toLowerCase() === "deepseek harness.exe" &&
    win32
      .normalize(p.argv[1] ?? "")
      .toLowerCase()
      .endsWith("\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js")
  );
}

// Reuse the desktop application's single-instance activation. This is reached
// only from a registered native key. No renderer-supplied arguments or shell.
function focusDesktop() {
  const env = {};
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "ProgramData",
    "SystemDrive",
    "HOMEDRIVE",
    "HOMEPATH",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(process.execPath, [], {
    cwd: win32.dirname(process.execPath),
    env,
    stdio: "ignore",
    windowsHide: true,
    shell: false,
  });
  child.on("error", () =>
    console.warn("Opensky: could not bring Harness to the front."),
  );
  child.unref();
}

export function createWake(worker, focus = focusDesktop, vision) {
  let state = worker ? "starting" : "unsupported";
  let event = { cursor: randomUUID(), action: "none" };
  let disposed = false;
  let live = false;
  let pending = null;
  let lease;
  const polls = new Set();
  function notify(action) {
    event = { cursor: randomUUID(), action };
    for (const finish of [...polls]) finish();
  }
  function hide() {
    vision?.status("idle");
    clearTimeout(lease);
    live = false;
    pending?.(false);
    if (state === "ready")
      worker.postMessage({ type: "status", value: "idle" });
  }
  function fail(reason = "unsupported") {
    if (disposed || state === "conflict" || state === "unsupported") return;
    hide();
    state = reason === "conflict" ? "conflict" : "unsupported";
    notify("suspend");
  }
  function onMessage(msg) {
    if (disposed) return;
    if (msg.type === "unavailable") return fail(msg.reason);
    if (msg.type === "ready" && state === "starting") {
      state = "ready";
      notify("none");
      return;
    }
    if (state !== "ready") return;
    if (msg.type === "shown") return pending?.(true, msg.value);
    if (msg.type === "suspend") {
      hide();
      notify("suspend");
    } else if (msg.type === "wake") {
      if (live) {
        hide();
        notify("stop");
      } else {
        notify("wake");
        focus();
      }
    }
  }
  worker?.on("message", onMessage);
  worker?.once("error", () => fail());
  worker?.once("exit", () => fail());
  function renew() {
    clearTimeout(lease);
    if (live)
      lease = setTimeout(() => {
        hide();
        notify("suspend");
      }, 18000);
  }
  // Only a fixed display state travels from the page to the worker. Wait for
  // confirmation that the indicator is visible before starting a microphone.
  function show(value) {
    if (value === "idle") {
      hide();
      return true;
    }
    if (pending) return false;
    live = true;
    renew();
    return new Promise((resolve) => {
      const timer = setTimeout(() => fail(), 2400);
      pending = (ok, shown) => {
        if (ok && shown !== value) return;
        clearTimeout(timer);
        pending = null;
        if (ok) vision?.status(value);
        resolve(ok);
      };
      worker.postMessage({ type: "status", value });
    });
  }
  const route = {
    kind: "exact",
    path: "/opensky/v2/wake",
    auth: "required",
    async handler(req, res, peer) {
      function reply(code) {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(code, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ ...event, state }));
      }
      if (peer?.principal?.kind !== "owner" || peer.signal.aborted)
        return reply(403);
      if (disposed) return reply(503);
      if (req.method === "POST") {
        const value = req.headers["x-opensky-state"];
        if (!states.has(value)) return reply(400);
        if (state !== "ready") return reply(503);
        return reply((await show(value)) ? 200 : 503);
      }
      if (req.method !== "GET") return reply(405);
      const since = req.headers["x-opensky-since"];
      if (typeof since !== "string" || since.length > 40) return reply(400);
      if (since !== event.cursor) return reply(200);
      if (polls.size >= 3) return reply(429);
      renew();
      const end = () => {
        clearTimeout(timer);
        polls.delete(end);
        res.off("close", end);
        peer.signal.removeEventListener("abort", end);
        reply(disposed || peer.signal.aborted ? 503 : 200);
      };
      const timer = setTimeout(end, 6000);
      polls.add(end);
      res.once("close", end);
      peer.signal.addEventListener("abort", end, { once: true });
    },
  };
  return {
    route,
    dispose() {
      if (disposed) return;
      disposed = true;
      hide();
      notify("suspend");
      worker?.off("message", onMessage);
      worker?.postMessage({ type: "dispose" });
    },
  };
}

export function installWake(ctx) {
  if (!isDesktop(process)) return;
  ctx.inject(["webServer"], (scope) => {
    scope.effect(() => {
      let worker;
      try {
        worker = new Worker(new URL("./native.mjs", import.meta.url), {
          workerData: { anchor: process.argv[1] },
          env: {
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR,
          },
        });
      } catch {
        console.warn("Opensky: native keyboard worker unavailable.");
      }
      const vision = createVision((id) => resolveViewModel(scope, id));
      const wake = createWake(worker, focusDesktop, vision);
      let unregister, unregisterView;
      try {
        unregister = scope.webServer.register(wake.route);
        unregisterView = scope.webServer.register(vision.route);
      } catch (error) {
        unregister?.();
        vision.dispose();
        wake.dispose();
        throw error;
      }
      return () => {
        unregister();
        unregisterView();
        vision.dispose();
        wake.dispose();
      };
    }, "Opensky Windows shortcut and recording status");
  });
}
