// Runs in the Harness renderer. Keep audio in memory until the user stops.
const sampleRate = 16000;
const threshold = 0.012;
const silent = "没听到声音，请再试一次。";
const tooLong = "录音过长，请缩短指令。";
const interrupted = "录音中断，请检查麦克风。";

function rms(samples) {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / samples.length);
}

// decodeAudioData resamples to the AudioContext rate. Downmix before encoding
// because the device's requested mono channel count is only a preference.
function wave(audio, maxSeconds) {
  if (audio.sampleRate !== sampleRate) throw Error("录音采样率不支持。");
  if (audio.length > maxSeconds * sampleRate) throw Error(tooLong);
  if (!audio.length || !audio.numberOfChannels) throw Error(silent);
  const mono = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const channel = audio.getChannelData(c);
    for (let i = 0; i < mono.length; i++)
      mono[i] += channel[i] / audio.numberOfChannels;
  }
  // Check the final recording too. A timer may miss a short command or
  // observe a loud input while the recorder itself delivers silence.
  let loud = 0;
  for (let i = 0; i < mono.length; i += 320) {
    if (rms(mono.subarray(i, i + 320)) >= threshold) loud++;
  }
  if (loud < 3) throw Error(silent);

  const bytes = new Uint8Array(44 + mono.length * 2);
  const view = new DataView(bytes.buffer);
  const label = (at, text) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  };
  label(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  label(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, mono.length * 2, true);
  for (let i = 0; i < mono.length; i++) {
    const value = Math.min(1, Math.max(-1, mono[i]));
    view.setInt16(
      44 + i * 2,
      Math.round(value * (value < 0 ? 32768 : 32767)),
      true,
    );
  }
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192)
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

async function captureVoice(
  { signal, onLevel, onReady, stop, handsFree = false, maxSeconds = 30 },
  browser = globalThis,
) {
  signal.throwIfAborted();
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0 || maxSeconds > 120)
    throw Error("录音时限无效。");
  const devices = browser.navigator?.mediaDevices;
  if (!devices?.getUserMedia || !browser.AudioContext || !browser.MediaRecorder)
    throw Error("当前窗口无法录音。");

  const result = Promise.withResolvers();
  const chunks = [];
  let stream, context, recorder, meter, deadline;
  let closed = false;
  let stopping = false;
  let heard = false;
  const lost = () => result.reject(Error(interrupted));
  function release() {
    clearInterval(meter);
    clearTimeout(deadline);
    for (const track of stream?.getTracks() ?? []) {
      track.removeEventListener("ended", lost);
      track.stop();
    }
    stream = undefined;
  }
  const abort = () => {
    result.reject(signal.reason);
    release();
  };

  function finish() {
    if (stopping || closed || signal.aborted) return;
    if (recorder?.state !== "recording") return result.reject(Error(silent));
    stopping = true;
    // stop() queues the final dataavailable event before the stop event.
    recorder.stop();
    release();
    deadline = setTimeout(lost, 5000);
  }

  async function encode() {
    if (!stopping) throw Error(interrupted);
    const data = new Blob(chunks, { type: recorder.mimeType });
    if (!data.size) throw Error(silent);
    const bytes = await data.arrayBuffer();
    signal.throwIfAborted();
    const audio = await context.decodeAudioData(bytes).catch(() => {
      throw Error("无法读取录音，请重试。");
    });
    signal.throwIfAborted();
    return wave(audio, maxSeconds);
  }

  async function start() {
    const input = await devices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
      video: false,
    });
    // Permission prompts can outlive a cancelled session.
    if (closed || signal.aborted) {
      for (const track of input.getTracks()) track.stop();
      return;
    }
    stream = input;
    const track = stream.getAudioTracks()[0];
    if (!track || track.readyState === "ended") return lost();
    track.addEventListener("ended", lost);
    context = new browser.AudioContext({ sampleRate });
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    context.createMediaStreamSource(stream).connect(analyser);
    // A suspended browser may defer resume even after granting access.
    deadline = setTimeout(lost, 5000);
    await context.resume();
    clearTimeout(deadline);
    if (closed || signal.aborted) return;

    recorder = new browser.MediaRecorder(stream);
    recorder.ondataavailable = ({ data }) => {
      if (data.size) chunks.push(data);
    };
    recorder.onerror = lost;
    recorder.onstop = () => encode().then(result.resolve, result.reject);
    recorder.start();
    deadline = setTimeout(
      () =>
        result.reject(
          heard
            ? Error(tooLong)
            : Object.assign(Error(silent), { code: "NO_SPEECH" }),
        ),
      maxSeconds * 1000,
    );
    const samples = new Float32Array(analyser.fftSize);
    let loud = 0;
    let quiet = 0;
    meter = setInterval(() => {
      try {
        analyser.getFloatTimeDomainData(samples);
        const level = rms(samples);
        onLevel?.(Math.min(1, level * 5));
        if (level >= threshold) {
          quiet = 0;
          if (++loud >= 3) heard = true;
        } else {
          loud = 0;
          if (handsFree && heard && ++quiet >= 32) finish();
        }
      } catch {
        lost();
      }
    }, 32);
    onReady?.();
  }

  signal.addEventListener("abort", abort, { once: true });
  try {
    start().catch((error) => {
      const message =
        error.name === "NotAllowedError"
          ? "请允许访问麦克风。"
          : error.name === "NotFoundError"
            ? "未找到麦克风。"
            : interrupted;
      result.reject(Error(message));
    });
    stop?.then(finish).catch(lost);
    return await result.promise;
  } finally {
    closed = true;
    signal.removeEventListener("abort", abort);
    release();
    if (recorder) {
      recorder.ondataavailable = recorder.onerror = recorder.onstop = null;
      if (recorder.state === "recording") recorder.stop();
    }
    chunks.length = 0;
    await context?.close();
  }
}

module.exports = { captureVoice };
