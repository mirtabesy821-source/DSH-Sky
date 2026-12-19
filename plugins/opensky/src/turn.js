const stopped = () => new DOMException("已停止等待或朗读。", "AbortError");
// SpeechSynthesis controls a shared queue. Never interrupt existing playback
// or use the device's default voice when a local Chinese voice is unavailable.
function readReply(text, signal, browser = globalThis, pause = 350) {
  return new Promise((resolve, reject) => {
    const missing = "未找到本机中文语音，请安装系统中文语音包或改用窗口解说。";
    const failure = "本机朗读失败，请检查系统语音设置。";
    let synth, Utterance;
    let utterance;
    let speaking = false;
    let finished = false;
    let timer;
    function finish(error, cancel = false) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      try {
        synth?.removeEventListener?.("voiceschanged", start);
        if (utterance) utterance.onend = utterance.onerror = null;
        // cancel() clears the entire queue. Leave a second queued voice alone.
        if (cancel && speaking && !(synth.speaking && synth.pending))
          synth.cancel();
      } catch {
        error = Error("未能正常停止本机朗读，请检查系统语音设置。");
      }
      if (error) reject(error);
      else resolve();
    }
    function abort() {
      finish(stopped(), true);
    }
    function start() {
      if (finished || utterance) return;
      try {
        if (synth.speaking || synth.pending || synth.paused)
          return finish(Error("已有语音正在播放，请稍后重试。"));
        const voices = synth.getVoices();
        if (!voices.length) return;
        const local = voices.filter(
          (v) => v.localService === true && /^zh(?:[-_]|$)/i.test(v.lang),
        );
        const voice =
          local.find((v) => /^zh[-_](CN|Hans)(?:[-_]|$)/i.test(v.lang)) ??
          local[0];
        if (!voice) return finish(Error(missing));
        clearTimeout(timer);
        const chars = Array.from(text.trim().slice(0, 722));
        const message =
          chars.length > 360
            ? chars.slice(0, 360).join("") + "。后续内容请查看文字。"
            : chars.join("");
        utterance = new Utterance(message);
        utterance.voice = voice;
        utterance.lang = voice.lang;
        utterance.onerror = () => finish(Error(failure));
        utterance.onend = () => {
          speaking = false;
          clearTimeout(timer);
          timer = setTimeout(() => finish(), pause);
        };
        timer = setTimeout(
          () => finish(Error("本机朗读超时，请检查语音设置。"), true),
          120000,
        );
        speaking = true;
        synth.speak(utterance);
      } catch {
        finish(Error(failure));
      }
    }
    if (signal?.aborted) return abort();
    if (typeof text !== "string" || !text.trim())
      return finish(Error("没有可朗读的文字。"));
    try {
      synth = browser.speechSynthesis;
      Utterance = browser.SpeechSynthesisUtterance;
      if (!synth || typeof Utterance !== "function")
        return finish(Error(missing));
      signal?.addEventListener("abort", abort, { once: true });
      synth.addEventListener?.("voiceschanged", start);
      timer = setTimeout(() => finish(Error(missing)), 2000);
      start();
    } catch {
      finish(Error(failure));
    }
  });
}

module.exports = { readReply };
