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
    observe,
    installPreferences,
    createMedia,
    realtime,
    askRealtime,
  },
  css,
  preferencesCSS,
) {
  function apply(ctx) {
    const speech = createSpeech(ctx);
    const capture = (signal, maxSeconds, onVoice, duplex) =>
      captureVoice({ signal, maxSeconds, handsFree: true, onVoice, duplex });
    let current,
      provider,
      runtimeId,
      lookup,
      closed = false;
    const preferences = installPreferences(ctx, React, preferencesCSS, () =>
      provider ? { runtimeId, provider } : null,
    );
    const wake = connectWake((event) => {
      if (closed) return;
      if (["stop", "suspend", "open"].includes(event.action)) {
        current?.abort();
        current = null;
        lookup?.abort();
        if (event.action === "open") void ready(event);
        return;
      }
      if (
        ["mic", "live", "share", "chat", "realtime"].includes(event.action) &&
        !current
      )
        void run(event);
    });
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
      const prefs = preferences.getSnapshot();
      try {
        await wake.post("ready", event, {
          voice: !provider ? "off" : provider.cloud ? "cloud" : "local",
          quick:
            provider &&
            prefs.quick?.runtimeId === runtimeId &&
            same(prefs.quick, provider) &&
            (prefs.background || document.hasFocus())
              ? "1"
              : "0",
          signal: ctl.signal,
        });
      } catch {
        if (!ctl.signal.aborted)
          console.warn("Opensky: voice controls unavailable.");
      }
    }
    async function run(event) {
      const ctl = (current = new AbortController()),
        signal = ctl.signal;
      const prefs = preferences.getSnapshot();
      const continuous = event.action === "realtime";
      const visual =
          continuous || event.action === "share" || event.action === "chat",
        audio = event.action !== "share";
      let view,
        media,
        expiry,
        draft = "",
        last = "",
        problem;
      const cancel = (message) => {
        if (!signal.aborted) {
          problem = message;
          ctl.abort();
        }
      };
      const check = () => {
        signal.throwIfAborted();
        if (audio && !prefs.background && !document.hasFocus())
          throw Error(
            "请将 Harness 切到前台，或在 Opensky 设置里开启「跨应用继续听」。",
          );
      };
      const blur = () => cancel("主窗口已失去焦点，收音已停止。");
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
      let result;
      try {
        check();
        if (audio && !prefs.background)
          globalThis.addEventListener("blur", blur);
        if (audio && !same(provider, await speech.voice(signal))) {
          preferences.resetQuick();
          throw Error("转写设置已改变，请重新打开浮窗。");
        }
        check();
        if (continuous) {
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
          check,
          indicator,
          reply,
          speak: prefs.readOut ? readReply : null,
        };
        if (continuous) {
          if (!same(provider, await speech.voice(signal)))
            throw Error("转写设置已改变，请重新确认。");
          check();
          await realtime({ ...options, view, media, provider });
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
        } else if (event.action === "share") {
          await observe({ ...options, view, topic: event.topic });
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
        if (audio && !prefs.background)
          globalThis.removeEventListener("blur", blur);
        view?.close();
        media?.close();
        ctl.abort();
        if (current === ctl) current = null;
        if (!closed) {
          try {
            await wake.post(result ? "finish" : "stop", event, {
              data: result,
            });
          } catch {
            if (result)
              console.warn(
                "Opensky: desktop operation already closed or unavailable.",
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
      "Opensky desktop media",
    );
    function Control() {
      const [error, setError] = React.useState("");
      return React.createElement(
        "button",
        {
          className: "osky-wake",
          type: "button",
          "aria-label": "打开 Opensky",
          title: error || "Opensky · Ctrl + Alt + J",
          onClick: () => {
            setError("");
            wake.post("open").catch((e) => setError(e.message));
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
        { name: "conversation.input.right", id: "opensky", order: 35 },
        Control,
      ),
    );
  }
  return { apply, inject: ["slots", "remote"] };
}
module.exports = { makePlugin };
