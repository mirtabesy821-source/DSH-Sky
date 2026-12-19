import { Worker } from "node:worker_threads";

const sharing = new Set(["sharing", "seeing", "sharingDuplex"]);
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Resolve the actual model in the host. The UI model list omits modalities.
export async function resolveViewModel(scope, id) {
  const agent = scope.get("agents")?.get(id);
  const current = agent?.model.current();
  if (!current) return;
  const { provider, model } = current;
  const info = await scope.get("llm")?.resolveModelInfo(provider, model);
  if (!info?.inputModalities?.includes("image")) return;
  return { agent, provider, model };
}

function makeWorker() {
  return new Worker(new URL("./view-worker.mjs", import.meta.url), {
    workerData: { viewAnchor: process.argv[1] },
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
  });
}

// Only one consent and one in-flight sample per desktop. An authenticated
// owner request alone cannot approve capture. That requires the local dialog.
export function createVision(resolveModel, spawn = makeWorker) {
  let visible = "idle",
    active,
    closed = false;
  function stop() {
    const old = active;
    active = null;
    if (!old) return;
    clearTimeout(old.expiry);
    clearTimeout(old.lease);
    old.pending?.(null);
    const worker = old.worker;
    if (worker) {
      worker.postMessage({ type: "dispose" });
      const timer = setTimeout(() => void worker.terminate(), 800);
      timer.unref();
      worker.once("exit", () => clearTimeout(timer));
    }
  }
  function status(value) {
    visible = value;
    if (!sharing.has(value) && (value !== "choosing" || active?.approved))
      stop();
  }
  function run(job, data, timeout) {
    if (job.pending) throw Error("Busy");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stop();
      }, timeout);
      job.pending = (msg) => {
        clearTimeout(timer);
        job.pending = null;
        if (msg?.ok) resolve(msg);
        else reject(Error(msg?.reason === "declined" ? "declined" : "closed"));
      };
      job.worker.postMessage(data);
    });
  }
  function renew(job) {
    clearTimeout(job.lease);
    job.lease = setTimeout(stop, 5000);
  }
  const route = {
    kind: "exact",
    path: "/opensky/v3/view",
    auth: "required",
    async handler(req, res, peer) {
      function reply(code, bytes) {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(code, {
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
        });
        res.end(bytes);
      }
      if (peer?.principal?.kind !== "owner" || peer.signal.aborted)
        return reply(403);
      if (req.method !== "POST") return reply(405);
      if (closed) return reply(503);
      const token = req.headers["x-opensky-token"],
        action = req.headers["x-opensky-action"];
      if (typeof token !== "string" || !uuid.test(token)) return reply(400);
      let job = active;
      const disconnect = () => {
        if (active === job) stop();
      };
      try {
        if (action === "start") {
          const id = req.headers["x-opensky-session"];
          if (typeof id !== "string" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(id))
            return reply(400);
          if (job || visible !== "choosing") return reply(409);
          job = active = { token, id };
          job.expiry = setTimeout(stop, 48000);
          peer.signal.addEventListener("abort", disconnect, { once: true });
          const selected = await resolveModel(id);
          if (active !== job || visible !== "choosing") return reply(409);
          if (!selected) {
            stop();
            return reply(422);
          }
          Object.assign(job, selected);
          const worker = (job.worker = spawn());
          worker.on("message", (msg) => job.pending?.(msg));
          worker.once("error", disconnect);
          worker.once("exit", disconnect);
          await run(
            job,
            {
              type: "start",
              modelLabel: selected.provider + " / " + selected.model,
              motion: req.headers["x-opensky-motion"] === "1",
            },
            45000,
          );
          if (active !== job || visible !== "choosing") {
            disconnect();
            return reply(409);
          }
          job.approved = true;
          clearTimeout(job.expiry);
          job.expiry = setTimeout(stop, 120000);
          renew(job);
          return reply(200);
        }
        if (!job || job.token !== token) return reply(403);
        if (action === "stop") {
          stop();
          return reply(200);
        }
        if (!job.approved || !sharing.has(visible) || job.pending)
          return reply(409);
        peer.signal.addEventListener("abort", disconnect, { once: true });
        const model = job.agent.model.current();
        if (model?.provider !== job.provider || model?.model !== job.model) {
          stop();
          return reply(412);
        }
        let data;
        if (action === "frame") data = { type: action };
        else if (action === "mark") {
          const raw = req.headers["x-opensky-mark"];
          if (typeof raw !== "string" || raw.length > 240) return reply(400);
          const { seq, marks } = JSON.parse(raw);
          if (
            !Array.isArray(marks) ||
            marks.length > 3 ||
            !Number.isSafeInteger(seq)
          )
            return reply(400);
          data = { type: action, seq, marks };
        } else return reply(400);
        const result = await run(job, data, 3200);
        if (active !== job || !sharing.has(visible) || peer.signal.aborted)
          return reply(409);
        const latest = job.agent.model.current();
        if (latest?.provider !== job.provider || latest?.model !== job.model) {
          stop();
          return reply(412);
        }
        renew(job);
        return reply(200, result.bytes);
      } catch (error) {
        disconnect();
        return reply(error.message === "declined" ? 406 : 503);
      } finally {
        peer.signal.removeEventListener("abort", disconnect);
      }
    },
  };
  return {
    route,
    status,
    dispose() {
      closed = true;
      stop();
    },
  };
}
