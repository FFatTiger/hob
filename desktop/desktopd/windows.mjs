// 屏幕级非浏览器 GUI 窗口控制、裁剪/缩放截图与定向输入模块（P2B-4）。
// 所有 X11 命令通过 run(cmd, argv) 以独立参数执行，绝不经 shell 拼接。
// 截图裁剪与等比缩小使用 Node 内置 node:zlib 纯 JS PNG 编解码实现，零额外依赖。
import zlib from "node:zlib";

export class WindowError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "WindowError";
    this.status = status;
    this.code = code;
  }
}

const HEX_WID_RE = /^0[xX][0-9a-fA-F]{1,16}$/;
const DEC_WID_RE = /^\d{1,12}$/;
const KEY_COMBO_RE = /^[a-zA-Z0-9_]+(\+[a-zA-Z0-9_]+){0,7}$/;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const MAX_PASTE_BYTES = 512 * 1024;
const MIN_MAX_WIDTH = 64;
const MAX_MAX_WIDTH = 7680;
const WINDOW_STATES = new Set(["normal", "maximized", "minimized"]);

const EXCLUDED_WINDOW_TYPES = new Set([
  "_NET_WM_WINDOW_TYPE_DESKTOP",
  "_NET_WM_WINDOW_TYPE_DOCK",
  "_NET_WM_WINDOW_TYPE_SPLASH",
  "_NET_WM_WINDOW_TYPE_NOTIFICATION",
  "_NET_WM_WINDOW_TYPE_TOOLTIP",
  "_NET_WM_WINDOW_TYPE_POPUP_MENU",
  "_NET_WM_WINDOW_TYPE_DROPDOWN_MENU",
  "_NET_WM_WINDOW_TYPE_COMBO",
  "_NET_WM_WINDOW_TYPE_DND",
]);

const DOCK_OR_DESKTOP_CLASS_RE = /(?:^|\.)(?:tint2|xfdesktop|pcmanfm-desktop|nautilus-desktop|plank|polybar|docky|cairo-dock|openbox)$/i;

/** 将有效 X11 窗口 ID（0x 十六进制或内部十进制）规范化为小写 8+ 位 0x 形式。 */
export function normalizeX11WindowId(raw) {
  let num = NaN;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) return null;
    num = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (HEX_WID_RE.test(trimmed)) num = Number.parseInt(trimmed.slice(2), 16);
    else if (DEC_WID_RE.test(trimmed)) num = Number.parseInt(trimmed, 10);
    else return null;
  } else {
    return null;
  }
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return `0x${num.toString(16).padStart(8, "0")}`;
}

/** 校验来自 HTTP API 的窗口 ID（严格要求 0x 十六进制，避免 flag 注入与歧义）。 */
export function parseWindowId(raw) {
  if (typeof raw !== "string") {
    throw new WindowError(400, "invalid_window_id", "windowId 须为 0x 开头的十六进制窗口 ID。");
  }
  const trimmed = raw.trim();
  if (!HEX_WID_RE.test(trimmed)) {
    throw new WindowError(400, "invalid_window_id", `无效的窗口 ID：${trimmed || "(空)"}（需为 0x 开头的十六进制 ID）`);
  }
  const normalized = normalizeX11WindowId(trimmed);
  if (!normalized) {
    throw new WindowError(400, "invalid_window_id", `无效的窗口 ID：${trimmed}`);
  }
  return normalized;
}

/** 将 JSON 编码为严格 ASCII 字符串（非 ASCII 字符转 \uXXXX），可安全放入 HTTP 响应头。 */
export function encodeHeaderJson(value) {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

export function hasNonAscii(text) {
  return typeof text === "string" && NON_ASCII_RE.test(text);
}

// ---------- 纯 JS PNG 读取 / 裁剪 / 等比缩小 / 编码 ----------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 快速读取 PNG IHDR 元信息（无需解压像素）。 */
export function readPngHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new WindowError(500, "invalid_png", "截图输出不是有效的 PNG 图像。");
  }
  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.subarray(12, 16).toString("ascii");
  if (ihdrType !== "IHDR" || ihdrLen < 13 || buf.length < 16 + ihdrLen + 4) {
    throw new WindowError(500, "invalid_png", "PNG 缺少有效的 IHDR 头。");
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filterMethod = buf[27];
  const interlace = buf[28];
  if (width === 0 || height === 0) {
    throw new WindowError(500, "invalid_png", "PNG 尺寸无效。");
  }
  return { width, height, bitDepth, colorType, compression, filterMethod, interlace };
}

/** 解码非隔行 PNG（支持灰度/RGB/调色板/灰+透明/RGBA，1/2/4/8 位）为 RGBA 或 RGB 像素数组。 */
export function decodePng(buf) {
  const header = readPngHeader(buf);
  const { width, height, bitDepth, colorType, compression, filterMethod, interlace } = header;
  if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
    throw new WindowError(500, "unsupported_png", "不支持隔行或非标准压缩的 PNG 截图。");
  }
  if (![0, 2, 3, 4, 6].includes(colorType)) {
    throw new WindowError(500, "unsupported_png", `不支持的 PNG 色彩类型：${colorType}`);
  }
  const validDepths = colorType === 0 || colorType === 3 ? [1, 2, 4, 8] : [8];
  if (!validDepths.includes(bitDepth)) {
    throw new WindowError(500, "unsupported_png", `不支持的 PNG 位深：${bitDepth}`);
  }

  let offset = 8;
  const idatChunks = [];
  let palette = null;
  let trns = null;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new WindowError(500, "invalid_png", "PNG 数据块截断。");
    }
    const chunkData = buf.subarray(dataStart, dataEnd);
    if (type === "IDAT") idatChunks.push(chunkData);
    else if (type === "PLTE") palette = chunkData;
    else if (type === "tRNS") trns = chunkData;
    else if (type === "IEND") break;
    offset = dataEnd + 4;
  }
  if (!idatChunks.length) {
    throw new WindowError(500, "invalid_png", "PNG 缺少 IDAT 数据块。");
  }

  const samplesPerPixel = colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const bitsPerPixel = samplesPerPixel * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);

  let inflated;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch (error) {
    throw new WindowError(500, "invalid_png", `PNG 解压失败：${error.message || error}`);
  }
  if (inflated.length < height * (rowBytes + 1)) {
    throw new WindowError(500, "invalid_png", "PNG 解压后像素长度不足。");
  }

  const unfiltered = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const srcRowStart = y * (rowBytes + 1);
    const filter = inflated[srcRowStart];
    const dstRowStart = y * rowBytes;
    const prevRowStart = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const raw = inflated[srcRowStart + 1 + x];
      const left = x >= bpp ? unfiltered[dstRowStart + x - bpp] : 0;
      const up = y > 0 ? unfiltered[prevRowStart + x] : 0;
      const upLeft = y > 0 && x >= bpp ? unfiltered[prevRowStart + x - bpp] : 0;
      let val;
      if (filter === 0) val = raw;
      else if (filter === 1) val = (raw + left) & 0xff;
      else if (filter === 2) val = (raw + up) & 0xff;
      else if (filter === 3) val = (raw + ((left + up) >>> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(left, up, upLeft)) & 0xff;
      else throw new WindowError(500, "invalid_png", `不支持的 PNG 行滤波器：${filter}`);
      unfiltered[dstRowStart + x] = val;
    }
  }

  // 直接输出 RGB（3 通道）或 RGBA（4 通道），方便裁剪与缩放并保留透明信息
  const hasAlpha = colorType === 4 || colorType === 6 || (colorType === 3 && Boolean(trns));
  const channels = hasAlpha ? 4 : 3;
  const pixels = new Uint8Array(width * height * channels);

  if (colorType === 2 && bitDepth === 8) {
    pixels.set(unfiltered);
    return { width, height, channels: 3, pixels };
  }
  if (colorType === 6 && bitDepth === 8) {
    pixels.set(unfiltered);
    return { width, height, channels: 4, pixels };
  }

  const mask = (1 << bitDepth) - 1;
  const maxVal = mask;
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const dstOff = (y * width + x) * channels;
      if (colorType === 0) {
        let sample;
        if (bitDepth === 8) {
          sample = unfiltered[rowOff + x];
        } else {
          const bitIdx = x * bitDepth;
          const byte = unfiltered[rowOff + (bitIdx >>> 3)];
          const shift = 8 - bitDepth - (bitIdx & 7);
          sample = Math.round((((byte >>> shift) & mask) * 255) / maxVal);
        }
        pixels[dstOff] = sample;
        pixels[dstOff + 1] = sample;
        pixels[dstOff + 2] = sample;
      } else if (colorType === 4) {
        const g = unfiltered[rowOff + x * 2];
        const a = unfiltered[rowOff + x * 2 + 1];
        pixels[dstOff] = g;
        pixels[dstOff + 1] = g;
        pixels[dstOff + 2] = g;
        pixels[dstOff + 3] = a;
      } else if (colorType === 3) {
        if (!palette) throw new WindowError(500, "invalid_png", "调色板 PNG 缺少 PLTE 数据块。");
        let idx;
        if (bitDepth === 8) {
          idx = unfiltered[rowOff + x];
        } else {
          const bitIdx = x * bitDepth;
          const byte = unfiltered[rowOff + (bitIdx >>> 3)];
          const shift = 8 - bitDepth - (bitIdx & 7);
          idx = (byte >>> shift) & mask;
        }
        const pOff = idx * 3;
        pixels[dstOff] = pOff + 2 < palette.length ? palette[pOff] : 0;
        pixels[dstOff + 1] = pOff + 2 < palette.length ? palette[pOff + 1] : 0;
        pixels[dstOff + 2] = pOff + 2 < palette.length ? palette[pOff + 2] : 0;
        if (hasAlpha) {
          pixels[dstOff + 3] = trns && idx < trns.length ? trns[idx] : 255;
        }
      }
    }
  }
  return { width, height, channels, pixels };
}

/** 编码 RGB(3) 或 RGBA(4) 像素数组为标准 PNG Buffer。 */
export function encodePng(pixels, width, height, channels = 3) {
  const colorType = channels === 4 ? 6 : 2;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rowBytes = width * channels;
  const raw = Buffer.alloc(height * (rowBytes + 1));
  // 使用 Sub 滤波器（filter=1），UI 截图的水平色块压缩率显著高于 filter=0 且速度很快
  for (let y = 0; y < height; y++) {
    const srcRow = y * rowBytes;
    const dstRow = y * (rowBytes + 1);
    raw[dstRow] = 1;
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= channels ? pixels[srcRow + x - channels] : 0;
      raw[dstRow + 1 + x] = (pixels[srcRow + x] - left) & 0xff;
    }
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function cropPixels(decoded, crop) {
  const { width, channels, pixels } = decoded;
  const out = new Uint8Array(crop.width * crop.height * channels);
  const srcStride = width * channels;
  const dstStride = crop.width * channels;
  for (let y = 0; y < crop.height; y++) {
    const srcStart = (crop.y + y) * srcStride + crop.x * channels;
    out.set(pixels.subarray(srcStart, srcStart + dstStride), y * dstStride);
  }
  return { width: crop.width, height: crop.height, channels, pixels: out };
}

/** 面积加权盒式缩放（Area Averaging），下采样文字与 UI 界面线条更清晰无锯齿。 */
function downscalePixels(image, targetW, targetH) {
  const { width: srcW, height: srcH, channels, pixels: src } = image;
  const dst = new Uint8Array(targetW * targetH * channels);
  const scaleX = srcW / targetW;
  const scaleY = srcH / targetH;
  const acc = new Float64Array(channels);

  for (let dy = 0; dy < targetH; dy++) {
    const sy0 = dy * scaleY;
    const sy1 = Math.min(srcH, (dy + 1) * scaleY);
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(srcH - 1, Math.ceil(sy1) - 1);

    for (let dx = 0; dx < targetW; dx++) {
      const sx0 = dx * scaleX;
      const sx1 = Math.min(srcW, (dx + 1) * scaleX);
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(srcW - 1, Math.ceil(sx1) - 1);

      acc.fill(0);
      let weightSum = 0;
      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        if (wy <= 0) continue;
        const rowOff = sy * srcW * channels;
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          if (wx <= 0) continue;
          const w = wx * wy;
          weightSum += w;
          const pOff = rowOff + sx * channels;
          for (let c = 0; c < channels; c++) acc[c] += src[pOff + c] * w;
        }
      }

      const dstOff = (dy * targetW + dx) * channels;
      const inv = weightSum > 0 ? 1 / weightSum : 0;
      for (let c = 0; c < channels; c++) {
        dst[dstOff + c] = Math.max(0, Math.min(255, Math.round(acc[c] * inv)));
      }
    }
  }
  return { width: targetW, height: targetH, channels, pixels: dst };
}

/**
 * 对 PNG 进行可选裁剪与按 maxWidth 等比缩小。
 * 未裁剪且未触发缩小时走快路径，原样返回原始 PNG 字节流。
 */
export function processScreenshotPng(pngBuffer, { crop = null, maxWidth = null } = {}) {
  const header = readPngHeader(pngBuffer);
  const screenW = header.width;
  const screenH = header.height;

  const originX = crop ? crop.x : 0;
  const originY = crop ? crop.y : 0;
  const sourceW = crop ? crop.width : screenW;
  const sourceH = crop ? crop.height : screenH;

  if (originX < 0 || originY < 0 || sourceW < 1 || sourceH < 1 || originX + sourceW > screenW || originY + sourceH > screenH) {
    throw new WindowError(400, "bad_request", `裁剪区域超出截图尺寸（${screenW}x${screenH}）。`);
  }

  const needsCrop = Boolean(crop && (originX !== 0 || originY !== 0 || sourceW !== screenW || sourceH !== screenH));
  const needsScale = Boolean(maxWidth && sourceW > maxWidth);

  if (!needsCrop && !needsScale) {
    return {
      png: pngBuffer,
      screen: { width: screenW, height: screenH },
      origin: { x: 0, y: 0 },
      source: { width: screenW, height: screenH },
      output: { width: screenW, height: screenH },
      scale: 1,
      scaleX: 1,
      scaleY: 1,
    };
  }

  let img = decodePng(pngBuffer);
  if (needsCrop) {
    img = cropPixels(img, { x: originX, y: originY, width: sourceW, height: sourceH });
  }
  let outW = sourceW;
  let outH = sourceH;
  if (needsScale) {
    outW = maxWidth;
    outH = Math.max(1, Math.round((sourceH * outW) / sourceW));
    img = downscalePixels(img, outW, outH);
  }
  const png = encodePng(img.pixels, img.width, img.height, img.channels);
  const scaleX = Number((outW / sourceW).toFixed(6));
  const scaleY = Number((outH / sourceH).toFixed(6));
  return {
    png,
    screen: { width: screenW, height: screenH },
    origin: { x: originX, y: originY },
    source: { width: sourceW, height: sourceH },
    output: { width: outW, height: outH },
    scale: scaleX,
    scaleX,
    scaleY,
  };
}

// ---------- X11 输出解析 ----------

const WMCTRL_LINE_RE = /^\s*(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/;

export function parseWmctrlOutput(text) {
  const entries = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const m = WMCTRL_LINE_RE.exec(line);
    if (!m) continue;
    const id = normalizeX11WindowId(m[1]);
    if (!id) continue;
    entries.push({
      id,
      desktop: Number.parseInt(m[2], 10),
      pid: Number.parseInt(m[3], 10),
      x: Number.parseInt(m[4], 10),
      y: Number.parseInt(m[5], 10),
      width: Number.parseInt(m[6], 10),
      height: Number.parseInt(m[7], 10),
      wmClass: m[8] === "N/A" ? "" : m[8],
      host: m[9] === "N/A" ? "" : m[9],
      title: (m[10] ?? "").trim(),
    });
  }
  return entries;
}

export function parseXpropWindowProps(text) {
  const raw = String(text || "");
  const types = [];
  const states = [];
  let icccmState = null;

  const typeMatch = /_NET_WM_WINDOW_TYPE\([^)]+\)\s*=\s*(.+)/.exec(raw);
  if (typeMatch) {
    for (const atom of typeMatch[1].split(",")) {
      const clean = atom.trim();
      if (clean) types.push(clean);
    }
  }
  const stateMatch = /_NET_WM_STATE\([^)]+\)\s*=\s*(.+)/.exec(raw);
  if (stateMatch) {
    for (const atom of stateMatch[1].split(",")) {
      const clean = atom.trim();
      if (clean) states.push(clean);
    }
  }
  const wmStateMatch = /window state:\s*(Normal|Iconic|Withdrawn)/i.exec(raw);
  if (wmStateMatch) {
    icccmState = wmStateMatch[1][0].toUpperCase() + wmStateMatch[1].slice(1).toLowerCase();
  }
  return { types, states, icccmState };
}

export function parseXdotoolGeometryShell(text) {
  const map = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^([A-Z]+)=(-?\d+)$/.exec(line.trim());
    if (m) map[m[1]] = Number.parseInt(m[2], 10);
  }
  if (
    Number.isInteger(map.X) &&
    Number.isInteger(map.Y) &&
    Number.isInteger(map.WIDTH) &&
    Number.isInteger(map.HEIGHT) &&
    map.WIDTH > 0 &&
    map.HEIGHT > 0
  ) {
    return { x: map.X, y: map.Y, width: map.WIDTH, height: map.HEIGHT };
  }
  return null;
}

export function isSystemOrHiddenWindow(entry, props) {
  if (props.icccmState === "Withdrawn") return true;
  if (props.types.some((atom) => EXCLUDED_WINDOW_TYPES.has(atom))) return true;
  if (entry.wmClass && DOCK_OR_DESKTOP_CLASS_RE.test(entry.wmClass)) return true;
  if (!entry.wmClass && entry.title && /^tint2$/i.test(entry.title)) return true;
  const skipTaskbar = props.states.includes("_NET_WM_STATE_SKIP_TASKBAR");
  const isNormalOrDialog = props.types.includes("_NET_WM_WINDOW_TYPE_NORMAL") || props.types.includes("_NET_WM_WINDOW_TYPE_DIALOG");
  if (skipTaskbar && (entry.desktop === -1 || !isNormalOrDialog)) return true;
  return false;
}

// ---------- 参数校验 ----------

export function validateGeometryPayload(body, displayWidth, displayHeight) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new WindowError(400, "bad_request", "请求体须为 JSON 对象。");
  }
  const allowedKeys = new Set(["x", "y", "width", "height", "state"]);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      throw new WindowError(400, "bad_request", `不支持的几何参数字段：${key}`);
    }
  }
  const hasCoord = body.x !== undefined || body.y !== undefined || body.width !== undefined || body.height !== undefined;
  const hasState = body.state !== undefined;
  if (!hasCoord && !hasState) {
    throw new WindowError(400, "bad_request", "至少需提供 x、y、width、height 或 state 之一。");
  }
  let state;
  if (hasState) {
    if (typeof body.state !== "string" || !WINDOW_STATES.has(body.state)) {
      throw new WindowError(400, "bad_request", "state 只能是 normal、maximized 或 minimized。");
    }
    state = body.state;
  }
  if ((state === "minimized" || state === "maximized") && hasCoord) {
    throw new WindowError(400, "bad_request", `${state === "minimized" ? "最小化" : "最大化"}窗口时不能同时指定 x/y/width/height。`);
  }

  const checkIntRange = (val, name, min, max) => {
    if (val === undefined) return undefined;
    if (!Number.isInteger(val)) {
      throw new WindowError(400, "bad_request", `${name} 须为整数。`);
    }
    if (val < min || val > max) {
      throw new WindowError(400, "bad_request", `${name} 超出屏幕范围（${min}..${max}，桌面 ${displayWidth}x${displayHeight}）。`);
    }
    return val;
  };

  return {
    x: checkIntRange(body.x, "x", 0, displayWidth - 1),
    y: checkIntRange(body.y, "y", 0, displayHeight - 1),
    width: checkIntRange(body.width, "width", 1, displayWidth),
    height: checkIntRange(body.height, "height", 1, displayHeight),
    state,
  };
}

function parseOptionalIntParam(raw, name) {
  if (raw === null || raw === "") return undefined;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new WindowError(400, "bad_request", `${name} 须为整数。`);
  }
  const num = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(num)) {
    throw new WindowError(400, "bad_request", `${name} 超出整数范围。`);
  }
  return num;
}

function parseOptionalBoolParam(raw, name) {
  if (raw === null || raw === "") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  throw new WindowError(400, "bad_request", `${name} 须为 1/0 或 true/false。`);
}

export function parseScreenshotQuery(searchParams, displayWidth, displayHeight) {
  const rawWindowId = searchParams.get("windowId");
  const windowId = rawWindowId !== null && rawWindowId !== "" ? parseWindowId(rawWindowId) : null;

  const x = parseOptionalIntParam(searchParams.get("x"), "x");
  const y = parseOptionalIntParam(searchParams.get("y"), "y");
  const w = parseOptionalIntParam(searchParams.get("w"), "w");
  const h = parseOptionalIntParam(searchParams.get("h"), "h");
  const regionParams = [x, y, w, h];
  const anyRegion = regionParams.some((v) => v !== undefined);
  const allRegion = regionParams.every((v) => v !== undefined);

  if (anyRegion && !allRegion) {
    throw new WindowError(400, "bad_request", "裁剪区域必须同时提供 x、y、w、h 四个整数参数。");
  }
  if (windowId && anyRegion) {
    throw new WindowError(400, "bad_request", "不能同时指定 windowId 和裁剪区域 x/y/w/h。");
  }

  let region = null;
  if (allRegion) {
    if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > displayWidth || y + h > displayHeight) {
      throw new WindowError(400, "bad_request", `裁剪区域越界（需落在桌面 0..${displayWidth} x 0..${displayHeight} 内）。`);
    }
    region = { x, y, width: w, height: h };
  }

  const maxWidth = parseOptionalIntParam(searchParams.get("maxWidth"), "maxWidth");
  if (maxWidth !== undefined && (maxWidth < MIN_MAX_WIDTH || maxWidth > MAX_MAX_WIDTH)) {
    throw new WindowError(400, "bad_request", `maxWidth 须为 ${MIN_MAX_WIDTH}..${MAX_MAX_WIDTH} 的整数。`);
  }

  const focusParam = parseOptionalBoolParam(searchParams.get("focus"), "focus");
  const focus = windowId ? (focusParam ?? true) : false;

  return { windowId, region, maxWidth: maxWidth ?? null, focus };
}

function validateCoordPair(v, label, { coordSpace, displayWidth, displayHeight }) {
  if (!v || typeof v !== "object") return `${label}：要 {x,y}`;
  if (!Number.isInteger(v.x) || !Number.isInteger(v.y)) return `${label}：x/y 要整数`;
  if (coordSpace === "window") {
    if (v.x < 0 || v.y < 0) return `${label}：窗口相对坐标不能为负数`;
    return null;
  }
  if (v.x < 0 || v.x >= displayWidth || v.y < 0 || v.y >= displayHeight) {
    return `${label}：坐标越界（桌面 ${displayWidth}x${displayHeight}）`;
  }
  return null;
}

const VALID_BUTTONS = { left: "1", middle: "2", right: "3" };

/** 校验增强版 /input 请求体（兼容原有 { actions } 协议，并支持 windowId / coordSpace / paste）。 */
export function validateInputPayload(body, displayWidth, displayHeight) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "请求体须为 JSON 对象" };
  }
  let windowId = null;
  if (body.windowId !== undefined && body.windowId !== null && body.windowId !== "") {
    try {
      windowId = parseWindowId(body.windowId);
    } catch (e) {
      return { error: e.message, code: e.code };
    }
  }
  const coordSpace = body.coordSpace === undefined ? "screen" : body.coordSpace;
  if (coordSpace !== "screen" && coordSpace !== "window") {
    return { error: "coordSpace 只能是 screen 或 window" };
  }
  if (coordSpace === "window" && !windowId) {
    return { error: "coordSpace 为 window 时必须提供 windowId" };
  }

  const actions = body.actions;
  if (!Array.isArray(actions) || actions.length === 0) return { error: "actions：要非空数组" };
  if (actions.length > 100) return { error: "actions：一次最多 100 个" };

  let totalWait = 0;
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    if (!a || typeof a !== "object" || typeof a.type !== "string") {
      return { error: `actions[${i}]：要带 type 的对象` };
    }
    switch (a.type) {
      case "click": {
        const e = validateCoordPair(a, `actions[${i}]`, { coordSpace, displayWidth, displayHeight });
        if (e) return { error: e };
        if (a.button !== undefined && (typeof a.button !== "string" || !Object.hasOwn(VALID_BUTTONS, a.button))) {
          return { error: `actions[${i}]：button 只能是 left/right/middle` };
        }
        if (a.count !== undefined && !(Number.isInteger(a.count) && a.count >= 1 && a.count <= 3)) {
          return { error: `actions[${i}]：count 要 1-3` };
        }
        break;
      }
      case "move": {
        const e = validateCoordPair(a, `actions[${i}]`, { coordSpace, displayWidth, displayHeight });
        if (e) return { error: e };
        break;
      }
      case "drag": {
        let e = validateCoordPair(a.from, `actions[${i}].from`, { coordSpace, displayWidth, displayHeight });
        if (e) return { error: e };
        e = validateCoordPair(a.to, `actions[${i}].to`, { coordSpace, displayWidth, displayHeight });
        if (e) return { error: e };
        break;
      }
      case "type": {
        if (typeof a.text !== "string" || a.text.length === 0 || a.text.length > 5000) {
          return { error: `actions[${i}]：text 要 1-5000 字符` };
        }
        if (a.text.includes("\0")) {
          return { error: `actions[${i}]：text 不能包含空字符` };
        }
        break;
      }
      case "paste": {
        if (typeof a.text !== "string" || a.text.length === 0 || a.text.includes("\0") || Buffer.byteLength(a.text, "utf8") > MAX_PASTE_BYTES) {
          return { error: `actions[${i}]：paste text 须为非空文本，且不能超过 512KB 或包含空字符` };
        }
        if (a.keys !== undefined && (typeof a.keys !== "string" || !KEY_COMBO_RE.test(a.keys))) {
          return { error: `actions[${i}]：paste keys 要 ctrl+v、ctrl+shift+v 这种（最多 8 个键名）` };
        }
        break;
      }
      case "key": {
        if (typeof a.keys !== "string" || !KEY_COMBO_RE.test(a.keys)) {
          return { error: `actions[${i}]：keys 要 ctrl+l、Return、alt+Home 这种（最多 8 个键名）` };
        }
        break;
      }
      case "scroll": {
        const e = validateCoordPair(a, `actions[${i}]`, { coordSpace, displayWidth, displayHeight });
        if (e) return { error: e };
        if (!Number.isInteger(a.dy) || Math.abs(a.dy) > 50) return { error: `actions[${i}]：dy 要 -50..50 的整数` };
        if (a.dx !== undefined && (!Number.isInteger(a.dx) || Math.abs(a.dx) > 50)) return { error: `actions[${i}]：dx 要 -50..50 的整数` };
        break;
      }
      case "wait": {
        if (!Number.isInteger(a.ms) || a.ms < 0 || a.ms > 5000) return { error: `actions[${i}]：ms 要 0-5000` };
        totalWait += a.ms;
        if (totalWait > 30000) return { error: "actions：wait 加起来最多 30 秒" };
        break;
      }
      default:
        return { error: `actions[${i}]：不认识的 type "${a.type}"` };
    }
  }
  return { error: null, value: { actions, windowId, coordSpace } };
}

/** 将窗口相对坐标换算为屏幕绝对坐标，同时校验不越出目标窗口与屏幕边界。 */
export function translateWindowActions(actions, win, displayWidth, displayHeight) {
  const mapPoint = (pt, label) => {
    if (pt.x < 0 || pt.y < 0 || pt.x >= win.width || pt.y >= win.height) {
      throw new WindowError(
        400,
        "coord_out_of_window",
        `${label}：窗口相对坐标 (${pt.x}, ${pt.y}) 超出窗口 ${win.id} 尺寸（${win.width}x${win.height}），已拒绝以避免误点其他窗口。`,
      );
    }
    const sx = win.x + pt.x;
    const sy = win.y + pt.y;
    if (sx < 0 || sx >= displayWidth || sy < 0 || sy >= displayHeight) {
      throw new WindowError(
        400,
        "coord_out_of_screen",
        `${label}：换算后的屏幕坐标 (${sx}, ${sy}) 超出桌面范围（${displayWidth}x${displayHeight}）。`,
      );
    }
    return { x: sx, y: sy };
  };

  return actions.map((a, i) => {
    if (a.type === "click" || a.type === "move" || a.type === "scroll") {
      const mapped = mapPoint(a, `actions[${i}]`);
      return { ...a, x: mapped.x, y: mapped.y };
    }
    if (a.type === "drag") {
      const from = mapPoint(a.from, `actions[${i}].from`);
      const to = mapPoint(a.to, `actions[${i}].to`);
      return { ...a, from, to };
    }
    return a;
  });
}

// ---------- 路由匹配与控制器 ----------

const WINDOWS_LIST_RE = /^\/api\/screens\/([^/]+)\/windows$/;
const WINDOWS_ACTION_RE = /^\/api\/screens\/([^/]+)\/windows\/([^/]+)\/(focus|geometry|close)$/;

export function matchWindowRoute(pathname) {
  const listM = WINDOWS_LIST_RE.exec(pathname);
  if (listM) return { kind: "list", screenId: listM[1] };
  const actM = WINDOWS_ACTION_RE.exec(pathname);
  if (actM) {
    let rawWindowId = actM[2];
    try {
      rawWindowId = decodeURIComponent(rawWindowId);
    } catch {
      // 留给 parseWindowId 报 400 invalid_window_id
    }
    return { kind: actM[3], screenId: actM[1], rawWindowId };
  }
  return null;
}

const firstLine = (s) => String(s || "").trim().split("\n")[0].slice(0, 300);

export function createWindowController({
  run,
  getDisplaySize,
  enqueueInput,
  captureRawPng,
  executeInputActionsUnlocked,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  async function getActiveWindowId() {
    const active = await run("xdotool", ["getactivewindow"], { timeoutMs: 5000 });
    if (active.code !== 0) return null;
    return normalizeX11WindowId(active.out.trim());
  }

  async function listWindows({ includeAll = false } = {}) {
    const { width: displayWidth, height: displayHeight } = getDisplaySize();
    const listed = await run("wmctrl", ["-lGpx"], { timeoutMs: 10000, maxOutput: 512 * 1024 });
    if (listed.code !== 0) {
      throw new WindowError(500, "window_list_failed", `列举窗口失败：${firstLine(listed.err || listed.out)}`);
    }
    const rawEntries = parseWmctrlOutput(listed.out);
    const activeWindowId = await getActiveWindowId();

    const windows = [];
    for (const entry of rawEntries) {
      const propRes = await run(
        "xprop",
        ["-id", entry.id, "_NET_WM_WINDOW_TYPE", "_NET_WM_STATE", "WM_STATE"],
        { timeoutMs: 5000 },
      );
      // 窗口在两次查询之间已关闭（BadWindow）：安静跳过
      if (propRes.code !== 0) {
        const msg = `${propRes.err || ""}\n${propRes.out || ""}`;
        if (/BadWindow|no such window/i.test(msg)) continue;
      }
      const props = propRes.code === 0
        ? parseXpropWindowProps(propRes.out)
        : { types: [], states: [], icccmState: null };

      if (!includeAll && isSystemOrHiddenWindow(entry, props)) continue;

      const minimized = props.states.includes("_NET_WM_STATE_HIDDEN") || props.icccmState === "Iconic";
      const maximized = props.states.includes("_NET_WM_STATE_MAXIMIZED_VERT") && props.states.includes("_NET_WM_STATE_MAXIMIZED_HORZ");

      // 用 xdotool getwindowgeometry --shell 获取真实屏幕坐标，避免 Openbox 下 wmctrl -G 重复累加标题栏偏移
      let x = entry.x;
      let y = entry.y;
      let width = entry.width;
      let height = entry.height;
      const geomRes = await run("xdotool", ["getwindowgeometry", "--shell", entry.id], { timeoutMs: 5000 });
      if (geomRes.code === 0) {
        const parsedGeom = parseXdotoolGeometryShell(geomRes.out);
        if (parsedGeom) {
          x = parsedGeom.x;
          y = parsedGeom.y;
          width = parsedGeom.width;
          height = parsedGeom.height;
        }
      } else {
        const msg = `${geomRes.err || ""}\n${geomRes.out || ""}`;
        if (/BadWindow|no such window|XGetWindowGeometry failed/i.test(msg)) continue;
      }

      if (!includeAll && !minimized && (width <= 0 || height <= 0)) continue;

      const active = Boolean(activeWindowId && activeWindowId === entry.id && !minimized);
      windows.push({
        id: entry.id,
        title: entry.title,
        wmClass: entry.wmClass,
        pid: entry.pid,
        x,
        y,
        width,
        height,
        active,
        focused: active,
        minimized,
        maximized,
      });
    }

    return {
      screenRunning: true,
      display: { width: displayWidth, height: displayHeight },
      activeWindowId,
      windows,
    };
  }

  async function resolveTargetWindow(rawWid) {
    const wid = parseWindowId(rawWid);
    const listed = await listWindows({ includeAll: false });
    const match = listed.windows.find((w) => w.id === wid);
    if (match) return match;

    // 检查是不是被过滤的系统/dock 窗口，给出更清晰的拒绝原因
    const all = await listWindows({ includeAll: true });
    if (all.windows.some((w) => w.id === wid)) {
      throw new WindowError(400, "system_window_not_allowed", `窗口 ${wid} 是桌面或 Dock 系统窗口，不允许操作。`);
    }
    throw new WindowError(404, "window_not_found", `窗口 ${wid} 在当前屏幕不存在或已关闭，请先重新列出窗口。`);
  }

  async function focusWindowUnlocked(wid) {
    const target = await resolveTargetWindow(wid);
    if (target.minimized) {
      await run("wmctrl", ["-i", "-r", target.id, "-b", "remove,hidden"], { timeoutMs: 5000 });
    }
    const act = await run("wmctrl", ["-i", "-a", target.id], { timeoutMs: 5000 });
    if (act.code !== 0) {
      const fallback = await run("xdotool", ["windowactivate", target.id], { timeoutMs: 5000 });
      if (fallback.code !== 0) {
        // 先判断窗口是否已经消失
        await resolveTargetWindow(target.id);
        throw new WindowError(500, "focus_failed", `聚焦窗口 ${target.id} 失败：${firstLine(act.err || fallback.err)}`);
      }
    }
    await run("xdotool", ["windowraise", target.id], { timeoutMs: 5000 });

    // 短暂轮询确认焦点或复原生效（最多 ~300ms）
    let current = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      current = await resolveTargetWindow(target.id);
      if (!current.minimized && current.active) break;
      if (attempt === 2 && !current.active) {
        await run("xdotool", ["windowactivate", target.id], { timeoutMs: 5000 });
        await run("xdotool", ["windowraise", target.id], { timeoutMs: 5000 });
      }
      await sleep(60);
    }
    return current ?? (await resolveTargetWindow(target.id));
  }

  async function focusWindow(rawWid) {
    const wid = parseWindowId(rawWid);
    return enqueueInput(async () => {
      const window = await focusWindowUnlocked(wid);
      return { ok: true, window };
    });
  }

  async function setWindowGeometry(rawWid, body) {
    const wid = parseWindowId(rawWid);
    const { width: displayWidth, height: displayHeight } = getDisplaySize();
    const spec = validateGeometryPayload(body, displayWidth, displayHeight);

    return enqueueInput(async () => {
      const target = await resolveTargetWindow(wid);
      if (spec.state === "minimized") {
        const minRes = await run("xdotool", ["windowminimize", target.id], { timeoutMs: 5000 });
        if (minRes.code !== 0) {
          const fallback = await run("wmctrl", ["-i", "-r", target.id, "-b", "add,hidden"], { timeoutMs: 5000 });
          if (fallback.code !== 0) {
            await resolveTargetWindow(target.id);
            throw new WindowError(500, "geometry_failed", `最小化窗口 ${target.id} 失败：${firstLine(minRes.err || fallback.err)}`);
          }
        }
      } else if (spec.state === "maximized") {
        if (target.minimized) {
          await run("wmctrl", ["-i", "-r", target.id, "-b", "remove,hidden"], { timeoutMs: 5000 });
        }
        const maxRes = await run("wmctrl", ["-i", "-r", target.id, "-b", "add,maximized_vert,maximized_horz"], { timeoutMs: 5000 });
        if (maxRes.code !== 0) {
          await resolveTargetWindow(target.id);
          throw new WindowError(500, "geometry_failed", `最大化窗口 ${target.id} 失败：${firstLine(maxRes.err)}`);
        }
      } else {
        // normal 或设置位置/尺寸：先清除隐藏与最大化状态，再移动/调整尺寸
        if (target.minimized) {
          await run("wmctrl", ["-i", "-r", target.id, "-b", "remove,hidden"], { timeoutMs: 5000 });
        }
        await run("wmctrl", ["-i", "-r", target.id, "-b", "remove,maximized_vert,maximized_horz"], { timeoutMs: 5000 });
        const hasCoords = spec.x !== undefined || spec.y !== undefined || spec.width !== undefined || spec.height !== undefined;
        if (hasCoords) {
          const mvarg = `0,${spec.x ?? -1},${spec.y ?? -1},${spec.width ?? -1},${spec.height ?? -1}`;
          const geomRes = await run("wmctrl", ["-i", "-r", target.id, "-e", mvarg], { timeoutMs: 5000 });
          if (geomRes.code !== 0) {
            await resolveTargetWindow(target.id);
            throw new WindowError(500, "geometry_failed", `调整窗口 ${target.id} 位置/尺寸失败：${firstLine(geomRes.err)}`);
          }
        }
      }

      await sleep(80);
      const updated = await resolveTargetWindow(target.id);
      return { ok: true, window: updated };
    });
  }

  async function closeWindow(rawWid) {
    const wid = parseWindowId(rawWid);
    return enqueueInput(async () => {
      const target = await resolveTargetWindow(wid);
      const res = await run("wmctrl", ["-i", "-c", target.id], { timeoutMs: 5000 });
      if (res.code !== 0) {
        const check = await listWindows({ includeAll: false });
        if (!check.windows.some((w) => w.id === target.id)) {
          return { ok: true, windowId: target.id, closed: true, stillOpen: false };
        }
        throw new WindowError(500, "close_failed", `请求关闭窗口 ${target.id} 失败：${firstLine(res.err)}`);
      }
      let stillOpen = true;
      for (let attempt = 0; attempt < 5; attempt++) {
        await sleep(60);
        const check = await listWindows({ includeAll: false });
        if (!check.windows.some((w) => w.id === target.id)) {
          stillOpen = false;
          break;
        }
      }
      return { ok: true, windowId: target.id, closed: !stillOpen, stillOpen };
    });
  }

  async function captureScreenshot(searchParams) {
    const { width: displayWidth, height: displayHeight } = getDisplaySize();
    const opts = parseScreenshotQuery(searchParams, displayWidth, displayHeight);

    const runCapture = async () => {
      let targetWindow = null;
      if (opts.windowId) {
        targetWindow = opts.focus
          ? await focusWindowUnlocked(opts.windowId)
          : await resolveTargetWindow(opts.windowId);
        if (targetWindow.minimized) {
          throw new WindowError(409, "window_minimized", `窗口 ${targetWindow.id} 处于最小化状态，无法截图；请先聚焦或省略 focus=0。`);
        }
        if (opts.focus) await sleep(80);
      }

      const rawPng = await captureRawPng();
      const header = readPngHeader(rawPng);

      let crop = null;
      if (targetWindow) {
        // 截前再次确认窗口未在聚焦等待期被挪动或消失（若已消失直接报错）
        const fresh = await resolveTargetWindow(targetWindow.id);
        if (fresh.minimized) {
          throw new WindowError(409, "window_minimized", `窗口 ${fresh.id} 处于最小化状态，无法截图。`);
        }
        targetWindow = fresh;
        const x0 = Math.max(0, fresh.x);
        const y0 = Math.max(0, fresh.y);
        const x1 = Math.min(header.width, fresh.x + fresh.width);
        const y1 = Math.min(header.height, fresh.y + fresh.height);
        if (x1 <= x0 || y1 <= y0) {
          throw new WindowError(409, "window_not_visible", `窗口 ${fresh.id} 当前完全在屏幕可见区域外，无法截图。`);
        }
        crop = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
      } else if (opts.region) {
        if (opts.region.x + opts.region.width > header.width || opts.region.y + opts.region.height > header.height) {
          throw new WindowError(400, "bad_request", `裁剪区域超出实际截图尺寸（${header.width}x${header.height}）。`);
        }
        crop = opts.region;
      }

      const processed = processScreenshotPng(rawPng, { crop, maxWidth: opts.maxWidth });
      const meta = {
        mode: targetWindow ? "window" : opts.region ? "region" : "screen",
        screen: processed.screen,
        origin: processed.origin,
        source: processed.source,
        output: processed.output,
        scale: processed.scale,
        scaleX: processed.scaleX,
        scaleY: processed.scaleY,
        ...(targetWindow
          ? {
              window: {
                id: targetWindow.id,
                title: targetWindow.title,
                wmClass: targetWindow.wmClass,
                x: targetWindow.x,
                y: targetWindow.y,
                width: targetWindow.width,
                height: targetWindow.height,
              },
            }
          : {}),
      };
      return { png: processed.png, meta };
    };

    // 指定窗口截图涉及聚焦与重绘，进同屏串行队列避免与并发输入打架
    return opts.windowId ? enqueueInput(runCapture) : runCapture();
  }

  async function executeInput(body) {
    const { width: displayWidth, height: displayHeight } = getDisplaySize();
    const validated = validateInputPayload(body, displayWidth, displayHeight);
    if (validated.error) {
      throw new WindowError(400, validated.code || "bad_request", validated.error);
    }
    const { actions, windowId, coordSpace } = validated.value;

    return enqueueInput(async () => {
      let resolvedActions = actions;
      if (windowId) {
        const win = await focusWindowUnlocked(windowId);
        if (win.minimized) {
          throw new WindowError(409, "window_minimized", `窗口 ${win.id} 处于最小化状态，无法接收输入。`);
        }
        if (coordSpace === "window") {
          resolvedActions = translateWindowActions(actions, win, displayWidth, displayHeight);
        }
      }
      await executeInputActionsUnlocked(resolvedActions);
      return {};
    });
  }

  return {
    listWindows,
    focusWindow,
    setWindowGeometry,
    closeWindow,
    captureScreenshot,
    executeInput,
  };
}
