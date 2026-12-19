// One toolbar control belongs to one retained session generation. Never look
// up a *different* session after waiting for the microphone or a remote RPC.
const missingVoice = "请在插件页启用「语音输入」，再重新打开面板。";
const changed = "当前会话已切换或关闭，请重新打开面板。";
const selectMode =
  "请新建会话并选择「标准模式」。调度、聊天和 PTC 模式暂不支持。";
const unavailable = "请在插件页启用「自动电脑操作」，然后重试。";
const guide =
  "【Opensky 电脑操作】仅用内置电脑操作工具观察和操作目标应用，按需读取 computer-use 技能。先确认当前窗口，再操作并检查结果。不要改用终端或文件工具。遇到歧义、付款、删除或对外发送，先停下来询问。";

function createBridge(ctx, sessionId) {
  const binding = ctx.sessions.binding(sessionId);
  const session = binding?.session;
  function current(signal) {
    signal?.throwIfAborted();
    const state = session?.getSnapshot();
    const retained = ctx.sessions
      .retainInfo(sessionId)
      .getSnapshot().retainedBy;
    if (
      !binding ||
      ctx.sessions.binding(sessionId) !== binding ||
      !(retained.mainView > 0) ||
      state?.sessionId !== sessionId ||
      state.removed ||
      state.subagent ||
      state.openState !== "open"
    )
      throw Error(changed);
    return state;
  }

  async function desktop(signal) {
    current(signal);
    const inventory = await ctx.remote.pluginInventory.list();
    current(signal);
    if (
      !inventory.ok ||
      !inventory.value.entries.some(
        (e) =>
          e.enabled &&
          e.fiberPhase === "active" &&
          e.moduleName === "@deepseek-ai/dsh-cua-windows",
      )
    )
      throw Error(unavailable);
    const listed =
      ctx.sessions.list.getSnapshot().byId[sessionId]?.projectionValues
        ?.agentPreset;
    let preset = listed;
    if (!preset) {
      const presets = ctx.get("remote.agentPresets");
      if (!presets) throw Error(selectMode);
      const result = await presets.composed(sessionId);
      current(signal);
      if (!result.ok) throw Error(selectMode);
      preset = result.value;
    }
    if (!["standard", "minimal", "cordis"].includes(preset))
      throw Error(selectMode);
  }

  async function send(input, mode, signal, watch, beforeSubmit, active) {
    const text = input.trim();
    if (
      !text ||
      text.length > 2000 ||
      /[\u0000\u202a-\u202e\u2066-\u2069]/u.test(text)
    )
      throw Error("请输入 1 至 2000 个字符的清晰指令。");
    if (mode !== "queue" && mode !== "steer") throw Error("请选择发送方式。");
    await desktop(signal);
    const state = current(signal);
    const queue = session.projections.faceOf("inbox").getSnapshot();
    if (
      state.running !== (mode === "steer") ||
      state.pendingSubmissions.length ||
      state.awaitingFirstTurn ||
      queue?.["next-turn"]?.length ||
      queue?.["next-step"]?.some((m) => m.source?.kind === "user")
    )
      throw Error("会话状态已变化或还有排队指令，请核对后重试。");
    const prompt = guide + "\n" + text;
    if (
      watch &&
      (!binding.eventSource?.subscribe ||
        !binding.eventSource.getSnapshot ||
        !session.subscribe)
    )
      throw Error("当前会话无法跟踪回复，未发送指令。");
    beforeSubmit?.();
    current(signal);
    // Automatic steering is bound to an admitted turn. This tag can only
    // add tool restrictions on the host. It grants nothing.
    let prefix = "opensky:";
    if (mode === "steer" && (watch || active)) {
      const turn = active?.turnNumber?.();
      if (!Number.isSafeInteger(turn) || turn < 0 || !active.owns())
        throw Error("原任务已变化，未发送插话，请核对当前对话。");
      prefix += "steer:" + turn + ":";
    }
    const requestId = prefix + crypto.randomUUID();
    const tracker = watch?.(binding, requestId, signal, active, current);
    try {
      const result = await session.prompt(
        [{ type: "text", text: prompt }],
        mode,
        signal,
        requestId,
      );
      if (!result.ok || !result.value?.accepted)
        throw Error("Harness 未确认接收，请检查当前对话后再试。");
      return tracker;
    } catch (error) {
      tracker?.dispose();
      throw error;
    }
  }

  async function cancel() {
    if (!current().running) throw Error("当前没有正在执行的任务。");
    const result = await session.cancel();
    if (!result.ok || !result.value?.accepted)
      throw Error("未能确认停止，请检查当前会话。");
  }

  async function voice(signal) {
    current(signal);
    // The voice bundle contributes its namespace after startup and may be
    // disabled independently. Cordis requires get() for optional services.
    const speech = ctx.get("remote.speech");
    if (!speech) throw Error(missingVoice);
    const result = await speech.catalog();
    current(signal);
    if (!result.ok) throw Error("无法读取语音设置，请检查 Harness 连接。");
    const { providers, selection, maxAudioBytes, maxDurationSeconds } =
      result.value;
    const provider = providers.find((p) => p.id === selection.providerId);
    if (
      !provider ||
      !["host-local", "cloud"].includes(provider.location) ||
      !["standby", "ready", "waking"].includes(provider.preparation.phase)
    )
      throw Error("识别器未就绪，请在「语音输入」中登录或准备本地模型。");
    if (!(maxAudioBytes > 0 && maxDurationSeconds > 0))
      throw Error("语音服务没有提供有效的录音限制。");
    return {
      id: provider.id,
      cloud: provider.location === "cloud",
      language: selection.language,
      maxAudioBytes,
      maxSeconds: Math.min(30, maxDurationSeconds),
    };
  }

  async function transcribe(audioBase64, selected, signal) {
    const latest = await voice(signal);
    if (
      latest.id !== selected.id ||
      latest.cloud !== selected.cloud ||
      latest.language !== selected.language
    )
      throw Error("语音设置已改变，录音未发送。请重新录音。");
    if (
      !audioBase64 ||
      audioBase64.length > 4 * Math.ceil(latest.maxAudioBytes / 3) ||
      (audioBase64.length / 4) * 3 -
        (audioBase64.endsWith("==") ? 2 : audioBase64.endsWith("=") ? 1 : 0) >
        latest.maxAudioBytes
    )
      throw Error("录音为空或超过语音服务限制。");
    current(signal);
    const speech = ctx.get("remote.speech");
    if (!speech) throw Error(missingVoice);
    const result = await speech.transcribe(
      {
        audioBase64,
        providerId: selected.id,
        language: selected.language,
      },
      signal,
    );
    current(signal);
    if (!result.ok) throw Error("转写失败，请检查语音输入插件和模型状态。");
    const text = result.value.text.trim();
    if (!text) throw Error("没有听清，请重试。");
    return text;
  }
  return { current, desktop, send, cancel, voice, transcribe };
}
module.exports = { createBridge };
