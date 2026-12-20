// The microphone supplies one goal. While the host acts, microphone packets
// go only to a fresh local Rust speech detector, never to the recognizer.
function createControlVoice({ openStreamAudio, stopPhrase }) {
  return async function controlVoice({
    provider,
    signal,
    check,
    indicator,
    onLevel,
    verifyVoice,
    capture,
    transcribe,
    createMedia,
    interrupt,
    submit,
  }) {
    await indicator("listening");
    const clip = await capture(signal, provider.maxSeconds);
    await indicator("transcribing");
    await verifyVoice();
    const text = await transcribe(clip, provider, signal);
    await verifyVoice();
    if (typeof text !== "string" || !text.trim())
      throw Error("没有听清，请重新说出任务。");
    if (text.length > 500) throw Error("电脑操作任务请缩短到 500 个字符以内。");
    if (!text.isWellFormed() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text))
      throw Error("语音任务包含控制字符，请重新说明。");
    if (stopPhrase(text)) return "已停止。";

    const media = await createMedia();
    let stream;
    try {
      await indicator("controlling");
      stream = await openStreamAudio({
        signal,
        onLevel,
        onAudio(frame) {
          if (signal.aborted) return;
          check();
          if (media.detect(frame, false) === 1) interrupt();
        },
        onError: interrupt,
      });
      await verifyVoice();
      const result = await submit(text.trim());
      check();
      if (typeof result?.answer !== "string" || !result.answer.trim())
        throw Error("电脑操作没有返回结果，请检查目标应用。");
      return result.answer;
    } finally {
      try {
        await stream?.close();
      } finally {
        media.close();
      }
    }
  };
}
module.exports = { createControlVoice };
