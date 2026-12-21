import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { createVoiceConsent, voiceIdentity } from "./voice-consent.mjs";
import { createAppGrants } from "./app-grants.mjs";
import { isControlMode } from "./control-mode.mjs";
import { createVision } from "./vision.mjs";
import { runControl, createVoiceGrants } from "./control.mjs";
import { createDialogue } from "./dialogue.mjs";
import { prepareCuaMcp } from "./cua-mcp.mjs";
import { parseLaunch, launch, checkTarget, opensGitHub } from "./actions.mjs";
import { createEngine } from "./engine.mjs";
import { infer, isControlRequest, resolveModel } from "./inference.mjs";
import { labels, captureStates } from "./status.mjs";
import { priceRequest, runPriceStudy, savePriceReport } from "./research.mjs";

const states = new Set(Object.keys(labels));
const modes = new Set([
  "unified",
  "text",
  "control",
  "live",
  "mic",
  "view",
  "realtime",
  "blocked",
]);
const voices = new Set(["off", "local", "cloud"]);
const recognitionIssues = {
  "rate-limited": "转写请求过多",
  timeout: "转写超时",
  "service-error": "转写服务出错",
  "service-unavailable": "转写服务暂不可用",
  certificate: "转写连接证书校验失败",
  "sign-in-required": "请重新登录 DeepSeek",
  "api-key-invalid": "转写密钥无效，请检查语音设置",
  "quota-exceeded": "转写额度不足",
  "invalid-audio": "转写服务未接受这段录音",
  empty: "没有听清",
  unknown: "转写失败，服务未说明原因",
  offline: "请检查网络或语音服务连接",
};
const guidance = {
  certificate: "请检查网络或代理",
  "sign-in-required": "登录后再说",
  "api-key-invalid": "更新后再说",
  "quota-exceeded": "请检查账户额度",
  "service-unavailable": "请检查网络或稍后再说",
};
const pausedCaption = "已暂停后续操作";
// The "view" entry runs as a "chat" job. Its indicator remains on
// "sharing" during transcription so the window disclosure stays visible.
const recognitionPhase = {
  live: "transcribing",
  chat: "sharing",
  realtime: "realtime",
};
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
async function readRequest(req, limit) {
  const bytes = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw Error("操作数据过长。");
    bytes.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(bytes).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("操作数据无效。");
  return value;
}
function diagnostic(error) {
  return error?.name === "AbortError"
    ? "操作已停止。"
    : typeof error?.message === "string" &&
        /^[\u3400-\u9fff]/u.test(error.message)
      ? error.message.slice(0, 160)
      : "未完成操作，请检查 Harness 服务和默认模型。";
}

export function createWake(
  worker,
  engine,
  vision,
  control,
  prepare,
  consent,
  appGrants,
  classify,
  research,
) {
  let state = worker ? "starting" : "unsupported",
    closed = false,
    desk,
    job,
    pending,
    approval,
    lease;
  const polls = new Set();
  let expiry, prepared, warmExpiry, handshake;
  let saved = consent?.status() ?? "off";
  function forgetVoice() {
    consent?.revoke();
    saved = "off";
  }
  function discardPrepared() {
    clearTimeout(warmExpiry);
    // Once claimed, only the controlling task can close its connection.
    prepared?.close();
    prepared = undefined;
  }
  function touch() {
    clearTimeout(expiry);
    expiry = setTimeout(() => close(), 600000);
    expiry.unref();
  }
  let event = { cursor: randomUUID(), action: "none" };
  function notify(action, data = {}) {
    event = { cursor: randomUUID(), action, ...data };
    for (const end of [...polls]) end();
  }
  function palette(value, text = "", options) {
    if (!desk) return;
    worker.postMessage({
      type: "palette",
      id: desk.id,
      value,
      voice: desk.voice,
      text,
      ...options,
    });
  }
  function idle() {
    pending?.(false);
    vision.status("idle");
    if (state === "ready")
      worker.postMessage({ type: "status", value: "idle" });
  }
  function end() {
    const old = job;
    job = null;
    old?.ctl.abort();
    clearTimeout(old?.deadline);
    old?.grants?.clear();
    if (old?.mode === "unified") engine.clear();
    discardPrepared();
    approval?.(false);
    idle();
    clearTimeout(lease);
  }
  function close(action = "stop") {
    clearTimeout(expiry);
    clearTimeout(handshake);
    end();
    palette("close");
    desk = null;
    engine.clear();
    notify(action);
  }
  function standby() {
    // Retire the entire session first. This fresh ID owns only the start
    // and dismiss targets, with no speech lookup, capture or CUA warm-up.
    close();
    desk = { id: randomUUID(), voice: "off", mode: "standby" };
    palette("open", "", { mode: "standby" });
  }
  function fail(reason) {
    if (closed) return;
    close("suspend");
    state = reason === "conflict" ? "conflict" : "unsupported";
    notify("suspend");
  }
  function open(source, intent) {
    if (state !== "ready") return false;
    if (desk?.mode === "standby") palette("close");
    else if (desk) close();
    touch();
    desk = {
      id: randomUUID(),
      voice: "off",
      mode: "loading",
      source,
      intent,
      opened: Date.now(),
    };
    palette("open", "", { mode: "loading" });
    notify("open", {
      id: desk.id,
      hotkey: source === "hotkey",
      restart: source === "standby",
      intent,
    });
    // A slow or disconnected renderer must never start a delayed recording.
    handshake = setTimeout(() => {
      if (desk?.mode !== "loading" || job) return;
      desk.mode = "text";
      palette("error", "未连上语音服务。可输入问题，或关闭后重新唤起。", {
        mode: "text",
      });
    }, 8000);
    handshake.unref();
    prepared = prepare?.();
    if (prepared) {
      warmExpiry = setTimeout(discardPrepared, 25000);
      warmExpiry.unref();
    }
    return true;
  }
  function renew() {
    clearTimeout(lease);
    if (job && !["send", "control"].includes(job.mode))
      lease = setTimeout(() => close("suspend"), 18000);
  }
  function status(task, value) {
    if (task !== job || !states.has(value) || pending)
      return Promise.reject(Error("桌面状态已失效。"));
    // A transition retires any in-flight readings, even between two listening states.
    task.meter = null;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(), 2500);
      pending = (ok, label) => {
        if (ok && value !== label) return;
        clearTimeout(timer);
        pending = null;
        if (!ok || job !== task) return reject(Error("未能确认状态浮条。"));
        if (captureStates.has(value)) task.meter = Symbol();
        if (task.mode !== "unified")
          task.recognition =
            value === recognitionPhase[task.mode] ? { turn: 0 } : undefined;
        vision.status(
          value === "unifiedChoosing"
            ? "choosing"
            : value === "unifiedSharing"
              ? "sharing"
              : value,
        );
        resolve();
      };
      worker.postMessage({ type: "status", value });
    });
  }
  function confirm(
    task,
    prompt,
    {
      offerVisual = false,
      appGrant = false,
      taskGrant = false,
      voiceGrant = false,
      rememberApp = false,
      avoidY,
      onboarding = false,
    } = {},
  ) {
    if (
      job !== task ||
      approval ||
      !prompt ||
      prompt.length > (appGrant ? 165 : 90)
    )
      return Promise.resolve(false);
    return new Promise((resolve) => {
      const approvalId =
        task.mode === "unified" || rememberApp || taskGrant
          ? randomUUID()
          : undefined;
      // Only a click in the worker can complete a confirmation. The web route
      // never accepts an approval, a program path or a click coordinate.
      const timer = setTimeout(
        () => {
          if (task === job) close();
        },
        onboarding ? 60000 : 20000,
      );
      approval = (ok) => {
        clearTimeout(timer);
        approval = null;
        resolve(
          job === task &&
            (ok === "visual" ? (offerVisual ? "visual" : false) : ok === true),
        );
      };
      approval.id = approvalId;
      palette("confirm", prompt, {
        ...(approvalId ? { approvalId } : {}),
        ...(onboarding ? { onboarding: true } : {}),
        ...(approvalId && appGrant && voiceGrant ? { voiceGrant: true } : {}),
        ...(appGrant && rememberApp ? { rememberApp: true } : {}),
        ...(offerVisual ? { offerVisual: true } : {}),
        ...(appGrant ? { appGrant: true } : {}),
        ...(Number.isSafeInteger(avoidY) ? { avoidY } : {}),
      });
    });
  }
  function done(task, kind, text) {
    if (job !== task) return;
    if (!text || (task.mode === "unified" && task.ended)) return close();
    end();
    touch();
    palette(kind, String(text).slice(0, 4000).toWellFormed(), {
      mode: desk.mode === "control" && kind !== "draft" ? "control" : "text",
    });
  }
  async function ask(task, { text, frames, seq, token, turn }) {
    const screen = task.visual ? vision.context(token, task.id) : null;
    if (task.visual && !screen) throw Error("本次窗口共享已经结束。");
    const realtime = task.mode === "realtime";
    if (
      realtime &&
      (!Number.isSafeInteger(turn) ||
        turn <= task.retired ||
        turn > 8 ||
        !Array.isArray(frames) ||
        !frames.length)
    )
      throw Error("实时请求已失效。");
    if (task.busy || job !== task) throw Error("请等待当前操作完成。");
    if (task.visual && ++task.count > 8) throw Error("本次共享已达 8 轮。");
    clearNotice(task);
    // A pending notice must not replace the reply to a submitted question.
    task.recognition = realtime ? { turn: 0 } : undefined;
    const op = (task.busy = { turn, ctl: new AbortController(), preview: "" });
    const signal = AbortSignal.any([task.ctl.signal, op.ctl.signal]);
    if (realtime) task.retired = turn;
    let preview = "",
      last = 0;
    try {
      const answer = await engine.ask({
        text,
        frames,
        seq,
        screen,
        readOnly: realtime,
        signal,
        confirm: (prompt, options) => confirm(task, prompt, options),
        onText: (delta) => {
          if (task !== job || task.busy !== op || signal.aborted) return;
          preview += delta;
          if (realtime) op.preview = preview;
          if (Date.now() - last > 160) {
            last = Date.now();
            palette("caption", preview.split("[[")[0].slice(-120));
          }
        },
      });
      signal.throwIfAborted();
      task.last = answer
        .split("[[box:")[0]
        .trim()
        .slice(0, 4000)
        .toWellFormed();
      if (task.mode !== "send") palette("caption", task.last);
      return answer;
    } finally {
      if (task.busy === op) task.busy = null;
    }
  }
  async function investigate(
    task,
    text,
    { signal = task.ctl.signal, beforeAction, review, caption } = {},
  ) {
    discardPrepared();
    signal.throwIfAborted();
    const chip = priceRequest(text);
    if (!chip || !research || task.sharing)
      throw Error("请结束共享后重新发起显卡比价。");
    const prompt =
      chip +
      " 比价 · 只读中关村在线、宽泛采销和算力之光。型号和公开报价交给 DeepSeek，最多8轮，可能计费。报告保存到本机配置目录。";
    const approve =
      review ?? ((message, options) => confirm(task, message, options));
    if ((await approve(prompt, { taskGrant: true })) !== true)
      return "已取消比价。";
    signal.throwIfAborted();
    await beforeAction?.(signal);
    signal.throwIfAborted();
    return research({
      text,
      signal,
      beforeAction,
      caption:
        caption ??
        ((label) => {
          if (task === job && !signal.aborted) palette("caption", label);
        }),
    });
  }
  async function operate(task, text) {
    task.ctl.signal.throwIfAborted();
    if (priceRequest(text)) return investigate(task, text);
    if (opensGitHub(text)) return ask(task, { text });
    let count = 0,
      total = 0,
      reasoning = 0;
    const answer = await control({
      text,
      prepared,
      signal: task.ctl.signal,
      confirm: (prompt, options) => confirm(task, prompt, options),
      onTiming: ({ stepMs, modelMs }) => {
        // Only completed steps renew the palette, never audio, polling,
        // captions or callbacks from a task that has already ended.
        if (job !== task || task.ctl.signal.aborted) return;
        if (![stepMs, modelMs].every((ms) => Number.isFinite(ms) && ms >= 0))
          throw TypeError("Invalid desktop step timing");
        touch();
        count++;
        total += stepMs;
        reasoning += modelMs;
      },
      caption: (text) => {
        if (job === task) palette("caption", text);
      },
    });
    if (!count) return answer;
    return (
      answer +
      "\n" +
      count +
      " 步 · 平均 " +
      (total / count / 1000).toFixed(2) +
      " 秒/步（不含确认等待） · " +
      (reasoning
        ? "其中模型 " + (reasoning / count / 1000).toFixed(2) + " 秒/步"
        : "本机决策")
    );
  }
  function setupDialogue(task) {
    const signal = task.ctl.signal;
    task.grants = createVoiceGrants();
    task.deadline = setTimeout(() => {
      if (task === job) close();
    }, 600000);
    task.deadline.unref();
    task.dialogue = createDialogue({
      signal,
      isResearch: priceRequest,
      shared: () => task.sharing,
      async reviewIntent(text, signal) {
        const prompt = "要按这句话操作电脑吗？「" + text + "」";
        // The ordinary native prompt holds 90 characters. Never authorize
        // from a shortened transcript or use an application grant instead.
        if (prompt.length > 90) return "ask";
        const requested = await classify(text, signal);
        signal.throwIfAborted();
        if (requested === false) return "ask";
        if (requested !== true)
          throw Error("未收到有效的意图判断，未操作电脑。");
        return (await confirm(task, prompt)) === true ? "control" : "decline";
      },
      cancelApproval() {
        if (!approval || !approval.id) return false;
        approval(false);
        palette("cancelConfirm");
        return true;
      },
      async perform(plan, { signal, beforeAction, extra, active, isHeld }) {
        const caption = (text) => {
          if (job === task && active())
            palette("caption", text.slice(0, 220).toWellFormed());
        };
        const review = (prompt, options) => {
          signal.throwIfAborted();
          // Rust may already be paused for the physical approval. Don't
          // extend that unguarded time while waiting for recognition.
          if (isHeld()) return false;
          return confirm(task, prompt, options);
        };
        const text = plan.text;
        if (plan.research)
          return investigate(task, text, {
            signal,
            beforeAction,
            review,
            caption,
          });
        if (plan.kind === "control") {
          if (task.sharing) throw Error("请先结束共享。");
          return control({
            text,
            signal,
            beforeAction,
            isHeld,
            confirm: review,
            caption,
            voiceGrants: task.grants,
            general: plan.general === true,
          });
        }
        const screen = extra ? vision.context(extra.token, task.id) : null;
        if (
          extra &&
          (!screen ||
            !Array.isArray(extra.frames) ||
            !extra.frames.length ||
            extra.frames.length > 3 ||
            !Number.isSafeInteger(extra.seq) ||
            ++task.images > 8)
        )
          throw Error("共享已失效或达到八轮上限。");
        if (plan.kind === "mark" && !screen) throw Error("共享已结束。");
        let preview = "",
          last = 0;
        return engine.ask({
          text,
          screen,
          signal,
          frames: extra?.frames,
          seq: extra?.seq,
          deepSeekOnly: true,
          readOnly: !["launch", "mark"].includes(plan.kind),
          confirm: review,
          onText: (delta) => {
            preview += delta;
            if (Date.now() - last > 160) {
              last = Date.now();
              caption(preview.split("[[")[0].slice(-120));
            }
          },
        });
      },
    });
    notify("unified", { id: desk.id, job: task.id });
  }
  function clearNotice(task) {
    if (!task.notice) return;
    task.notice = undefined;
    palette("caption", task.recognition?.paused ? pausedCaption : "");
  }
  async function voiceNotice(task, req, peer, reply) {
    // A notice never submits text, changes sharing or opens the dispatch gate.
    const { recognition, notice } = task;
    if (!recognition || pending || approval || task.busy) return reply(409);
    const body = await readRequest(req, 256);
    const { turn, code, attempt } = body;
    if (
      Object.keys(body).length !== 3 ||
      !Number.isSafeInteger(turn) ||
      ![0, 1, 2].includes(attempt) ||
      typeof code !== "string" ||
      (code === "clear"
        ? attempt !== 0
        : !Object.hasOwn(recognitionIssues, code))
    )
      return reply(400);
    // The stream may have advanced or submitted this turn while the body arrived.
    if (
      job !== task ||
      task.ended ||
      peer.signal.aborted ||
      pending ||
      approval ||
      task.busy ||
      recognition !== task.recognition ||
      notice !== task.notice ||
      turn !== recognition.turn ||
      (recognition.failed && code !== "clear")
    )
      return reply(409);
    if (code === "clear") clearNotice(task);
    else {
      // A final failure retires this utterance, never the paused operation.
      if (turn && !attempt) recognition.failed = true;
      const prefix = recognition.paused ? pausedCaption + " · " : "";
      const next = attempt
        ? `正在重试 ${attempt}/2`
        : (guidance[code] ?? "请再说一次");
      palette("caption", prefix + recognitionIssues[code] + " · " + next);
      task.notice = Symbol();
    }
    return reply(200);
  }
  async function voicePacket(task, method, req, peer, reply) {
    if (!task.dialogue || !task.listening) return reply(409);
    const body = await readRequest(
      req,
      method === "voiceView" ? 13 * 1024 * 1024 : 4096,
    );
    if (job !== task || peer.signal.aborted) return reply(409);
    const { turn } = body;
    if (!Number.isSafeInteger(turn) || turn < 1) return reply(400);
    const allowed =
      method === "voiceTurn"
        ? ["turn", "text"]
        : method === "voiceView"
          ? ["turn", "token", "seq", "frames"]
          : ["turn"];
    if (Object.keys(body).some((key) => !allowed.includes(key)))
      return reply(400);
    if (method === "voiceEdge") {
      const paused = task.dialogue.edge(turn);
      task.latest = turn;
      task.recognition = { turn, paused };
      task.notice = undefined;
      palette("caption", paused ? pausedCaption : "");
      return reply(200);
    }
    if (turn < task.latest) return reply(200, { superseded: true });
    if (method === "voiceTurn" && turn === task.latest) {
      if (task.recognition?.failed) return reply(409);
      clearNotice(task);
      task.recognition = undefined;
    }
    const disconnect = () => {
      if (job === task && task.latest === turn) close("suspend");
    };
    peer.signal.addEventListener("abort", disconnect, { once: true });
    try {
      const result =
        method === "voiceTurn"
          ? await task.dialogue.submit(turn, body.text)
          : await task.dialogue.complete(
              method,
              turn,
              method === "voiceView" ? body : undefined,
            );
      if (job !== task || peer.signal.aborted) return reply(409);
      if (task.latest !== turn) return reply(200, { superseded: true });
      if (result.ended) {
        task.ended = true;
        pending?.(false);
        task.listening = task.sharing = task.choosing = false;
        task.grants.clear();
        vision.status("idle");
        engine.clear();
      }
      if (result.answer) {
        task.last = result.answer
          .split("[[box:")[0]
          .trim()
          .slice(0, 4000)
          .toWellFormed();
        palette("caption", task.last);
      }
      return reply(200, result);
    } finally {
      peer.signal.removeEventListener("abort", disconnect);
    }
  }
  function begin(mode, text) {
    if (job || !desk) return;
    if (mode !== "control" && mode !== "controlMic") discardPrepared();
    touch();
    const task = (job = {
      id: randomUUID(),
      ctl: new AbortController(),
      mode,
      visual: mode === "chat" || mode === "realtime",
      voice: desk.voice,
      retired: 0,
      count: 0,
    });
    renew();
    if (mode === "unified") {
      engine.clear();
      const provider = desk.provider;
      if (!provider || !consent)
        return done(task, "error", "无法确认转写服务，请检查语音输入设置。");
      if (consent.matches(provider)) {
        setupDialogue(task);
        return;
      }
      // The native worker renders the matching fixed disclosure, never model text.
      const prompt =
        task.voice === "cloud"
          ? "DeepSeek 云端转写会上传录音，转写和模型可能计费。"
          : "录音在本机转写，文字交给模型，模型可能计费。";
      void confirm(task, prompt, { onboarding: true }).then((ok) => {
        if (task !== job) return;
        if (!ok) return close();
        try {
          consent.remember(provider);
          saved = task.voice;
          setupDialogue(task);
        } catch (error) {
          done(task, "error", diagnostic(error));
        }
      });
    } else if (mode === "send" || mode === "control") {
      void status(task, mode === "control" ? "operating" : "working")
        .then(() =>
          mode === "control"
            ? operate(task, text)
            : priceRequest(text)
              ? investigate(task, text)
              : ask(task, { text }),
        )
        .then(
          (answer) => done(task, "reply", answer),
          (error) => done(task, "error", diagnostic(error)),
        );
    } else {
      notify(mode, {
        id: desk.id,
        job: task.id,
      });
    }
  }
  function receive(msg) {
    if (closed) return;
    if (msg.type === "unavailable") return fail(msg.reason);
    if (msg.type === "ready" && state === "starting") {
      state = "ready";
      notify("none");
      return;
    }
    if (state !== "ready") return;
    if (msg.type === "shown") return pending?.(true, msg.value);
    if (msg.type === "suspend") return close("suspend");
    if (msg.type === "wake")
      return desk && desk.mode !== "standby" ? close() : open("hotkey");
    if (msg.type !== "action" || !desk || msg.id !== desk.id) return;
    const action = msg.action;
    if (action === "close") return close();
    if (desk.mode === "standby") {
      if (action === "restart") open("standby");
      return;
    }
    if (action === "stop") return standby();
    if (
      ["approve", "decline", "approveVisual"].includes(action) &&
      approval?.id !== msg.approvalId
    )
      return;
    if (action === "approveVisual") return approval?.("visual");
    if (action === "approve" || action === "decline")
      return approval?.(action === "approve");
    if (
      job ||
      ![
        "send",
        "mic",
        "live",
        "chat",
        "realtime",
        "control",
        "controlMic",
      ].includes(action)
    )
      return;
    if (!["send", "control"].includes(action) && desk.voice === "off")
      return palette("error", "请检查系统设置中的语音输入。");
    begin(action, msg.text);
  }
  worker?.on("message", receive);
  worker?.once("error", () => fail());
  worker?.once("exit", () => fail());

  const route = {
    kind: "exact",
    path: "/dsh-sky/v4/wake",
    auth: "required",
    async handler(req, res, peer) {
      function reply(code, data = {}) {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(code, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ state, ...data }));
      }
      if (peer?.principal?.kind !== "owner" || peer.signal.aborted)
        return reply(403);
      if (closed) return reply(503);
      if (req.method === "GET") {
        function snapshot(value = event) {
          const data = { ...value, consent: saved };
          if (appGrants) {
            try {
              if (appGrants.controlMode)
                data.controlMode = appGrants.controlMode();
              data.apps = appGrants.list();
            } catch {
              data.apps = null;
            }
          }
          return data;
        }
        const since = req.headers["x-dsh-sky-since"] ?? "";
        if (typeof since !== "string" || since.length > 40) return reply(400);
        // A freshly connected renderer can never replay a microphone start.
        if (!since || since !== event.cursor)
          return reply(
            200,
            since
              ? snapshot()
              : snapshot({ cursor: event.cursor, action: "none" }),
          );
        if (polls.size >= 3) return reply(429);
        renew();
        const finish = () => {
          clearTimeout(timer);
          polls.delete(finish);
          res.off("close", finish);
          peer.signal.removeEventListener("abort", finish);
          reply(closed || peer.signal.aborted ? 503 : 200, snapshot());
        };
        const timer = setTimeout(finish, 5000);
        polls.add(finish);
        res.once("close", finish);
        peer.signal.addEventListener("abort", finish, { once: true });
        return;
      }
      if (req.method !== "POST") return reply(405);
      const method = req.headers["x-dsh-sky-method"];
      if (method === "setControlMode" && appGrants?.setControlMode) {
        try {
          const data = await readRequest(req, 128);
          if (Object.keys(data).length !== 1 || !isControlMode(data.mode))
            return reply(400);
          if (closed || peer.signal.aborted) return reply(409);
          if (appGrants.controlMode() !== data.mode) {
            // Revoke any in-flight task before publishing the new mode. No
            // application identity or approval can be supplied by the UI.
            try {
              appGrants.setControlMode(data.mode);
            } finally {
              if (desk) close();
              else notify("none");
            }
          }
          return reply(200, { controlMode: appGrants.controlMode() });
        } catch (error) {
          return reply(422, { message: diagnostic(error) });
        }
      }
      if (method === "revokeApp" && appGrants) {
        try {
          const data = await readRequest(req, 128);
          if (
            Object.keys(data).length !== 1 ||
            typeof data.id !== "string" ||
            !/^[a-f0-9]{64}$/.test(data.id)
          )
            return reply(400);
          if (
            closed ||
            peer.signal.aborted ||
            !appGrants.list().some((a) => a.id === data.id)
          )
            return reply(409);
          try {
            appGrants.revoke(data.id);
          } finally {
            if (desk) close();
            else notify("none");
          }
          return reply(200, { apps: appGrants.list() });
        } catch (error) {
          return reply(422, { message: diagnostic(error) });
        }
      }
      if (method === "revoke") {
        try {
          forgetVoice();
          return reply(200);
        } catch (error) {
          return reply(422, { message: diagnostic(error) });
        } finally {
          if (desk) close();
          else notify("none");
        }
      }
      if (state !== "ready") return reply(503);
      if (method === "open") {
        if (job) return reply(409);
        const intent = req.headers["x-dsh-sky-intent"];
        if (
          intent !== undefined &&
          (typeof intent !== "string" ||
            !/^[0-9a-f]{8}-(?:[0-9a-f]{4})-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
              intent,
            ))
        )
          return reply(400);
        open("toolbar", intent);
        return reply(200);
      }
      if (!desk || req.headers["x-dsh-sky-id"] !== desk.id) return reply(409);
      if (method === "ready") {
        if (desk.mode !== "loading" || job || event.action !== "open")
          return reply(409);
        const voice = req.headers["x-dsh-sky-voice"];
        const mode = req.headers["x-dsh-sky-mode"] ?? "text";
        if (!voices.has(voice) || !modes.has(mode)) return reply(400);
        clearTimeout(handshake);
        desk.voice = voice;
        desk.mode = mode;
        desk.provider = voiceIdentity(
          voice,
          req.headers["x-dsh-sky-provider"],
          req.headers["x-dsh-sky-language"],
        );
        function explain(text) {
          desk.mode = "text";
          palette("error", text, { mode: "text" });
          return reply(200);
        }
        if (saved !== "off" && !consent.matches(desk.provider)) {
          try {
            forgetVoice();
          } catch (error) {
            return explain(diagnostic(error));
          }
        }
        if (mode === "blocked")
          return explain(
            "连续语音操控需要在「设置 → DSH-Sky」开启「跨应用继续听」。",
          );
        if (mode !== "text" && mode !== "control" && voice === "off")
          return explain(
            "语音未就绪。可输入问题，或在设置中检查「语音输入」。",
          );
        if (mode === "unified") {
          if (
            (desk.source === "toolbar" &&
              (!desk.intent ||
                desk.intent !== req.headers["x-dsh-sky-intent"])) ||
            Date.now() - desk.opened > 8000
          )
            return explain("请点击 DSH-Sky 或按 Ctrl + Alt + J 重新唤起。");
          if (!desk.provider || !consent)
            return explain(
              "连续语音操控需要 DeepSeek 转写或本机转写。请检查语音输入设置。",
            );
          begin("unified");
        } else palette("ready", "", { mode });
        return reply(200);
      }
      const task = job;
      if (
        !task ||
        ["send", "control"].includes(task.mode) ||
        req.headers["x-dsh-sky-job"] !== task.id
      )
        return reply(409);
      try {
        if (task.ended && method !== "finish" && method !== "stop")
          return reply(409);
        if (method === "voiceNotice")
          return await voiceNotice(task, req, peer, reply);
        if (method === "level") {
          const meter = task.meter;
          if (!meter) return reply(409);
          const value = req.headers["x-dsh-sky-level"];
          if (
            typeof value !== "string" ||
            !/^(?:[0-9]|[12][0-9]|3[01])$/.test(value) ||
            (req.headers["content-length"] ?? "0") !== "0"
          )
            return reply(400);
          // The desktop proxy may relay an empty stream without a length.
          // Reject the first nonempty chunk without buffering or parsing it.
          for await (const chunk of req) if (chunk.length) return reply(400);
          if (
            job !== task ||
            task.ended ||
            task.meter !== meter ||
            peer.signal.aborted
          )
            return reply(409);
          worker.postMessage({
            type: "level",
            id: desk.id,
            level: Number(value),
          });
          return reply(200);
        }
        if (method === "status") {
          const value = req.headers["x-dsh-sky-state"];
          if (!states.has(value)) return reply(400);
          if (task.mode === "unified") {
            if (
              !task.dialogue ||
              !["unified", "unifiedChoosing", "unifiedSharing"].includes(value)
            )
              return reply(409);
            if (
              value !== "unified" &&
              (!task.listening ||
                !task.dialogue.expectView() ||
                (value === "unifiedChoosing"
                  ? task.choosing || task.sharing
                  : !task.choosing))
            )
              return reply(409);
            await status(task, value);
            if (task.ended || job !== task) return reply(409);
            if (task.sharing && value === "unified") engine.clear();
            task.listening = true;
            task.choosing = value === "unifiedChoosing";
            task.sharing = value === "unifiedSharing";
            if (task.sharing) task.images = 0;
          } else if (value.startsWith("unified")) return reply(400);
          else if (task.mode === "controlMic") {
            const phases = ["listening", "transcribing", "controlling"];
            if (value !== phases[task.count]) return reply(409);
            await status(task, value);
            task.count++;
          } else {
            if (value === "controlling" || value === "operating")
              return reply(400);
            await status(task, value);
          }
          return reply(200);
        }
        if (method === "stop") {
          close();
          return reply(200);
        }
        if (task.mode === "unified" && method !== "finish") {
          if (
            !["voiceEdge", "voiceTurn", "voiceView", "voiceRelease"].includes(
              method,
            )
          )
            return reply(400);
          return await voicePacket(task, method, req, peer, reply);
        }
        // Only the native button can issue this job. Reserve it synchronously
        // before reading the body so two requests cannot race to submit it.
        if (method === "control") {
          if (task.mode !== "controlMic" || task.count !== 3 || task.submitted)
            return reply(409);
          task.submitted = true;
          const disconnect = () => {
            if (task === job) close();
          };
          peer.signal.addEventListener("abort", disconnect, { once: true });
          try {
            const body = await readRequest(req, 4096);
            if (task !== job || peer.signal.aborted) return reply(409);
            if (
              Object.keys(body).length !== 1 ||
              typeof body.text !== "string" ||
              !body.text.trim() ||
              body.text.length > 500
            )
              return reply(400);
            const answer = await operate(task, body.text);
            if (task !== job || peer.signal.aborted) return reply(409);
            return reply(200, { answer });
          } finally {
            peer.signal.removeEventListener("abort", disconnect);
          }
        }
        if (task.mode === "controlMic" && method !== "finish")
          return reply(400);
        // The desktop proxy can buffer HTTP replies. Pull only the unread
        // suffix for this job and turn. Late stop packets never cancel a new turn.
        if (method === "partial" || method === "interrupt") {
          if (task.mode !== "realtime") return reply(400);
          const { turn, offset } = await readRequest(req, 256);
          if (job !== task || peer.signal.aborted) return reply(409);
          if (!Number.isSafeInteger(turn) || turn < 1 || turn > 8)
            return reply(400);
          const op = task.busy;
          if (method === "interrupt") {
            if (turn > task.retired && (op || turn !== task.retired + 1))
              return reply(409);
            task.retired = Math.max(task.retired, turn);
            if (op?.turn === turn) {
              task.busy = null;
              op.ctl.abort();
              palette("caption", "");
            }
            return reply(200);
          }
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > 8192)
            return reply(400);
          return reply(200, {
            delta: op?.turn === turn ? op.preview.slice(offset) : "",
          });
        }
        if (!["finish", "ask"].includes(method)) return reply(400);
        const obj = await readRequest(
          req,
          task.visual && method === "ask" ? 13 * 1024 * 1024 : 24000,
        );
        if (task !== job || peer.signal.aborted) return reply(409);
        if (method === "finish") {
          if (
            !["draft", "error", "reply"].includes(obj.kind) ||
            (obj.text !== undefined &&
              (typeof obj.text !== "string" ||
                !obj.text.isWellFormed() ||
                obj.text.includes("\0"))) ||
            (obj.kind === "draft" &&
              (!obj.text?.trim() || obj.text.length > 2000))
          )
            return reply(400);
          done(task, obj.kind, obj.text || task.last);
          return reply(200);
        }
        const answer = await ask(task, obj);
        return reply(200, { answer });
      } catch (error) {
        return reply(422, { message: diagnostic(error) });
      }
    },
  };
  return {
    route,
    active: (id) =>
      job?.id === id && (job.visual || !!job.choosing || !!job.sharing),
    describe: (id) =>
      job?.id === id
        ? { realtime: job.mode === "realtime", voice: job.voice }
        : null,
    dispose() {
      if (closed) return;
      closed = true;
      close("suspend");
      worker?.off("message", receive);
      worker?.postMessage({ type: "dispose" });
    },
  };
}
export function installWake(ctx) {
  if (!isDesktop(process)) return;
  ctx.inject(["webServer"], (scope) => {
    scope.effect(() => {
      const worker = new Worker(new URL("./native.mjs", import.meta.url), {
        workerData: { anchor: process.argv[1] },
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      });
      const appGrants = createAppGrants(scope);
      const engine = createEngine(scope, {
        appGrants,
        resolveModel,
        parseLaunch,
        launch,
        infer,
      });
      const vision = createVision(
        () => resolveModel(scope),
        undefined,
        (id) => wake.active(id),
        (app) => checkTarget(scope, app),
        () => scope.get("agentDefaultModel")?.currentSelection(),
        (id) => wake.describe(id),
      );
      const wake = createWake(
        worker,
        engine,
        vision,
        (options) => runControl(scope, { ...options, appGrants }),
        prepareCuaMcp,
        createVoiceConsent(scope),
        appGrants,
        (text, signal) => isControlRequest(scope, text, signal),
        async (options) => {
          const results = await runPriceStudy(scope, options);
          await options.beforeAction?.(options.signal);
          return savePriceReport(
            scope.get("profileContext")?.dir,
            results,
            options.signal,
          );
        },
      );
      const unregister = [];
      function dispose() {
        for (const fn of unregister) fn();
        wake.dispose();
        vision.dispose();
      }
      try {
        unregister.push(scope.webServer.register(wake.route));
        unregister.push(scope.webServer.register(vision.route));
      } catch (error) {
        dispose();
        throw error;
      }
      return dispose;
    }, "DSH-Sky desktop background controller");
  });
}
