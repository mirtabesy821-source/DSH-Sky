// A new Wasm instance for each share. This runs entirely inside the DSH
// renderer. It cannot open devices, send frames or call out to the host.
async function createMedia(encoded) {
  let media;
  try {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    const { instance } = await WebAssembly.instantiate(bytes, {});
    media = instance.exports;
    if (
      !media.memory ||
      !media.detect ||
      !media.motion ||
      !media.audio_ptr ||
      !media.rgba_ptr
    )
      throw Error();
  } catch {
    throw Error("无法加载本地音视频模块，请检查插件安装和桌面版本。");
  }
  const pcm = new Uint8Array(media.memory.buffer, media.audio_ptr(), 1024);
  const pixels = new Uint8Array(
    media.memory.buffer,
    media.rgba_ptr(),
    1280 * 1280 * 4,
  );
  let closed = false;
  return {
    detect(frame, playing) {
      if (closed || !(frame instanceof Uint8Array) || frame.byteLength !== 1024)
        throw Error("收音片段不完整。");
      pcm.set(frame);
      return media.detect(playing ? 1 : 0);
    },
    motion(w, h, rgba) {
      if (
        closed ||
        !Number.isInteger(w) ||
        !Number.isInteger(h) ||
        w < 1 ||
        h < 1 ||
        w > 1280 ||
        h > 1280 ||
        rgba.length !== 4 * w * h
      )
        throw Error("窗口图像无效。");
      pixels.set(rgba);
      return media.motion(w, h);
    },
    close() {
      closed = true;
      pcm.fill(0);
      pixels.fill(0);
      media = null;
    },
  };
}
module.exports = { createMedia };
