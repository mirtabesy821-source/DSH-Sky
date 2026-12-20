import path from "node:path";

// The desktop host is Windows x64. These are the public COM interfaces from
// dwrite.h, dwrite_1.h and d2d1.h. IIDs below are in Windows byte order.
const writeId = Buffer.from("5aee59b838d85b4ba2e81adc7d93db48", "hex");
const layout1Id = Buffer.from("22d86490a7805c46a986df65f78b8feb", "hex");
const factoryId = Buffer.from("47221506506f5a469245118bfd3b6007", "hex");

function check(result) {
  if (result < 0)
    throw Error(
      "Desktop text rendering failed (0x" + (result >>> 0).toString(16) + ").",
    );
}
function acquire(create, ...args) {
  const out = [null];
  check(create(...args, out));
  if (!out[0]) throw Error("Missing text rendering interface.");
  return out[0];
}
function methods(koffi) {
  const pointer = "void *",
    hr = "int32_t",
    uint = "uint32_t",
    f = "float";
  const out = koffi.out(koffi.pointer(pointer));
  const point = koffi.struct({ x: f, y: f });
  const range = koffi.struct({ startPosition: uint, length: uint });
  const method = (index, returns, ...args) => {
    const signature = koffi.proto("__stdcall", null, returns ?? "void", [
      pointer,
      ...args,
    ]);
    return (self, ...values) => {
      const table = koffi.decode(self, pointer);
      return koffi.call(
        koffi.decode(table, index * 8, pointer),
        signature,
        self,
        ...values,
      );
    };
  };
  return {
    query: method(0, hr, pointer, out),
    release: method(2, uint),
    // IDWriteFactory, IDWriteTextFormat and IDWriteTextLayout[1].
    format: method(15, hr, "str16", pointer, uint, uint, uint, f, "str16", out),
    layout: method(18, hr, "str16", uint, pointer, f, f, out),
    align: method(3, hr, uint),
    paragraph: method(4, hr, uint),
    wrap: method(5, hr, uint),
    metrics: method(60, hr, koffi.out(koffi.pointer("void"))),
    spacing: method(69, hr, f, f, f, range),
    // ID2D1Factory, ID2D1RenderTarget and ID2D1DCRenderTarget.
    target: method(16, hr, pointer, out),
    brush: method(8, hr, pointer, pointer, out),
    paint: method(28, null, point, pointer, pointer, uint),
    antialias: method(34, null, uint),
    clear: method(47, null, pointer),
    begin: method(48, null),
    end: method(49, hr, pointer, pointer),
    bind: method(57, hr, "uintptr_t", pointer),
  };
}

// One private factory pair per hotkey worker. Only font formats are reused,
// never a transcript, prompt, text layout or bitmap containing user content.
export function createTextRenderer(koffi, systemDirectory, win) {
  const com = methods(koffi);
  const write = koffi
    .load(path.join(systemDirectory, "dwrite.dll"))
    .func(
      "int32_t __stdcall DWriteCreateFactory(uint32_t,const void *,_Out_ void **)",
    );
  const d2d = koffi
    .load(path.join(systemDirectory, "d2d1.dll"))
    .func(
      "int32_t __stdcall D2D1CreateFactory(uint32_t,const void *,const void *,_Out_ void **)",
    );
  // Koffi keeps each DLL loaded through its exported function. The raw COM
  // pointers below cannot keep the DLLs alive across idle worker GC cycles.
  const libraryOwners = [write, d2d];
  const gdi = koffi.load(path.join(systemDirectory, "gdi32.dll"));
  const readBitmap = gdi.func(
    "int __stdcall GetDIBits(uintptr_t,uintptr_t,uint32_t,uint32_t,_Out_ void *,_Inout_ void *,uint32_t)",
  );
  let factory,
    graphics,
    closed = false;
  const formats = new Map();
  function dispose() {
    if (closed) return;
    closed = true;
    for (const face of formats.values()) com.release(face);
    formats.clear();
    if (graphics) com.release(graphics);
    if (factory) com.release(factory);
    libraryOwners.length = 0;
  }
  try {
    factory = acquire(write, 0, writeId);
    graphics = acquire(d2d, 0, factoryId, null);
  } catch (error) {
    dispose();
    throw error;
  }
  function face(size, bold) {
    const key = size + "/" + Number(bold);
    if (formats.has(key)) return formats.get(key);
    if (formats.size >= 32) {
      const oldest = formats.keys().next().value;
      com.release(formats.get(oldest));
      formats.delete(oldest);
    }
    const value = acquire(
      com.format,
      factory,
      "Microsoft YaHei UI",
      null,
      bold ? 600 : 400,
      0,
      5,
      size,
      "zh-CN",
    );
    formats.set(key, value);
    return value;
  }
  function layout(text, size, bold, spacing, scale, w, h, center, callback) {
    if (
      closed ||
      typeof text !== "string" ||
      !text.length ||
      !(size > 0 && scale > 0 && spacing >= 0 && w > 0 && h > 0)
    )
      throw Error("Invalid text layout.");
    const item = acquire(
      com.layout,
      factory,
      text,
      text.length,
      face(size * scale, bold),
      w,
      h,
    );
    try {
      check(com.wrap(item, 1)); // NO_WRAP. Pagination uses the same layout metrics.
      check(com.paragraph(item, 2)); // DWRITE_PARAGRAPH_ALIGNMENT_CENTER
      if (center) check(com.align(item, 2));
      if (spacing) {
        const extended = acquire(com.query, item, layout1Id);
        const half = (spacing * scale) / 2;
        try {
          check(
            com.spacing(extended, half, half, 0, {
              startPosition: 0,
              length: text.length,
            }),
          );
        } finally {
          com.release(extended);
        }
      }
      return callback(item);
    } finally {
      com.release(item);
    }
  }
  function measure(text, size, bold, spacing, scale) {
    if (text === "") return 0;
    return layout(
      text,
      size,
      bold,
      spacing,
      scale,
      65536,
      1024,
      false,
      (item) => {
        const metrics = Buffer.alloc(36); // DWRITE_TEXT_METRICS
        check(com.metrics(item, metrics));
        return metrics.readFloatLE(12); // widthIncludingTrailingWhitespace
      },
    );
  }
  function raster(dc, w, h, labels, scale, factor) {
    const props = Buffer.alloc(28);
    props.writeUInt32LE(1); // software target, no graphics device dependency
    props.writeUInt32LE(87, 4); // DXGI_FORMAT_B8G8R8A8_UNORM
    props.writeUInt32LE(3, 8); // IGNORE alpha on the opaque coverage surface
    props.writeFloatLE(96 * factor, 12);
    props.writeFloatLE(96 * factor, 16);
    const target = acquire(com.target, graphics, props);
    let brush;
    try {
      check(com.bind(target, dc, new Int32Array([0, 0, w, h])));
      // Subpixel RGB rendering would leave colored fringes on a layered window.
      com.antialias(target, 2); // D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE
      brush = acquire(com.brush, target, new Float32Array([0, 0, 0, 1]), null);
      com.begin(target);
      try {
        com.clear(target, new Float32Array([1, 1, 1, 1]));
        for (const {
          text,
          rect: [l, t, r, b],
          size,
          bold,
          center,
          spacing = 0,
        } of labels) {
          if (!text) continue;
          layout(
            text,
            size,
            bold,
            spacing,
            scale,
            r - l,
            b - t,
            center,
            (item) => com.paint(target, { x: l, y: t }, item, brush, 2),
          ); // CLIP to the label
        }
      } finally {
        check(com.end(target, null, null));
      }
    } finally {
      if (brush) com.release(brush);
      com.release(target);
    }
  }
  function draw(image, labels, scale) {
    if (!labels.length) return;
    if (closed) throw Error("Text renderer is closed.");
    // Sample small glyphs at twice their final resolution. Only the coverage
    // mask is reduced. The window and the button hit boxes are never scaled.
    const factor = image.width * image.height <= 4194304 ? 2 : 1;
    const w = image.width * factor,
      h = image.height * factor;
    if (!Number.isSafeInteger(w * h) || !(w > 0 && h > 0) || w * h > 16777216)
      throw Error("Invalid text surface.");
    const info = Buffer.alloc(40);
    info.writeUInt32LE(40);
    info.writeInt32LE(w, 4);
    info.writeInt32LE(-h, 8);
    info.writeUInt16LE(1, 12);
    info.writeUInt16LE(32, 14);
    const dc = win.CreateCompatibleDC(0);
    if (!dc) throw Error("Could not create text surface.");
    let bitmap, previous;
    try {
      bitmap = win.CreateBitmap(w, h, 1, 32, null);
      if (!bitmap || !(previous = win.SelectObject(dc, bitmap)))
        throw Error("Could not bind text surface.");
      raster(dc, w, h, labels, scale, factor);
      if (!win.SelectObject(dc, previous))
        throw Error("Could not finish text surface.");
      previous = undefined;
      // Electron disallows external ArrayBuffers. Copy this private, deselected
      // bitmap into a buffer owned by the runtime.
      const mask = Buffer.alloc(w * h * 4);
      if (readBitmap(dc, bitmap, 0, h, mask, info, 0) !== h)
        throw Error("Could not read text coverage.");
      composite(image, labels, mask, factor);
    } finally {
      if (previous) win.SelectObject(dc, previous);
      if (bitmap) win.DeleteObject(bitmap);
      win.DeleteDC(dc);
    }
  }
  return { draw, measure, dispose };
}

function composite({ width, height, pixels }, labels, mask, factor) {
  const row = width * factor * 4;
  for (const {
    rect: [l, t, r, b],
    color,
  } of labels) {
    if (l < 0 || t < 0 || r > width || b > height)
      throw Error("Text lies outside the card.");
    for (let y = t; y < b; y++) {
      for (let x = l; x < r; x++) {
        const i = (y * row + x * 4) * factor;
        const shade =
          factor === 1
            ? mask[i]
            : (mask[i] + mask[i + 4] + mask[i + row] + mask[i + row + 4]) / 4;
        if (shade === 255) continue;
        const pos = y * width + x,
          base = pixels[pos],
          a = 1 - shade / 255;
        const channel = (s) =>
          Math.round(
            ((base >>> s) & 255) * (1 - a) + ((color >>> s) & 255) * a,
          ) << s;
        pixels[pos] = 0xff000000 | channel(16) | channel(8) | channel(0);
      }
    }
  }
}
