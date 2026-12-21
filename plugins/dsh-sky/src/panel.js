// Map a room-noise floor near -46 dBFS to rest, leaving headroom for loud
// speech. Only this five-bit reading crosses the local desktop bridge.
function meterLevel(rms) {
  if (!Number.isFinite(rms) || rms <= 0.005) return 0;
  return Math.min(31, Math.round((31 * Math.log(rms / 0.005)) / Math.log(50)));
}

function createLevelSender(wake, event, signal, now = () => performance.now()) {
  let last = -Infinity,
    previous = 0,
    peak = 0,
    busy = false,
    warned = false;
  async function send(level) {
    busy = true;
    try {
      await wake.post("level", event, { level: String(level), signal });
    } catch {
      if (!signal.aborted && !warned) {
        warned = true;
        console.warn("DSH-Sky: microphone level display unavailable.");
      }
    } finally {
      busy = false;
    }
  }
  return (rms) => {
    if (signal.aborted || busy) return;
    const time = now();
    // Coalesce short peaks. A slow bridge must not build a queue, hold up
    // the audio callback or replay old motion after the channel recovers.
    if (time - last > 260) peak = 0;
    peak = Math.max(peak, meterLevel(rms));
    if (time - last < 80) return;
    const next = peak;
    peak = 0;
    if (next === previous && (!next || time - last < 160)) return;
    last = time;
    previous = next;
    void send(next);
  };
}

// No chat controller or chat state. One renderer supplies the microphone,
// speech synthesis and JPEG encoder even when no conversation is mounted.
function makePlugin(
  React,
  {
    createSpeech,
    captureVoice,
    readReply,
    converse,
    connectWake,
    openView,
    installPreferences,
    createMedia,
    controlVoice,
    unifiedAudio,
    runUnified,
    realtime,
    askRealtime,
  },
  css,
  preferencesCSS,
) {
  function apply(ctx) {
    const speech = createSpeech(ctx);
    const controlJobs = new Set();
    let current,
      gesture,
      voiceEntry,
      paletteId,
      provider,
      runtimeId,
      lookup,
      closed = false;
    function stopForSettings() {
      gesture = voiceEntry = paletteId = undefined;
      lookup?.abort();
      current?.abort();
    }
    const preferences = installPreferences(
      ctx,
      React,
      preferencesCSS,
      () => (provider ? { runtimeId, provider } : null),
      async () => {
        stopForSettings();
        await wake.post("revoke");
      },
      async (id) => {
        stopForSettings();
        return (await wake.post("revokeApp", {}, { data: { id } })).apps;
      },
      async (mode) => {
        stopForSettings();
        return (await wake.post("setControlMode", {}, { data: { mode } }))
          .controlMode;
      },
    );
    const wake = connectWake(
      (event) => {
        if (closed) return;
        if (["stop", "suspend", "open"].includes(event.action)) {
          current?.abort();
          current = null;
          lookup?.abort();
          paletteId = voiceEntry = undefined;
          controlJobs.clear();
          if (event.action === "open") void ready(event);
          if (event.action === "suspend") gesture = undefined;
          return;
        }
        if (current) return;
        if (event.action === "controlMic" || event.action === "unified") {
          // Only a fresh job for a palette with a known speech service may start capture.
          if (
            !paletteId ||
            event.id !== paletteId ||
            (event.action === "unified" && event.id !== voiceEntry) ||
            typeof event.job !== "string" ||
            !event.job ||
            controlJobs.has(event.job)
          )
            return;
          controlJobs.add(event.job);
          if (event.action === "unified") voiceEntry = undefined;
        } else if (!["mic", "live", "chat", "realtime"].includes(event.action))
          return;
        void run(event);
      },
      globalThis,
      (value) => preferences.setConsent(value),
      (apps) => preferences.setApps(apps),
      (mode) => preferences.setControlMode(mode),
    );
    function same(a, b) {
      return (
        a &&
        b &&
        a.id === b.id &&
        a.language === b.language &&
        a.cloud === b.cloud
      );
    }
    async function ready(event) {
      const ctl = (lookup = new AbortController());
      // A proxy /open request alone carries no right to start listening.
      const intent =
        gesture && event.intent === gesture.id && Date.now() <= gesture.until
          ? gesture.id
          : undefined;
      gesture = undefined;
      let next;
      try {
        next = await speech.voice(ctl.signal);
      } catch {
        // Voice is optional. Keep keyboard access available without a recognizer.
        if (ctl.signal.aborted) return;
      }
      if (ctl.signal.aborted) return;
      if (!same(next, provider)) {
        preferences.resetQuick();
        runtimeId = event.id;
      }
      provider = next;
      paletteId = provider && event.id;
      const prefs = preferences.getSnapshot();
      const mode =
        prefs.mode === "unified" && !prefs.background ? "blocked" : prefs.mode;
      if (
        mode === "unified" &&
        (event.hotkey === true || event.restart === true || intent)
      )
        voiceEntry = paletteId;
      try {
        await wake.post("ready", event, {
          voice: !provider ? "off" : provider.cloud ? "cloud" : "local",
          provider: provider?.id,
          language: provider?.language,
          intent,
          mode,
          signal: ctl.signal,
        });
      } catch {
        if (!ctl.signal.aborted)
          console.warn("DSH-Sky: voice controls unavailable.");
      }
    }
    async function run(event) {
      const ctl = (current = new AbortController()),
        signal = ctl.signal;
      const onLevel = createLevelSender(wake, event, signal);
      const capture = (clipSignal, maxSeconds, onVoice, duplex) =>
        captureVoice({
          signal: clipSignal,
          maxSeconds,
          handsFree: true,
          onVoice,
          duplex,
          onLevel,
        });
      const prefs = preferences.getSnapshot();
      const continuous = event.action === "realtime";
      const control = event.action === "controlMic";
      const unified = event.action === "unified";
      const visual = continuous || event.action === "chat";
      let view,
        media,
        expiry,
        unsubscribe,
        draft = "",
        last = "",
        problem,
        stopping = false;
      const interrupt = () => {
        if (stopping || signal.aborted) return;
        stopping = true;
        // Dispatch the independent stop request before aborting a held POST.
        void wake
          .post("stop", event)
          .catch(() =>
            console.warn("DSH-Sky: could not confirm the control stop."),
          );
        ctl.abort();
      };
      const cancel = (message) => {
        if (!signal.aborted) {
          problem = message;
          ctl.abort();
        }
      };
      const check = () => {
        signal.throwIfAborted();
        if (!prefs.background && !document.hasFocus())
          throw Error(
            "请将 Harness 切到前台，或在 DSH-Sky 设置里开启「跨应用继续听」。",
          );
      };
      const blur = () =>
        control ? interrupt() : cancel("主窗口已失去焦点，收音已停止。");
      const indicator = async (phase) => {
        check();
        const duplex =
          phase === "speaking" &&
          prefs.duplex &&
          prefs.readOut &&
          event.action !== "mic";
        const state =
          phase === "realtime"
            ? "realtime"
            : visual && phase !== "choosing"
              ? duplex
                ? "sharingDuplex"
                : phase === "listening"
                  ? "seeing"
                  : "sharing"
              : duplex
                ? "duplex"
                : phase === "readback"
                  ? "speaking"
                  : phase;
        await wake.post("status", event, { state, signal });
        check();
      };
      function reply(text) {
        last = text;
      }
      const bridge = {
        ...speech,
        async ask(text, cancel, extra, onDelta) {
          check();
          if (continuous)
            return askRealtime(
              (method, opts) => wake.post(method, event, opts),
              { text, ...extra },
              cancel,
              onDelta,
            );
          const result = await wake.post("ask", event, {
            data: { text, ...extra },
            signal: cancel,
          });
          check();
          return result.answer;
        },
      };
      async function verifyVoice() {
        check();
        if (!same(provider, await speech.voice(signal))) {
          preferences.resetQuick();
          throw Error("转写设置已改变，请重新打开浮窗。");
        }
        check();
      }
      let result;
      try {
        check();
        if (unified && !prefs.background)
          throw Error("请先在 DSH-Sky 设置开启「跨应用继续听」。");
        if (unified && prefs.mode !== "unified")
          throw Error("默认入口已更改，请重新唤起 DSH-Sky。");
        if (!prefs.background) globalThis.addEventListener("blur", blur);
        else if (control || unified)
          unsubscribe = preferences.subscribe(() => {
            const current = preferences.getSnapshot();
            if (
              !current.background ||
              (unified && prefs.readOut && !current.readOut)
            )
              interrupt();
          });
        await verifyVoice();
        if (continuous || unified) {
          if (provider.cloud && provider.id !== "deepseek-asr")
            throw Error("实时模式仅支持 DeepSeek 转写或本地转写。");
          media = await createMedia();
          check();
        }
        if (visual) {
          view = await openView({
            job: event.job,
            media,
            signal,
            bridge,
            indicator,
            check,
            motion: prefs.motion,
            fail: (error) => cancel(error.message),
          });
          expiry = setTimeout(
            () => cancel("已到两分钟，窗口共享已结束。"),
            119000,
          );
        }
        const options = {
          signal,
          onLevel,
          async notice(code, attempt, turn = 0) {
            if (signal.aborted) return;
            try {
              await wake.post("voiceNotice", event, {
                data: { code, attempt, turn },
                signal,
              });
            } catch {
              if (!signal.aborted)
                console.warn("DSH-Sky: transcription notice unavailable.");
            }
          },
          check,
          indicator,
          reply,
          speak: prefs.readOut ? readReply : null,
        };
        if (unified) {
          expiry = setTimeout(
            () => cancel("语音操控已达十分钟，已停止。"),
            600000,
          );
          await runUnified({
            ...options,
            job: event.job,
            unifiedAudio,
            media,
            provider,
            verifyVoice,
            openView,
            motion: prefs.motion,
            readOut: prefs.readOut,
            transcribe: speech.transcribe,
            post: (method, opts) => wake.post(method, event, opts),
            fail: (error) => cancel(error.message),
          });
        } else if (continuous) {
          if (!same(provider, await speech.voice(signal)))
            throw Error("转写设置已改变，请重新确认。");
          check();
          await realtime({ ...options, view, media, provider });
        } else if (control) {
          last = await controlVoice({
            signal,
            onLevel,
            check,
            indicator,
            verifyVoice,
            capture,
            provider,
            createMedia,
            interrupt,
            transcribe: speech.transcribe,
            submit: (text) =>
              wake.post("control", event, { data: { text }, signal }),
          });
        } else if (event.action === "mic") {
          await indicator("listening");
          const clip = await capture(signal, provider.maxSeconds);
          await indicator("transcribing");
          draft = await speech.transcribe(clip, provider, signal);
          check();
          if (draft.length > 2000)
            throw Error("转写结果超过 2000 个字符，请缩短说明。");
          if (prefs.direct && prefs.directId === runtimeId) {
            await indicator("working");
            last = await bridge.ask(draft, signal);
            draft = "";
          }
        } else {
          await converse({
            ...options,
            provider,
            bridge: view?.bridge ?? bridge,
            capture,
            duplex: prefs.duplex,
            draft: (text) => {
              draft = text;
            },
          });
        }
        check();
        result = draft
          ? { kind: "draft", text: draft }
          : { kind: "reply", text: last || "已结束。" };
      } catch (error) {
        if (!signal.aborted || problem) {
          const message = problem || error?.message;
          result = {
            kind: "error",
            text:
              typeof message === "string" && /^[\u3400-\u9fff]/u.test(message)
                ? message
                : "后台操作失败，请检查服务和设备。",
          };
        }
      } finally {
        clearTimeout(expiry);
        unsubscribe?.();
        if (!prefs.background) globalThis.removeEventListener("blur", blur);
        view?.close();
        media?.close();
        ctl.abort();
        if (current === ctl) current = null;
        if (!closed && !stopping) {
          try {
            await wake.post(result ? "finish" : "stop", event, {
              data: result,
            });
          } catch {
            if (result)
              console.warn(
                "DSH-Sky: desktop operation already closed or unavailable.",
              );
          }
        }
      }
    }
    ctx.effect(
      () => () => {
        closed = true;
        lookup?.abort();
        current?.abort();
        wake.dispose();
      },
      "DSH-Sky desktop media",
    );
    function Control() {
      const [error, setError] = React.useState("");
      return React.createElement(
        "button",
        {
          className: "dsh-sky-wake",
          type: "button",
          "aria-label": "打开 DSH-Sky",
          title: error || "DSH-Sky · Ctrl + Alt + J",
          onClick: (event) => {
            if (!event.isTrusted) return;
            setError("");
            const intent = globalThis.crypto.randomUUID();
            gesture = { id: intent, until: Date.now() + 8000 };
            wake.post("open", {}, { intent }).catch((e) => {
              if (gesture?.id === intent) gesture = undefined;
              setError(e.message);
            });
          },
        },
        React.createElement("style", null, css),
        React.createElement(
          "svg",
          {
            viewBox: "0 0 24 24",
            width: 18,
            height: 18,
            stroke: "currentColor",
            strokeWidth: 1.85,
            strokeLinecap: "round",
            "aria-hidden": true,
          },
          React.createElement("path", {
            d: "M2 10v4m5-8v12m5-16v20m5-15v10m5-7v4",
          }),
        ),
        error && React.createElement("span", { role: "alert" }, error),
      );
    }
    ctx.slots.inject("conversation.input.right", () =>
      ctx.slots.register(
        { name: "conversation.input.right", id: "dsh-sky", order: 35 },
        Control,
      ),
    );
  }
  return { apply, inject: ["slots", "remote"] };
}
module.exports = { makePlugin, meterLevel, createLevelSender };
