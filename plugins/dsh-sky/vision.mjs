import { Worker } from "node:worker_threads";

const sharing = new Set(["sharing", "seeing", "sharingDuplex", "realtime"]);
const realtimeProviders = new Set(["deepseek-account", "deepseek-official"]);
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

import viewTools from "./src/view.js";

function makeWorker() {
  return new Worker(new URL("./view-worker.mjs", import.meta.url), {
    workerData: { viewAnchor: process.argv[1] },
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
  });
}

// Only one consent and one in-flight sample per desktop. An authenticated
// owner request alone cannot approve capture. That requires the local dialog.
export function createVision(
  resolveModel,
  spawn = makeWorker,
  isActive,
  checkTarget,
  currentModel,
  describe,
) {
  let visible = "idle",
    active,
    closed = false;
  function stop() {
    const old = active;
    active = null;
    if (!old) return;
    if (old.cancel) Atomics.store(old.cancel, 0, 1);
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
        if (msg?.ok || msg?.type === "clicked") resolve(msg);
        else reject(Error(msg?.reason === "declined" ? "declined" : "closed"));
      };
      job.worker.postMessage(data);
    });
  }
  function renew(job) {
    clearTimeout(job.lease);
    job.lease = setTimeout(stop, 5000);
  }
  function sameDestination(job) {
    const current = currentModel();
    const mode = describe?.(job.id);
    return (
      current?.provider === job.model.provider &&
      current?.model === job.model.model &&
      (!describe ||
        (mode?.realtime === job.realtime &&
          (!job.realtime || mode.voice === job.voice)))
    );
  }
  function valid(job) {
    return (
      job === active &&
      isActive(job.id) &&
      job.approved &&
      sharing.has(visible) &&
      sameDestination(job)
    );
  }
  function serialized(job, work) {
    const next = job.chain.then(() => {
      if (!valid(job)) throw Error("共享窗口或模型已改变。");
      return work();
    });
    job.chain = next.catch(() => {
      if (active === job) stop();
    });
    return next;
  }
  function context(token, id) {
    const job = active;
    if (!job || job.token !== token || job.id !== id || !valid(job))
      return null;
    return {
      model: job.model,
      remember(seq, answer) {
        if (!valid(job)) throw Error("窗口共享已停止。");
        job.marks =
          Number.isSafeInteger(seq) && seq === job.seq
            ? viewTools.cleanReply(answer).marks
            : [];
      },
      async click(index, confirm, signal) {
        signal.throwIfAborted();
        if (job.realtime) return "实时音视频为只读模式，只能回答和标注。";
        const marks = job.marks,
          seq = job.seq;
        const n = index === -1 && marks.length === 1 ? 0 : index;
        const mark = marks[n];
        if (!mark || mark.w * mark.h > 120000)
          return "请先让模型标出明确的小目标，有多个框时说「点击第一个标注」。";
        const fresh = () => {
          signal.throwIfAborted();
          if (!valid(job) || seq !== job.seq || job.marks !== marks)
            throw Error("标注已改变，未点击。");
        };
        await checkTarget(job.app);
        await serialized(job, () => {
          fresh();
          return run(
            job,
            { type: "mark", seq, marks: [mark], highlight: true },
            1800,
          );
        });
        fresh();
        const accepted = await confirm(
          "在 " +
            job.app +
            " 单击第 " +
            (n + 1) +
            " 个标注的中心？请核对高亮框及操作后果。",
        );
        fresh();
        job.marks = [];
        if (!accepted) {
          await serialized(job, () => run(job, { type: "unmark" }, 1800));
          return "已取消单击。";
        }
        await checkTarget(job.app);
        const cancel = new SharedArrayBuffer(4);
        const flag = (job.cancel = new Int32Array(cancel));
        const abort = () => Atomics.store(flag, 0, 1);
        signal.addEventListener("abort", abort, { once: true });
        try {
          await serialized(job, () => {
            signal.throwIfAborted();
            if (seq !== job.seq) throw Error("画面已变化，未点击。");
            return run(job, { type: "click", seq, mark, cancel }, 2500);
          });
          return "已向窗口投递一次单击，请核对画面。";
        } catch {
          throw Error("单击结果无法确认，请核对窗口。不会重试。");
        } finally {
          signal.removeEventListener("abort", abort);
          job.cancel = null;
        }
      },
    };
  }
  const route = {
    kind: "exact",
    path: "/dsh-sky/v4/view",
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
      const token = req.headers["x-dsh-sky-token"],
        action = req.headers["x-dsh-sky-action"];
      if (typeof token !== "string" || !uuid.test(token)) return reply(400);
      let job = active;
      const disconnect = () => {
        if (active === job) stop();
      };
      try {
        if (action === "start") {
          const id = req.headers["x-dsh-sky-job"];
          if (typeof id !== "string" || !uuid.test(id) || !isActive(id))
            return reply(400);
          if (job || visible !== "choosing") return reply(409);
          // Never let a request header select a less restrictive capture
          // mode or relabel a cloud recognizer as a local one.
          const mode = describe
            ? describe(id)
            : { realtime: false, voice: "off" };
          if (
            typeof mode?.realtime !== "boolean" ||
            (mode.realtime &&
              (!["local", "cloud"].includes(mode.voice) ||
                !realtimeProviders.has(currentModel()?.provider)))
          )
            return reply(415);
          job = active = {
            token,
            id,
            chain: Promise.resolve(),
            marks: [],
            realtime: mode.realtime,
            voice: mode.voice,
          };
          job.expiry = setTimeout(stop, 48000);
          peer.signal.addEventListener("abort", disconnect, { once: true });
          const selected = await resolveModel();
          if (active !== job || visible !== "choosing") {
            disconnect();
            return reply(409);
          }
          if (job.realtime && !realtimeProviders.has(selected?.provider)) {
            stop();
            return reply(415);
          }
          if (!selected?.vision) {
            stop();
            return reply(422);
          }
          job.model = selected;
          if (!isActive(id) || !sameDestination(job)) {
            stop();
            return reply(412);
          }
          const worker = (job.worker = spawn());
          worker.on("message", (msg) => job.pending?.(msg));
          worker.once("error", disconnect);
          worker.once("exit", disconnect);
          const chosen = await run(
            job,
            {
              type: "start",
              modelLabel: selected.provider + " / " + selected.model,
              realtime: job.realtime,
              voice: job.voice,
              motion: req.headers["x-dsh-sky-motion"] === "1",
            },
            45000,
          );
          if (active !== job || visible !== "choosing") {
            disconnect();
            return reply(409);
          }
          job.app = chosen.app;
          await checkTarget(job.app);
          if (active !== job || !isActive(id) || visible !== "choosing") {
            disconnect();
            return reply(409);
          }
          if (!sameDestination(job)) {
            stop();
            return reply(412);
          }
          job.approved = true;
          clearTimeout(job.expiry);
          job.expiry = setTimeout(stop, 120000);
          renew(job);
          return reply(200);
        }
        if (
          !job ||
          job.token !== token ||
          job.id !== req.headers["x-dsh-sky-job"]
        )
          return reply(403);
        if (action === "stop") {
          stop();
          return reply(200);
        }
        if (!job.approved || !sharing.has(visible)) return reply(409);
        if (!valid(job)) {
          stop();
          return reply(412);
        }
        if (!["frame", "mark"].includes(action)) return reply(400);
        if (req.headers["x-dsh-sky-mark"] !== undefined) return reply(400);
        peer.signal.addEventListener("abort", disconnect, { once: true });
        const result = await serialized(job, async () => {
          if (action === "mark") {
            const seq = Number(req.headers["x-dsh-sky-seq"]);
            if (seq !== job.seq || !job.marks.length) return {};
            return run(job, { type: "mark", seq, marks: job.marks }, 1800);
          }
          const frame = await run(job, { type: "frame" }, 3200);
          const seq = new DataView(
            frame.bytes.buffer,
            frame.bytes.byteOffset,
          ).getUint32(0, true);
          if (seq !== job.seq) {
            job.seq = seq;
            job.marks = [];
          }
          return frame;
        });
        if (active !== job || peer.signal.aborted) return reply(409);
        if (!valid(job)) {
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
    context,
    status,
    dispose() {
      closed = true;
      stop();
    },
  };
}
