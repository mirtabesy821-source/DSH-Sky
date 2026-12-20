const missingVoice = "请在插件页启用「语音输入」，再重新打开 DSH-Sky。";
// Only expose known categories. Provider messages and diagnostic reasons may
// include private details and must not become captions or commands.
const failures = {
  "sign-in-required": "转写需要登录，请重新登录 DeepSeek。",
  "api-key-invalid": "转写密钥无效，请检查语音输入设置。",
  "quota-exceeded": "转写额度不足，请检查账户额度。",
  "invalid-audio": "转写服务未接受这段录音，请重新说一句。",
  "service-unavailable": "转写服务不可用，请检查网络和语音设置。",
  certificate: "转写连接证书校验失败，请检查网络或代理。",
  "rate-limited": "转写请求过于频繁，请稍后重试。",
  "service-error": "转写服务出错，请稍后重试。",
  timeout: "转写超时，请检查网络。",
  offline: "无法连接语音服务，请检查 Harness 连接。",
  empty: "没有听清，请重试。",
  unknown: "转写失败，服务未提供具体原因。请重说。",
};
function category(error) {
  if (error?.name === "TimeoutError") return "timeout";
  if (error?.code === "speech/invalid-audio") return "invalid-audio";
  if (error?.code === "gateway/internal") return "offline";
  if (error?.code !== "speech/transcription-failed") return "unknown";
  const { code, reason } = error.details ?? {};
  // DSH groups certificate failures with other connection errors.
  // Inspect the local diagnostic only to choose a fixed display category.
  if (
    code === "service-unavailable" &&
    typeof reason === "string" &&
    /self[-_ ]signed[_ ]cert|unable to verify (?:the )?first certificate|unable to get local issuer certificate|certificate has expired|cert_has_expired/i.test(
      reason.slice(0, 512),
    )
  )
    return "certificate";
  return typeof code === "string" && Object.hasOwn(failures, code)
    ? code
    : "unknown";
}
function cooldown(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}
// DSH reports transport failures before it receives HTTP headers as
// service-unavailable. This can recover on the next request.
const transient = new Set([
  "timeout",
  "rate-limited",
  "service-error",
  "service-unavailable",
  "certificate",
  "offline",
]);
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

  async function attempt(audioBase64, selected, signal) {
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
    let result;
    try {
      result = await speech.transcribe(
        {
          audioBase64,
          providerId: selected.id,
          language: selected.language,
        },
        signal,
      );
      current(signal);
    } catch (error) {
      current(signal);
      return { code: category(error) };
    }
    if (result?.ok !== true) return { code: category(result?.error) };
    if (typeof result.value?.text !== "string") return { code: "unknown" };
    const text = result.value.text.trim();
    return text ? { text } : { code: "empty" };
  }

  // Retry only recognition. Each upload rechecks the provider and its limits.
  // The caller keeps ownership of the action and the microphone.
  async function transcribe(audioBase64, selected, signal, continuous) {
    const retrySignal = continuous?.retrySignal;
    const guarded = retrySignal
      ? AbortSignal.any([signal, retrySignal])
      : signal;
    try {
      for (let retries = 0; ; retries++) {
        const { text, code } = await attempt(
          audioBase64,
          selected,
          retries ? guarded : signal,
        );
        if (text) {
          if (retries) await continuous.notice?.("clear", 0, continuous.turn);
          current(signal);
          return text;
        }
        if (!continuous) throw Error(failures[code]);
        if (retrySignal?.aborted) return null;
        if (retries === 2 || !transient.has(code)) {
          await continuous.notice?.(code, 0, continuous.turn);
          return null;
        }
        await continuous.notice?.(code, retries + 1, continuous.turn);
        const delay = code === "rate-limited" ? [1500, 3000] : [400, 1200];
        await cooldown(delay[retries], guarded);
      }
    } catch (error) {
      if (
        retrySignal?.aborted &&
        !signal.aborted &&
        error === retrySignal.reason
      )
        return null;
      throw error;
    }
  }

  return { voice, transcribe };
}
module.exports = { createSpeech };
