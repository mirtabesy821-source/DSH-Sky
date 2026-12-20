// This graph captures only. System speech synthesis is independent, and
// microphone samples are never routed back to the speakers.
const disconnected = "实时录音中断，请检查麦克风后重试。";
const echo = "无法确认麦克风已启用回声消除，请检查音频设备。";
const unavailable = "当前窗口无法实时录音。";
const overloaded = "无法及时处理音频，已停止实时录音。";

function pcm16(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.min(1, Math.max(-1, samples[i]));
    view.setInt16(i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  }
  return bytes;
}

// Meter the same PCM16LE packet as the detector without copying the samples.
function packetLevel(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let energy = 0;
  for (let i = 0; i < bytes.byteLength; i += 2) {
    const sample = view.getInt16(i, true);
    energy += sample * sample;
  }
  return Math.sqrt(energy / (bytes.byteLength / 2)) / 32768;
}

// Serialized verbatim into an in-memory worklet module. No supplied text or
// network address can enter this module.
function install(encode) {
  class Input extends AudioWorkletProcessor {
    constructor() {
      super();
      this.block = new Float32Array(512);
      this.offset = 0;
      this.pending = 0;
      this.port.onmessage = () => {
        this.pending--;
      };
    }
    process(inputs, outputs) {
      for (const channel of outputs[0]) channel.fill(0);
      const input = inputs[0][0];
      if (!input) return true;
      for (let i = 0; i < input.length; i++) {
        this.block[this.offset++] = input[i];
        if (this.offset !== 512) continue;
        this.offset = 0;
        // Do not build an unbounded queue of stale voice commands if the
        // UI stalls. Eight unacknowledged 32ms packets are the hard limit.
        if (this.pending >= 8) {
          this.port.postMessage({ overflow: true });
          return false;
        }
        this.pending++;
        const bytes = encode(this.block);
        this.port.postMessage({ bytes, at: currentTime }, [bytes.buffer]);
      }
      return true;
    }
  }
  registerProcessor("dsh-sky-pcm", Input);
}

// onAudio accepts one 32 ms mono PCM16LE packet synchronously. A false
// return is backpressure: stop rather than deliver a partial command.
// Startup errors reject openStreamAudio. Runtime errors go to onError.
async function openStreamAudio(
  { signal, onAudio, onError, onLevel },
  browser = globalThis,
) {
  signal.throwIfAborted();
  const devices = browser.navigator?.mediaDevices;
  if (
    !devices?.getUserMedia ||
    !browser.AudioContext ||
    typeof onAudio !== "function" ||
    typeof onError !== "function"
  )
    throw Error(unavailable);
  const ready = Promise.withResolvers();
  let stream, track, context, source, node, timer, url;
  let opened = false,
    closed = false,
    closing;
  function revoke() {
    if (!url) return;
    browser.URL.revokeObjectURL(url);
    url = undefined;
  }
  function finish(error) {
    if (closed) return closing;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    track?.removeEventListener("ended", lost);
    context?.removeEventListener?.("statechange", checkContext);
    for (const input of stream?.getTracks() ?? []) input.stop();
    revoke();
    if (node) {
      if (node.port) {
        node.onprocessorerror =
          node.port.onmessage =
          node.port.onmessageerror =
            null;
        node.port.close();
      } else node.onaudioprocess = null;
      node.disconnect();
    }
    source?.disconnect();
    closing = Promise.resolve(
      context?.state === "closed" ? undefined : context?.close(),
    ).catch(() => {
      if (!error && !signal.aborted) onError(Error("无法正常关闭录音设备。"));
    });
    if (!opened) ready.reject(error ?? signal.reason);
    else if (error && !signal.aborted) onError(error);
    return closing;
  }
  const close = () => finish();
  const abort = () => finish(signal.reason);
  const lost = () => finish(Error(disconnected));
  function checkContext() {
    if (context.state === "closed") lost();
  }
  // Silence produces regular zero-valued frames. Only a stalled device,
  // suspended audio graph or a muted track should trip this timer.
  function heartbeat() {
    clearTimeout(timer);
    timer = setTimeout(lost, 5000);
  }
  function receive(bytes) {
    if (closed) return;
    if (track.readyState === "ended" || track.enabled === false) return lost();
    let accepted;
    try {
      if (track.muted) {
        onLevel?.(0);
        return;
      }
      if (!(bytes instanceof Uint8Array) || bytes.length !== 1024)
        return lost();
      heartbeat();
      const level = onLevel && packetLevel(bytes);
      accepted = onAudio(bytes);
      if (!closed && accepted !== false) onLevel?.(level);
    } catch {
      return finish(Error("音频处理失败，已停止实时录音。"));
    }
    if (accepted === false) finish(Error(overloaded));
  }
  function legacy() {
    if (!context.createScriptProcessor) return finish(Error(unavailable));
    node = context.createScriptProcessor(512, 1, 1);
    node.onaudioprocess = ({ inputBuffer, outputBuffer, playbackTime }) => {
      if (closed) return;
      if (context.currentTime - playbackTime > 0.256)
        return finish(Error(overloaded));
      let bytes;
      try {
        outputBuffer.getChannelData(0).fill(0);
        bytes = pcm16(inputBuffer.getChannelData(0));
      } catch {
        return lost();
      }
      receive(bytes);
    };
  }
  async function attach() {
    if (
      !context.audioWorklet?.addModule ||
      !browser.AudioWorkletNode ||
      !browser.Blob ||
      !browser.URL?.createObjectURL
    )
      return legacy();
    const body = "(" + install.toString() + ")(" + pcm16.toString() + ");";
    const module = new browser.Blob([body], { type: "text/javascript" });
    url = browser.URL.createObjectURL(module);
    try {
      await context.audioWorklet.addModule(url, { credentials: "omit" });
    } catch (error) {
      if (closed) return;
      if (
        !["NotSupportedError", "SecurityError", "AbortError"].includes(
          error.name,
        )
      )
        throw error;
      // Some desktop policies disable blob modules. Use the same local
      // capture graph without modifying CSP or changing the recognizer.
      browser.console?.warn(
        "DSH-Sky: using ScriptProcessor for local PCM capture.",
      );
      return legacy();
    } finally {
      revoke();
    }
    if (closed) return;
    node = new browser.AudioWorkletNode(context, "dsh-sky-pcm", {
      channelCount: 1,
      channelCountMode: "explicit",
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    node.onprocessorerror = node.port.onmessageerror = lost;
    node.port.onmessage = ({ data }) => {
      if (closed) return;
      if (data?.overflow || context.currentTime - data?.at > 0.256)
        return finish(Error(overloaded));
      receive(data?.bytes);
      if (!closed) node.port.postMessage(1);
    };
  }
  async function start() {
    const grant = await devices.getUserMedia({
      video: false,
      audio: {
        channelCount: 1,
        autoGainControl: false,
        noiseSuppression: true,
        echoCancellation: { exact: true },
      },
    });
    // OS permission prompts can resolve long after the user pressed Stop.
    if (closed) {
      for (const input of grant.getTracks()) input.stop();
      return;
    }
    stream = grant;
    track = stream.getAudioTracks()[0];
    if (!track || track.readyState === "ended") return lost();
    const settings = track.getSettings?.();
    if (![true, "all"].includes(settings?.echoCancellation))
      return finish(Error(echo));
    if (settings.autoGainControl === true)
      return finish(Error("请关闭麦克风的自动增益后重试。"));
    track.addEventListener("ended", lost);
    heartbeat();
    context = new browser.AudioContext({
      sampleRate: 16000,
      latencyHint: "interactive",
    });
    context.addEventListener?.("statechange", checkContext);
    if (context.sampleRate !== 16000)
      return finish(Error("麦克风无法按 16 kHz 采样。"));
    await context.resume();
    if (closed) return;
    source = context.createMediaStreamSource(stream);
    await attach();
    if (closed) return;
    source.connect(node);
    node.connect(context.destination);
    opened = true;
    ready.resolve({ close });
  }
  signal.addEventListener("abort", abort, { once: true });
  start().catch((error) => {
    const message =
      error.name === "NotAllowedError"
        ? "请允许 Harness 使用麦克风。"
        : error.name === "NotFoundError"
          ? "未找到麦克风。"
          : error.name === "OverconstrainedError"
            ? echo
            : disconnected;
    finish(Error(message));
  });
  return ready.promise;
}
module.exports = { openStreamAudio };
