const settings = "@deepseek-ai/dsh-experimental-voice-input-bundle";
function makePlugin(
  React,
  ReactDOM,
  createBridge,
  captureVoice,
  { watchTurn, readReply, converse, connectWake },
  css,
) {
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
    const controls = new Map();
    function target() {
      const targets = [...buttons].filter(
        ([button, id]) =>
          button.getClientRects().length &&
          ctx.sessions.retainInfo(id).getSnapshot().retainedBy.mainView > 0,
      );
      return targets.length === 1 ? targets[0][0] : null;
    }
    const wake = connectWake((action) => {
      if (action === "wake") {
        if (!document.querySelector('[aria-modal="true"][role="dialog"]'))
          controls.get(target())?.open();
      } else {
        for (const control of controls.values()) control.stop(action);
      }
    });
    ctx.effect(
      () => wake.dispose,
      "Opensky: authenticated desktop shortcut events",
    );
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
            const button = target();
            if (!button) return { status: "pass" };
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
      const [live, setLive] = useState(false);
      const [lastReply, setReply] = useState("");
      const [readOut, setReadOut] = useState(false);
      const [background, setBackground] = useState(true);
      const [quick, setQuick] = useState(null);
      const [activation, activate] = useState(0);
      const [line, setLine] = useState("");
      const native = useSyncExternalStore(wake.subscribe, wake.getSnapshot);
      const ready = native === "ready";
      const access = useRef(canSend);
      access.current = canSend;
      const idle = phase === "idle";
      const recording = phase === "recording";

      function abort() {
        const active = work.current;
        work.current = null;
        active?.controller.abort();
        if (active?.indicator)
          void wake
            .status("idle")
            .catch(() => report("浮条连接已断开，请检查 Harness。"));
      }
      function finishLive(interrupt, reason = "已结束连续对话。") {
        const current = work.current;
        if (!current?.live) return;
        const cancel = interrupt && canStop !== false && current.turn?.stop();
        const uncertain = current.submitting;
        abort();
        setLive(false);
        setPhase("idle");
        meter(0);
        report(reason);
        if (cancel)
          void cancel.then(
            () =>
              report(
                uncertain
                  ? "语音已停止，提交结果未确认，请核对会话队列。"
                  : "已结束连续对话并请求停止当前任务。",
              ),
            (error) => report(error.message),
          );
        else if (uncertain)
          report("语音已停止，提交结果未确认，请核对会话队列。");
        else if (interrupt && running)
          report("已停止语音。请在对话中核对正在执行的任务。");
      }
      function close() {
        abort();
        setLive(false);
        activate(0);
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
        setReply("");
        setQuick(null);
        setLine("");
        setReadOut(false);
        setBackground(true);
        const button = trigger.current;
        buttons.set(button, sessionId);
        return () => {
          buttons.delete(button);
          abort();
        };
      }, [bridge, sessionId]);
      useLayoutEffect(() => {
        const button = trigger.current;
        controls.set(button, {
          open() {
            if (work.current?.live) return finishLive(true);
            if (work.current) return;
            show(true);
            if (quick) activate(Date.now());
            else draft.current?.focus();
          },
          stop(action) {
            if (!work.current?.live) return;
            finishLive(
              action === "stop",
              action === "stop"
                ? "已结束连续对话。"
                : "连接中断或电脑已锁定，已停止收音。",
            );
          },
        });
        return () => {
          controls.delete(button);
        };
      });

      // Only a visible control in the main session may respond. Opening
      // the panel checks readiness, but never starts audio capture.
      useEffect(() => {
        let lastEscape = 0;
        function key(e) {
          if (
            e.defaultPrevented ||
            e.repeat ||
            e.isComposing ||
            !trigger.current?.getClientRects().length
          )
            return;
          if (opened && e.key === "Escape" && work.current?.live) {
            e.preventDefault();
            if (Date.now() - lastEscape < 750) finishLive(true);
            lastEscape = Date.now();
          } else if (opened && e.key === "Escape" && !running) {
            e.preventDefault();
            close();
          }
        }
        function blur() {
          if (work.current?.live) {
            if (!work.current.background)
              finishLive(false, "已离开 Harness，连续对话已停止。");
            return;
          }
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
      }, [opened, running, canStop]);

      useEffect(() => {
        if (!opened) return;
        const ctl = new AbortController();
        const { signal } = ctl;
        setSpeechInfo("正在检查语音输入…");
        setDesktopInfo("正在检查电脑操作…");
        setProvider(null);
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

      function run(audio, operation, continuous = false) {
        if (work.current) return;
        const token = {
          audio,
          live: continuous,
          indicator: continuous && ready,
          background: continuous && ready && background,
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
            if (token.indicator)
              void wake
                .status("idle")
                .catch(() => report("浮条连接已断开，请检查 Harness。"));
            work.current = null;
            if (continuous) setLive(false);
            meter(0);
            setPhase("idle");
          });
      }
      function beginLive() {
        if (
          !provider ||
          !idle ||
          running ||
          text ||
          desktopInfo ||
          canSend === false ||
          work.current
        )
          return;
        activate(0);
        setLive(true);
        setPhase("preparing");
        setReply("");
        setLine("");
        setDirect(false);
        run(
          true,
          async (token, signal) => {
            function check() {
              if (access.current === false)
                throw Error("当前会话不允许发送指令。");
              if (
                !token.background &&
                (document.hidden || !document.hasFocus())
              )
                throw Error("已离开 Harness，连续对话已停止。");
              if (token.indicator && wake.getSnapshot() !== "ready")
                throw Error("快捷键服务未就绪，已停止连续对话。");
            }
            // Use an independent expiry so a missing permission reply or host
            // response cannot leave an unattended session running forever.
            const expiry = setTimeout(() => {
              if (work.current === token)
                finishLive(false, "连续对话已达 10 分钟，请重新开启。");
            }, 600000);
            const health = setInterval(() => {
              if (work.current !== token) return;
              try {
                check();
                bridge.current(signal);
              } catch (error) {
                finishLive(false, error.message);
              }
            }, 750);
            const clear = () => {
              clearInterval(health);
              clearTimeout(expiry);
            };
            signal.addEventListener("abort", clear, { once: true });
            try {
              await converse({
                signal,
                bridge,
                provider,
                watch: watchTurn,
                check,
                own: (turn) => {
                  token.turn = turn;
                },
                capture: (cancel, maxSeconds, heard) =>
                  captureVoice({
                    signal: cancel,
                    handsFree: true,
                    maxSeconds,
                    onLevel: (value) => {
                      if (cancel.aborted) return;
                      if (value >= 0.06) heard();
                      meter(value);
                    },
                  }),
                speak: readOut ? readReply : undefined,
                stage: (value) => {
                  token.submitting = value === "sending";
                  setPhase(value);
                  meter(0);
                },
                indicator: (value) =>
                  token.indicator ? wake.status(value) : Promise.resolve(),
                draft: (value) => {
                  if (value) setLine(value);
                  edit(value);
                },
                reply: (value) => setReply(value),
              });
              if (!signal.aborted) report("已结束连续对话。");
            } finally {
              clear();
              signal.removeEventListener("abort", clear);
            }
          },
          true,
        );
      }
      // Quick start is scoped to this mounted conversation and the confirmed
      // recognizer. A service restart or an ordinary panel open cannot arm it.
      useEffect(() => {
        if (!activation || !opened || !quick) return;
        function accept() {
          if (Date.now() - activation > 4500) {
            activate(0);
            return;
          }
          if (
            !provider ||
            desktopInfo ||
            !document.hasFocus() ||
            document.hidden
          )
            return;
          activate(0);
          if (
            !ready ||
            provider.id !== quick.id ||
            provider.cloud !== quick.cloud ||
            provider.language !== quick.language
          ) {
            setQuick(null);
            report("语音设置已改变，请重新确认快捷启动。");
            return;
          }
          beginLive();
        }
        const timer = setInterval(accept, 150);
        return () => clearInterval(timer);
      }, [
        activation,
        opened,
        quick,
        provider,
        desktopInfo,
        ready,
        idle,
        running,
        text,
        canSend,
      ]);
      async function send(value, signal, beforeSubmit) {
        if (canSend === false) throw Error("当前会话不允许发送指令。");
        setPhase("sending");
        await bridge.send(
          value,
          running ? "steer" : "queue",
          signal,
          undefined,
          beforeSubmit,
        );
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
            await send(next, signal, () => {
              if (
                document.hidden ||
                !document.hasFocus() ||
                access.current === false
              )
                throw Error("已离开当前窗口或权限改变，转写文字留在草稿中。");
            });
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
        listening: "正在听 · 说完停顿即可发送",
        working: "正在执行 · 请留意对话中的授权请求",
        speaking: "正在本机朗读回复…",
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
                  live ? "连续对话中" : running ? "正在执行" : "当前会话",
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
              live &&
                h(
                  "div",
                  { className: "osky-turn", "aria-live": "polite" },
                  line && h("div", null, h("b", null, "你"), line),
                  lastReply &&
                    h(
                      "div",
                      null,
                      h("b", null, "回复"),
                      lastReply.slice(0, 600),
                    ),
                  !line &&
                    !lastReply &&
                    "试试说「打开记事本」。说「结束对话」即可停止。",
                ),
              !live &&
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
              (recording || phase === "listening") &&
                h("meter", {
                  min: 0,
                  max: 1,
                  value: level,
                  "aria-label": "录音音量",
                }),
              live
                ? h(
                    "div",
                    { className: "osky-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "osky-stop osky-end",
                        onClick: () => finishLive(true),
                      },
                      "结束对话",
                    ),
                    h(
                      "span",
                      { className: "osky-hint" },
                      ready
                        ? "Ctrl + Alt + J 或连按两次 Esc"
                        : "在窗口里连按两次 Esc",
                    ),
                  )
                : h(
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
                            !work.current?.audio &&
                            (!idle || canStop === false),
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
              !live &&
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
              !live &&
                provider &&
                !running &&
                h(
                  "div",
                  { className: "osky-continuous" },
                  h(
                    "div",
                    { className: "osky-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "osky-live",
                        disabled:
                          !idle || !!text || !!desktopInfo || canSend === false,
                        onClick: beginLive,
                      },
                      "开始连续对话",
                    ),
                    h(
                      "span",
                      { className: "osky-hint" },
                      text ? "请先处理草稿" : "逐句自动发送，可在执行中插话",
                    ),
                  ),
                  h(
                    "div",
                    { className: "osky-options" },
                    ready &&
                      h(
                        "label",
                        null,
                        h("input", {
                          type: "checkbox",
                          checked: background,
                          disabled: !idle,
                          onChange: (e) => {
                            setBackground(e.target.checked);
                            setQuick(null);
                          },
                        }),
                        "跨应用继续听",
                      ),
                    h(
                      "label",
                      null,
                      h("input", {
                        type: "checkbox",
                        checked: readOut,
                        disabled: !idle,
                        onChange: (e) => setReadOut(e.target.checked),
                      }),
                      "本机中文朗读",
                    ),
                    ready &&
                      h(
                        "label",
                        null,
                        h("input", {
                          type: "checkbox",
                          checked: !!quick,
                          disabled: !idle,
                          onChange: (e) =>
                            setQuick(e.target.checked ? provider : null),
                        }),
                        "本会话按全局键直接开麦",
                      ),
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
                    disabled: live,
                    onClick: () => navigate("voice"),
                  },
                  speechInfo,
                ),
                h(
                  "button",
                  {
                    type: "button",
                    disabled: live,
                    onClick: () => navigate("desktop"),
                  },
                  "电脑操作设置",
                ),
              ),
              !live &&
                h(
                  "div",
                  { className: "osky-key" },
                  ready
                    ? quick
                      ? "Ctrl + Alt + J 直接开始连续对话"
                      : "Ctrl + Alt + J 全局唤起面板"
                    : native === "starting"
                      ? "正在连接桌面快捷键…"
                      : native === "conflict"
                        ? "全局键已被占用 · 仅限窗口内使用"
                        : "全局键不可用 · 仅限窗口内使用",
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
