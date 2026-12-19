const missingVoice = "请在插件页启用「语音输入」，再重新打开 DSH-Sky。";
function createSpeech(ctx) {
  const current = (signal) => signal?.throwIfAborted();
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

  return { voice, transcribe };
}
module.exports = { createSpeech };
