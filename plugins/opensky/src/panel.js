function makePlugin(
  React,
  ReactDOM,
  createBridge,
  captureVoice,
  {
    watchTurn,
    readReply,
    converse,
    connectWake,
    openView,
    observe,
    installPreferences,
  },
  css,
  preferencesCSS,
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
    const preferences = installPreferences(
      ctx,
      React,
      preferencesCSS,
      () => controls.get(target())?.voice() ?? null,
    );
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
      const prefs = useSyncExternalStore(
        preferences.subscribe,
        preferences.getSnapshot,
      );
      const { background, readOut, duplex, motion } = prefs;
      const direct = prefs.direct && prefs.directId === sessionId;
      const quick = prefs.quick?.sessionId === sessionId ? prefs.quick : null;
      const [camera, setCamera] = useState(false);
      const [visual, setVisual] = useState("");
      const confirmed = useRef(null);
      const [live, setLive] = useState(false);
      const [lastReply, setReply] = useState("");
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
        setCamera(false);
        setVisual("");
        setProvider(null);
        report("");
        meter(0);
      }
      useLayoutEffect(() => {
        close();
        edit("");
        setReply("");
        confirmed.current = null;
        setLine("");
        const button = trigger.current;
        buttons.set(button, sessionId);
        return () => {
          buttons.delete(button);
          if (
            preferences.getSnapshot().quick?.sessionId === sessionId ||
            preferences.getSnapshot().directId === sessionId
          )
            preferences.resetQuick();
          abort();
        };
      }, [bridge, sessionId]);
      useLayoutEffect(() => {
        const button = trigger.current;
        controls.set(button, {
          voice: () =>
            confirmed.current
              ? { sessionId, provider: confirmed.current }
              : null,
          open() {
            if (work.current?.live) return finishLive(true);
            if (work.current) return;
            show(true);
            if (quick && !camera) activate(Date.now());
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
        const previous = confirmed.current;
        confirmed.current = null;
        bridge
          .voice(signal)
          .then((value) => {
            if (signal.aborted) return;
            if (
              previous &&
              (previous.id !== value.id ||
                previous.language !== value.language ||
                previous.cloud !== value.cloud)
            ) {
              preferences.resetQuick();
              activate(0);
              report("转写服务已改变，请重新确认本次会话的发送和开麦偏好。");
            }
            setProvider(value);
            confirmed.current = value;
            setSpeechInfo(
              value.cloud ? "DeepSeek 云端转写 · 可能计费" : "本机转写",
            );
          })
          .catch((error) => {
            if (!signal.aborted) {
              preferences.resetQuick();
              setSpeechInfo(error.message);
            }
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
            token.controller.abort();
            if (continuous) setLive(false);
            meter(0);
            setPhase("idle");
          });
      }
      function beginLive(mode = "voice") {
        const sharing = mode !== "voice",
          auto = mode === "auto";
        if (
          (!auto && !provider) ||
          (sharing && (!ready || (!auto && !background))) ||
          !idle ||
          running ||
          (!auto && text) ||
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
        setVisual(sharing ? mode : "");
        run(
          !auto,
          async (token, signal) => {
            token.background = sharing || token.background;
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
            let expiry = setTimeout(() => {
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
            let view;
            const own = (turn) => {
              token.turn = turn;
            };
            try {
              if (sharing) {
                view = await openView({
                  sessionId,
                  bridge,
                  signal,
                  motion,
                  check,
                  stage: setPhase,
                  indicator: (value) => wake.status(value),
                  fail: (error) => {
                    if (work.current === token)
                      finishLive(false, error.message);
                  },
                });
                clearTimeout(expiry);
                signal.throwIfAborted();
                expiry = setTimeout(() => {
                  if (work.current === token)
                    finishLive(false, "共享已达 2 分钟，已自动停止。");
                }, 119000);
              }
              if (auto) {
                await observe({
                  view,
                  signal,
                  watch: watchTurn,
                  check,
                  own,
                  reply: setReply,
                  stage: setPhase,
                  topic: text.trim(),
                  speak: readOut ? readReply : undefined,
                });
                if (!signal.aborted)
                  report("已完成 8 轮画面解说，共享已停止。");
                return;
              }
              await converse({
                signal,
                bridge: view?.bridge ?? bridge,
                provider,
                watch: watchTurn,
                check,
                own,
                duplex: readOut && duplex,
                capture: (cancel, maxSeconds, heard, channel) =>
                  captureVoice({
                    signal: cancel,
                    handsFree: true,
                    maxSeconds,
                    onVoice: heard,
                    duplex: channel,
                    onLevel: (value) => {
                      if (cancel.aborted) return;
                      meter(value);
                    },
                  }),
                speak: readOut ? readReply : undefined,
                stage: (value) => {
                  token.submitting = value === "sending";
                  setPhase(value);
                  meter(0);
                },
                indicator: (value) => {
                  if (!token.indicator) return Promise.resolve();
                  if (value === "speaking" && duplex && readOut)
                    return wake.status(sharing ? "sharingDuplex" : "duplex");
                  return wake.status(
                    sharing
                      ? value === "listening"
                        ? "seeing"
                        : "sharing"
                      : value,
                  );
                },
                draft: (value) => {
                  if (value) setLine(value);
                  edit(value);
                },
                reply: (value) => setReply(value),
              });
              if (!signal.aborted) report("已结束连续对话。");
            } finally {
              view?.close();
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
            preferences.resetQuick();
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
      const action = () => run(false, (_, signal) => send(text, signal));
      const cannotSend = !idle || !!desktopInfo || canSend === false;
      const stage = {
        readback: "正在朗读最后一轮",
        listening: "正在听",
        working: visual ? "正在分析" : "正在执行",
        speaking:
          readOut && duplex && visual !== "auto"
            ? "边听边读 · 说话打断"
            : "正在朗读",
        preparing: "正在准备…",
        recording: "正在听 · 停顿结束",
        transcribing: "正在转写…",
        sending: "正在提交…",
        stopping: "正在停止…",
        analyzing: "正在解说",
        observing: "等待画面变化",
      };
      function button(label, path, onClick, disabled = false, style = "") {
        return h(
          "button",
          {
            type: "button",
            title: label,
            "aria-label": label,
            onClick,
            disabled,
            className: style,
          },
          icon(path, 18),
        );
      }
      function openSettings() {
        const shell = ctx.slots
          .entries?.("sidebar.settings")?.[0]
          ?.store?.create?.();
        if (!shell?.actions?.openSection)
          return report("请打开 Harness 系统设置 → Opensky。");
        close();
        shell.actions.openSection("opensky");
      }
      const endIcon = "M6 6h12v12H6z";
      const closeIcon = "M6 6l12 12M6 18 18 6";
      const status = idle ? notice || desktopInfo : stage[phase] || phase;
      const sharing = camera && !live && !running;
      const blocked = cannotSend || running;
      const info = sharing
        ? "确认后发至会话模型 · 图片留在会话 · 最多 8 轮，可能计费"
        : !live && quick
          ? "Ctrl + Alt + J 已设为开麦"
          : !live && direct
            ? "空白指令将自动发送"
            : null;
      const meterOn =
        recording ||
        phase === "listening" ||
        (phase === "speaking" && duplex && visual !== "auto");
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
                className: "osky-card" + (live ? " osky-active" : ""),
                role: "region",
                "aria-label": "Opensky 电脑操作",
              },
              h(
                "div",
                { className: "osky-row" },
                live
                  ? h(
                      "span",
                      { className: "osky-logo", title: "Opensky" },
                      icon(wave, 20),
                    )
                  : button(
                      "Opensky 设置",
                      wave,
                      openSettings,
                      !idle,
                      "osky-logo",
                    ),
                live
                  ? h(
                      React.Fragment,
                      null,
                      h(
                        "span",
                        { className: "osky-live-status", role: "status" },
                        status,
                      ),
                      meterOn &&
                        h("meter", {
                          min: 0,
                          max: 1,
                          value: level,
                          "aria-label": "录音音量",
                        }),
                      button(
                        visual ? "停止共享" : "结束对话",
                        endIcon,
                        () => finishLive(true),
                        false,
                        "osky-stop osky-end",
                      ),
                    )
                  : h(
                      React.Fragment,
                      null,
                      h("textarea", {
                        ref: draft,
                        rows: 1,
                        maxLength: 2000,
                        value: text,
                        disabled: !idle,
                        placeholder: sharing
                          ? "想关注什么？可留空"
                          : running
                            ? "补充要求…"
                            : "让 Opensky 做什么？",
                        "aria-label": "电脑操作指令",
                        onChange: (e) => edit(e.target.value),
                        onKeyDown: (e) => {
                          if (
                            e.key === "Enter" &&
                            !e.shiftKey &&
                            !e.nativeEvent.isComposing
                          ) {
                            e.preventDefault();
                            if (!cannotSend && !sharing && text.trim())
                              action();
                          }
                        },
                      }),
                      ready &&
                        !running &&
                        button(
                          sharing ? "返回电脑操作" : "共享窗口",
                          "M3 5h18v12H3zM8 21h8m-4-4v4",
                          () => {
                            setCamera(!camera);
                            report("");
                            draft.current?.focus();
                          },
                          !idle,
                          sharing ? "osky-enabled" : "",
                        ),
                      !sharing &&
                        button(
                          recording ? "结束录音" : "说话",
                          recording ? endIcon : mic,
                          listen,
                          !provider || (!idle && !recording),
                          recording ? "osky-stop" : "osky-voice",
                        ),
                      (work.current?.audio || running) &&
                        button(
                          work.current?.audio ? "取消录音" : "停止任务",
                          endIcon,
                          stop,
                          !work.current?.audio && (!idle || canStop === false),
                          "osky-stop",
                        ),
                      !sharing &&
                        (text || running
                          ? button(
                              running ? "中途引导" : "发送指令",
                              "M12 20V4m-7 7 7-7 7 7",
                              action,
                              cannotSend || !text.trim(),
                              "osky-send",
                            )
                          : button(
                              "开始连续对话",
                              "M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4",
                              () => beginLive(),
                              blocked || !provider,
                              "osky-live",
                            )),
                      button("收起面板", closeIcon, close, false, "osky-close"),
                    ),
              ),
              sharing &&
                h(
                  "div",
                  { className: "osky-share" },
                  h(
                    "button",
                    {
                      type: "button",
                      onClick: () => beginLive("auto"),
                      disabled: blocked,
                    },
                    "连续解说",
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      onClick: () => beginLive("chat"),
                      disabled: blocked || !provider || !!text || !background,
                    },
                    "边看边聊",
                  ),
                  h(
                    "span",
                    null,
                    !background
                      ? "语音需开启跨应用继续听"
                      : text
                        ? "边看边聊需清空草稿"
                        : "4 秒切换窗口 · 只读",
                  ),
                ),
              !live &&
                h(
                  "div",
                  { className: "osky-status", "aria-live": "polite" },
                  meterOn &&
                    h("meter", {
                      min: 0,
                      max: 1,
                      value: level,
                      "aria-label": "录音音量",
                    }),
                  status && h("span", { className: "osky-message" }, status),
                  !status && info && h("span", null, info),
                  h(
                    "span",
                    { title: "在系统设置 → Opensky 中调整" },
                    speechInfo,
                  ),
                  !sharing &&
                    !status &&
                    !info &&
                    h(
                      "span",
                      null,
                      ready
                        ? "Ctrl + Alt + J"
                        : native === "conflict"
                          ? "全局键已占用"
                          : "仅窗口内可用",
                    ),
                ),
              live &&
                (line || lastReply) &&
                h(
                  "div",
                  { className: "osky-caption", title: lastReply || line },
                  phase === "sending" ? line : lastReply || line,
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
