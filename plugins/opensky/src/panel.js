const settings = "@deepseek-ai/dsh-experimental-voice-input-bundle";
function makePlugin(React, ReactDOM, createBridge, captureVoice, css) {
  const {
    createElement: h,
    useRef,
    useState,
    useLayoutEffect,
    useEffect,
    useMemo,
    useSyncExternalStore,
  } = React;
  const icon = (shape, size = 18) =>
    h(
      "svg",
      {
        viewBox: "0 0 24 24",
        width: size,
        height: size,
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.85,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": true,
      },
      h("path", { d: shape }),
    );
  const wave =
    "M2 11v3m4-7v10m4-14v18m4-15v7m4-4v3m-3 3 6 2-2.5 1 2 3-1.5 1-2-3-1 2z";
  const mic =
    "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 11v1a7 7 0 0 0 14 0v-1M12 19v3";

  function apply(ctx) {
    const buttons = new Map();
    const command = "opensky.toggle";
    const catalog = ctx.shortcuts.catalog;
    ctx.effect(
      () =>
        ctx.shortcuts.register({
          id: command,
          label: () => "Opensky 电脑操作",
          aliases: ["Opensky", "语音操作"],
          defaults: {
            "desktop:windows": {
              code: "KeyL",
              modifiers: ["primary", "shift"],
            },
          },
          regions: ["page", "editable"],
          modals: [],
          resolve({ region, modal, source }) {
            if (
              modal !== null ||
              region === "terminal" ||
              source === "webview" ||
              source === "iframe"
            )
              return { status: "pass" };
            const targets = [...buttons].filter(
              ([button, id]) =>
                button.getClientRects().length &&
                ctx.sessions.retainInfo(id).getSnapshot().retainedBy.mainView >
                  0,
            );
            if (targets.length !== 1) return { status: "pass" };
            const [[button]] = targets;
            return { status: "handled", run: () => button.click() };
          },
        }),
      "Opensky: toggle the active conversation panel",
    );
    function Control({ sessionId, useSession, useAccess }) {
      const running = useSession((s) => s.running);
      const shortcut = useSyncExternalStore(
        catalog.subscribe,
        catalog.getSnapshot,
      ).find((entry) => entry.id === command);
      const canSend = useAccess("session/prompt");
      const canStop = useAccess("session/cancel");
      const bridge = useMemo(() => createBridge(ctx, sessionId), [sessionId]);
      const trigger = useRef(null);
      const draft = useRef(null);
      const work = useRef(null);
      const [opened, show] = useState(false);
      const [text, edit] = useState("");
      const [phase, setPhase] = useState("idle");
      const [provider, setProvider] = useState(null);
      const [speechInfo, setSpeechInfo] = useState("");
      const [desktopInfo, setDesktopInfo] = useState("");
      const [notice, report] = useState("");
      const [level, meter] = useState(0);
      const [direct, setDirect] = useState(false);
      const idle = phase === "idle";
      const recording = phase === "recording";

      function abort() {
        const active = work.current;
        work.current = null;
        active?.controller.abort();
      }
      function close() {
        abort();
        setPhase("idle");
        show(false);
        setDirect(false);
        setProvider(null);
        report("");
        meter(0);
      }
      useLayoutEffect(() => {
        close();
        edit("");
        const button = trigger.current;
        buttons.set(button, sessionId);
        return () => {
          buttons.delete(button);
          abort();
        };
      }, [bridge, sessionId]);

      // Only a visible control in the main session may respond. Opening
      // the panel checks readiness, but never starts audio capture.
      useEffect(() => {
        function key(e) {
          if (
            e.defaultPrevented ||
            e.repeat ||
            e.isComposing ||
            !trigger.current?.getClientRects().length
          )
            return;
          if (opened && e.key === "Escape" && !running) {
            e.preventDefault();
            close();
          }
        }
        function blur() {
          if (!work.current?.audio) return;
          abort();
          setPhase("idle");
          meter(0);
          report("窗口失去焦点，已取消本次语音。");
        }
        function hidden() {
          if (document.hidden) blur();
        }
        window.addEventListener("keydown", key);
        window.addEventListener("blur", blur);
        document.addEventListener("visibilitychange", hidden);
        return () => {
          window.removeEventListener("keydown", key);
          window.removeEventListener("blur", blur);
          document.removeEventListener("visibilitychange", hidden);
        };
      }, [opened, running]);

      useEffect(() => {
        if (!opened) return;
        const ctl = new AbortController();
        const { signal } = ctl;
        setSpeechInfo("正在检查语音输入…");
        setDesktopInfo("正在检查电脑操作…");
        bridge
          .voice(signal)
          .then((value) => {
            if (signal.aborted) return;
            setProvider(value);
            setSpeechInfo(
              value.cloud
                ? "云端转写 · 录音将发送至 DeepSeek，可能计费"
                : "本地转写 · 录音留在本机",
            );
          })
          .catch((error) => {
            if (!signal.aborted) setSpeechInfo(error.message);
          });
        bridge
          .desktop(signal)
          .then(() => {
            if (!signal.aborted) setDesktopInfo("");
          })
          .catch((error) => {
            if (!signal.aborted) setDesktopInfo(error.message);
          });
        draft.current?.focus();
        return () => ctl.abort();
      }, [bridge, opened]);

      function run(audio, operation) {
        if (work.current) return;
        const token = {
          audio,
          controller: new AbortController(),
          end: Promise.withResolvers(),
        };
        work.current = token;
        report("");
        operation(token, token.controller.signal)
          .catch((error) => {
            if (work.current === token)
              report(error.message || "操作失败，请检查 Harness 的连接状态。");
          })
          .finally(() => {
            if (work.current !== token) return;
            work.current = null;
            meter(0);
            setPhase("idle");
          });
      }
      async function send(value, signal) {
        if (canSend === false) throw Error("当前会话不允许发送指令。");
        setPhase("sending");
        await bridge.send(value, running ? "steer" : "queue", signal);
        signal.throwIfAborted();
        edit("");
        report(
          running
            ? "已提交引导，进度请看当前对话。"
            : "已提交，请在对话中查看进度和授权请求。",
        );
      }
      function listen() {
        if (recording) return work.current?.end.resolve();
        if (!provider || !idle) return;
        run(true, async (token, signal) => {
          setPhase("preparing");
          const now = await bridge.voice(signal);
          if (
            now.id !== provider.id ||
            now.cloud !== provider.cloud ||
            now.language !== provider.language
          )
            throw Error("语音设置已改变，请重新打开面板。");
          signal.throwIfAborted();
          const audio = await captureVoice({
            signal,
            handsFree: true,
            stop: token.end.promise,
            maxSeconds: now.maxSeconds,
            onLevel: (value) => {
              if (!signal.aborted) meter(value);
            },
            onReady: () => {
              if (!signal.aborted) setPhase("recording");
            },
          });
          signal.throwIfAborted();
          setPhase("transcribing");
          const spoken = await bridge.transcribe(audio, now, signal);
          signal.throwIfAborted();
          const next = text ? text.trimEnd() + " " + spoken : spoken;
          edit(next);
          // An existing draft never gets sent by an automatic end-of-speech.
          if (
            direct &&
            !text &&
            !running &&
            document.hasFocus() &&
            !document.hidden
          ) {
            token.audio = false;
            await send(next, signal);
          } else report("转写完成，可编辑后发送。");
        });
      }
      function stop() {
        if (work.current?.audio) {
          abort();
          setPhase("idle");
          meter(0);
          report("已取消录音或转写。");
          return;
        }
        if (!running || canStop === false) return;
        run(false, async (_, signal) => {
          setPhase("stopping");
          await bridge.cancel();
          if (!signal.aborted)
            report("已请求停止当前任务，已执行的操作不会撤销。");
        });
      }
      function navigate(kind) {
        const nav = ctx.get("pluginNavigation");
        if (!nav) return report("请在 Harness 侧栏打开插件设置。");
        close();
        if (kind === "voice") nav.openBundle(settings);
        else nav.openItem("ui-cua");
      }
      const action = () => run(false, (_, signal) => send(text, signal));
      const cannotSend =
        !idle || !text.trim() || !!desktopInfo || canSend === false;
      const stage = {
        preparing: "正在连接麦克风…",
        recording: "正在听，说完停顿即可",
        transcribing: "正在转写…",
        sending: "正在提交…",
        stopping: "正在停止…",
      };
      return h(
        React.Fragment,
        null,
        h("style", null, css),
        h(
          "button",
          {
            type: "button",
            ref: trigger,
            className: "osky-trigger",
            "aria-label": "Opensky 电脑操作",
            "aria-expanded": opened,
            "aria-keyshortcuts": shortcut?.aria,
            title: shortcut?.aria
              ? "Opensky 电脑操作 (" + shortcut.keys.join(" ") + ")"
              : "Opensky 电脑操作",
            onClick: () => (opened ? close() : show(true)),
          },
          icon(wave, 21),
        ),
        opened &&
          ReactDOM.createPortal(
            h(
              "section",
              {
                className: "osky-card",
                role: "region",
                "aria-label": "Opensky 电脑操作",
              },
              h(
                "header",
                null,
                h("span", { className: "osky-logo" }, icon(wave, 22)),
                h("strong", null, "Opensky"),
                h(
                  "span",
                  { className: "osky-tag" },
                  running ? "正在执行" : "当前会话",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "osky-close",
                    title: "收起面板，保留正在执行的任务",
                    "aria-label": "收起面板",
                    onClick: close,
                  },
                  icon("M6 6l12 12M6 18 18 6", 16),
                ),
              ),
              h("textarea", {
                ref: draft,
                rows: 2,
                maxLength: 2000,
                value: text,
                disabled: !idle,
                placeholder: running
                  ? "补充要求，例如「只修改标题」"
                  : "试试「在记事本里写下会议提纲」",
                "aria-label": "电脑操作指令",
                onChange: (e) => edit(e.target.value),
                onKeyDown: (e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    if (!cannotSend) action();
                  }
                },
              }),
              h(
                "div",
                { className: "osky-status", "aria-live": "polite" },
                stage[phase] ||
                  notice ||
                  desktopInfo ||
                  "只操作已授权的应用。请在对话中核对结果。",
              ),
              recording &&
                h("meter", {
                  min: 0,
                  max: 1,
                  value: level,
                  "aria-label": "录音音量",
                }),
              h(
                "div",
                { className: "osky-actions" },
                h(
                  "button",
                  {
                    type: "button",
                    className: "osky-voice",
                    disabled: !provider || (!idle && !recording),
                    onClick: listen,
                  },
                  icon(recording ? "M6 6h12v12H6z" : mic, 16),
                  recording ? "结束录音" : "说话",
                ),
                (work.current?.audio || running) &&
                  h(
                    "button",
                    {
                      type: "button",
                      className: "osky-stop",
                      disabled:
                        !work.current?.audio && (!idle || canStop === false),
                      onClick: stop,
                    },
                    work.current?.audio ? "取消录音" : "停止任务",
                  ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "osky-send",
                    disabled: cannotSend,
                    onClick: action,
                  },
                  running ? "中途引导" : "发送指令",
                  icon("M12 20V4m-7 7 7-7 7 7", 15),
                ),
              ),
              h(
                "footer",
                null,
                h(
                  "button",
                  {
                    type: "button",
                    title: "语音输入设置",
                    onClick: () => navigate("voice"),
                  },
                  speechInfo,
                ),
                h(
                  "button",
                  { type: "button", onClick: () => navigate("desktop") },
                  "电脑操作设置",
                ),
              ),
              !running &&
                provider &&
                h(
                  "label",
                  null,
                  h("input", {
                    type: "checkbox",
                    checked: direct,
                    disabled: !idle,
                    onChange: (e) => setDirect(e.target.checked),
                  }),
                  "空白指令说完即发送，收起后关闭",
                ),
            ),
            document.body,
          ),
      );
    }
    ctx.slots.inject("conversation.input.right", () =>
      ctx.slots.register(
        {
          name: "conversation.input.right",
          id: "opensky",
          order: 35,
        },
        Control,
      ),
    );
  }
  return {
    apply,
    inject: [
      "slots",
      "sessions",
      "remote",
      "remote.pluginInventory",
      "shortcuts",
    ],
  };
}
module.exports = { makePlugin };
