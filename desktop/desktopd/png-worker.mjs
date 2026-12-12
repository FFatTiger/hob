// 纯 Node 内置标准库（node:zlib + node:worker_threads）实现的 PNG 裁剪与等比缩小处理模块。
// 既可作为普通 ESM 模块直接调用，也可作为 worker_threads 工作线程运行，避免高分辨率截图计算阻塞 desktopd 主事件循环。
import zlib from "node:zlib";
import { isMainThread, parentPort } from "node:worker_threads";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_PIXELS = 7680 * 4320;
const HAS_NATIVE_CRC32 = typeof zlib.crc32 === "function";

export class PngError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "PngError";
    this.status = status;
    this.code = code;
  }
}

const CRC_TABLE = HAS_NATIVE_CRC32
  ? null
  : (() => {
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

function crc32Chunk(typeBuf, data) {
  if (HAS_NATIVE_CRC32) {
    return zlib.crc32(data, zlib.crc32(typeBuf)) >>> 0;
  }
  let c = 0xffffffff;
  for (let i = 0; i < typeBuf.length; i++) {
    c = CRC_TABLE[(c ^ typeBuf[i]) & 0xff] ^ (c >>> 8);
  }
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32Chunk(typeBuf, data), 8 + data.length);
  return out;
}

/** 快速读取 PNG IHDR 元信息（无需解压像素）。 */
export function readPngHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new PngError(500, "invalid_png", "截图输出不是有效的 PNG 图像。");
  }
  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.subarray(12, 16).toString("ascii");
  if (ihdrType !== "IHDR" || ihdrLen < 13 || buf.length < 16 + ihdrLen + 4) {
    throw new PngError(500, "invalid_png", "PNG 缺少有效的 IHDR 头。");
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filterMethod = buf[27];
  const interlace = buf[28];
  if (width === 0 || height === 0) {
    throw new PngError(500, "invalid_png", "PNG 尺寸无效。");
  }
  const pixelCount = width * height;
  if (!Number.isSafeInteger(pixelCount) || pixelCount > MAX_PNG_PIXELS) {
    throw new PngError(500, "invalid_png", `PNG 分辨率超出处理上限（${width}x${height}）。`);
  }
  return { width, height, bitDepth, colorType, compression, filterMethod, interlace };
}

/** 对 PNG 解压后的前 maxRows 行执行按行分派的滤波还原。 */
function unfilterRows(inflated, rowsToDecode, rowBytes, bpp) {
  const stride = rowBytes + 1;
  const unfiltered = new Uint8Array(rowsToDecode * rowBytes);

  for (let y = 0; y < rowsToDecode; y++) {
    const srcRowStart = y * stride;
    const filter = inflated[srcRowStart];
    const srcDataStart = srcRowStart + 1;
    const dstRowStart = y * rowBytes;

    if (filter === 0) {
      unfiltered.set(inflated.subarray(srcDataStart, srcDataStart + rowBytes), dstRowStart);
    } else if (filter === 1) {
      for (let x = 0; x < bpp; x++) {
        unfiltered[dstRowStart + x] = inflated[srcDataStart + x];
      }
      for (let x = bpp; x < rowBytes; x++) {
        unfiltered[dstRowStart + x] = (inflated[srcDataStart + x] + unfiltered[dstRowStart + x - bpp]) & 0xff;
      }
    } else if (filter === 2) {
      if (y === 0) {
        unfiltered.set(inflated.subarray(srcDataStart, srcDataStart + rowBytes), dstRowStart);
      } else {
        const prevRowStart = (y - 1) * rowBytes;
        for (let x = 0; x < rowBytes; x++) {
          unfiltered[dstRowStart + x] = (inflated[srcDataStart + x] + unfiltered[prevRowStart + x]) & 0xff;
        }
      }
    } else if (filter === 3) {
      if (y === 0) {
        for (let x = 0; x < bpp; x++) {
          unfiltered[dstRowStart + x] = inflated[srcDataStart + x];
        }
        for (let x = bpp; x < rowBytes; x++) {
          unfiltered[dstRowStart + x] = (inflated[srcDataStart + x] + (unfiltered[dstRowStart + x - bpp] >>> 1)) & 0xff;
        }
      } else {
        const prevRowStart = (y - 1) * rowBytes;
        for (let x = 0; x < bpp; x++) {
          unfiltered[dstRowStart + x] = (inflated[srcDataStart + x] + (unfiltered[prevRowStart + x] >>> 1)) & 0xff;
        }
        for (let x = bpp; x < rowBytes; x++) {
          const avg = (unfiltered[dstRowStart + x - bpp] + unfiltered[prevRowStart + x]) >>> 1;
          unfiltered[dstRowStart + x] = (inflated[srcDataStart + x] + avg) & 0xff;
        }
      }
    } else if (filter === 4) {
      if (y === 0) {
        for (let x = 0; x < bpp; x++) {
          unfiltered[dstRowStart + x] = inflated[srcDataStart + x];
        }
        for (let x = bpp; x < rowBytes; x++) {
          unfiltered[dstRowStart + x] = (inflated[srcDataStart + x] + unfiltered[dstRowStart + x - bpp]) & 0xff;
        }
      } else {
        const prevRowStart = (y - 1) * rowBytes;
        for (let x = 0; x < bpp; x++) {
          unfiltered[dstRowStart + x] = (inflated[srcDataStart + x] + unfiltered[prevRowStart + x]) & 0xff;
        }
        for (let x = bpp; x < rowBytes; x++) {
          const a = unfiltered[dstRowStart + x - bpp];
          const b = unfiltered[prevRowStart + x];
          const c = unfiltered[prevRowStart + x - bpp];
          const p = a + b - c;
          const pa = p >= a ? p - a : a - p;
          const pb = p >= b ? p - b : b - p;
          const pc = p >= c ? p - c : c - p;
          const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          unfiltered[dstRowStart + x] = (inflated[srcDataStart + x] + pred) & 0xff;
        }
      }
    } else {
      throw new PngError(500, "invalid_png", `不支持的 PNG 行滤波器：${filter}`);
    }
  }
  return unfiltered;
}

/**
 * 解码非隔行 PNG（支持灰度/RGB/调色板/灰+透明/RGBA，1/2/4/8 位）为 RGB(3) 或 RGBA(4) 像素数组。
 * 传入 crop 时，8-bit RGB/RGBA 仅还原到 crop 底行并直接切片输出，避免整屏拷贝。
 */
export function decodePng(buf, crop = null) {
  const header = readPngHeader(buf);
  const { width, height, bitDepth, colorType, compression, filterMethod, interlace } = header;
  if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
    throw new PngError(500, "unsupported_png", "不支持隔行或非标准压缩的 PNG 截图。");
  }
  if (![0, 2, 3, 4, 6].includes(colorType)) {
    throw new PngError(500, "unsupported_png", `不支持的 PNG 色彩类型：${colorType}`);
  }
  const validDepths = colorType === 0 || colorType === 3 ? [1, 2, 4, 8] : [8];
  if (!validDepths.includes(bitDepth)) {
    throw new PngError(500, "unsupported_png", `不支持的 PNG 位深：${bitDepth}`);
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
      throw new PngError(500, "invalid_png", "PNG 数据块截断。");
    }
    const chunkData = buf.subarray(dataStart, dataEnd);
    if (type === "IDAT") idatChunks.push(chunkData);
    else if (type === "PLTE") palette = chunkData;
    else if (type === "tRNS") trns = chunkData;
    else if (type === "IEND") break;
    offset = dataEnd + 4;
  }
  if (!idatChunks.length) {
    throw new PngError(500, "invalid_png", "PNG 缺少 IDAT 数据块。");
  }

  const samplesPerPixel = colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const bitsPerPixel = samplesPerPixel * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const rowBits = width * bitsPerPixel;
  const rowBytes = Math.ceil(rowBits / 8);
  const expectedBytes = height * (rowBytes + 1);
  if (
    !Number.isSafeInteger(rowBits) ||
    !Number.isSafeInteger(rowBytes) ||
    rowBytes <= 0 ||
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes <= 0
  ) {
    throw new PngError(500, "invalid_png", "PNG 像素尺寸超出安全范围。");
  }

  const idatBuf = idatChunks.length === 1 ? idatChunks[0] : Buffer.concat(idatChunks);
  let inflated;
  try {
    inflated = zlib.inflateSync(idatBuf, { maxOutputLength: expectedBytes });
  } catch (error) {
    throw new PngError(500, "invalid_png", `PNG 解压失败：${error.message || error}`);
  }
  if (inflated.length !== expectedBytes) {
    throw new PngError(
      500,
      "invalid_png",
      `PNG 解压后像素长度异常（期望 ${expectedBytes} 字节，实际 ${inflated.length} 字节）。`,
    );
  }

  const rowsToDecode = crop ? crop.y + crop.height : height;
  const unfiltered = unfilterRows(inflated, rowsToDecode, rowBytes, bpp);

  const hasAlpha = colorType === 4 || colorType === 6 || (colorType === 3 && Boolean(trns));
  const channels = hasAlpha ? 4 : 3;

  // 高频快路径：8-bit RGB / RGBA（scrot 固定产出）
  if ((colorType === 2 || colorType === 6) && bitDepth === 8) {
    if (!crop || (crop.x === 0 && crop.y === 0 && crop.width === width && crop.height === height)) {
      return { width, height, channels, pixels: unfiltered };
    }
    const out = new Uint8Array(crop.width * crop.height * channels);
    const dstStride = crop.width * channels;
    const xByteOffset = crop.x * channels;
    for (let y = 0; y < crop.height; y++) {
      const srcStart = (crop.y + y) * rowBytes + xByteOffset;
      out.set(unfiltered.subarray(srcStart, srcStart + dstStride), y * dstStride);
    }
    return { width: crop.width, height: crop.height, channels, pixels: out };
  }

  const startX = crop ? crop.x : 0;
  const startY = crop ? crop.y : 0;
  const outW = crop ? crop.width : width;
  const outH = crop ? crop.height : height;
  const pixels = new Uint8Array(outW * outH * channels);

  const mask = (1 << bitDepth) - 1;
  const maxVal = mask;
  for (let dy = 0; dy < outH; dy++) {
    const rowOff = (startY + dy) * rowBytes;
    const dstRowOff = dy * outW * channels;
    for (let dx = 0; dx < outW; dx++) {
      const x = startX + dx;
      const dstOff = dstRowOff + dx * channels;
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
        if (!palette) throw new PngError(500, "invalid_png", "调色板 PNG 缺少 PLTE 数据块。");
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
  return { width: outW, height: outH, channels, pixels };
}

/** 编码 RGB(3) 或 RGBA(4) 像素数组为标准 PNG Buffer。 */
export function encodePng(pixels, width, height, channels = 3, { level = 3 } = {}) {
  const colorType = channels === 4 ? 6 : 2;
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rowBytes = width * channels;
  const stride = rowBytes + 1;
  const raw = Buffer.allocUnsafe(height * stride);

  // 使用 Sub 滤波器（filter=1），UI 截图水平色块压缩率显著高于 filter=0 且按通道展开极快
  if (channels === 3) {
    for (let y = 0; y < height; y++) {
      const srcRow = y * rowBytes;
      const dstRow = y * stride;
      raw[dstRow] = 1;
      raw[dstRow + 1] = pixels[srcRow];
      raw[dstRow + 2] = pixels[srcRow + 1];
      raw[dstRow + 3] = pixels[srcRow + 2];
      for (let x = 3; x < rowBytes; x += 3) {
        raw[dstRow + 1 + x] = (pixels[srcRow + x] - pixels[srcRow + x - 3]) & 0xff;
        raw[dstRow + 2 + x] = (pixels[srcRow + x + 1] - pixels[srcRow + x - 2]) & 0xff;
        raw[dstRow + 3 + x] = (pixels[srcRow + x + 2] - pixels[srcRow + x - 1]) & 0xff;
      }
    }
  } else {
    for (let y = 0; y < height; y++) {
      const srcRow = y * rowBytes;
      const dstRow = y * stride;
      raw[dstRow] = 1;
      for (let x = 0; x < channels; x++) {
        raw[dstRow + 1 + x] = pixels[srcRow + x];
      }
      for (let x = channels; x < rowBytes; x++) {
        raw[dstRow + 1 + x] = (pixels[srcRow + x] - pixels[srcRow + x - channels]) & 0xff;
      }
    }
  }

  const compressed = zlib.deflateSync(raw, { level });
  const ihdrChunk = makeChunk("IHDR", ihdr);
  const idatChunk = makeChunk("IDAT", compressed);
  const iendChunk = makeChunk("IEND", Buffer.alloc(0));
  return Buffer.concat([PNG_SIGNATURE, ihdrChunk, idatChunk, iendChunk]);
}

/** 构造一维面积加权盒式重采样查找表（严格可分离，数学等价于 2D 盒式面积加权）。 */
function buildAxisPlan(srcLen, dstLen) {
  const starts = new Int32Array(dstLen);
  const ends = new Int32Array(dstLen);
  const firstWeights = new Float64Array(dstLen);
  const lastWeights = new Float64Array(dstLen);
  const invSums = new Float64Array(dstLen);
  const scale = srcLen / dstLen;

  for (let d = 0; d < dstLen; d++) {
    const s0 = d * scale;
    const s1 = Math.min(srcLen, (d + 1) * scale);
    const i0 = Math.floor(s0);
    const i1 = Math.min(srcLen - 1, Math.ceil(s1) - 1);
    starts[d] = i0;
    ends[d] = i1;
    if (i0 === i1) {
      const w = s1 - s0;
      firstWeights[d] = w;
      lastWeights[d] = 0;
      invSums[d] = w > 0 ? 1 / w : 0;
    } else {
      const wFirst = (i0 + 1) - s0;
      const wLast = s1 - i1;
      const sum = s1 - s0;
      firstWeights[d] = wFirst;
      lastWeights[d] = wLast;
      invSums[d] = sum > 0 ? 1 / sum : 0;
    }
  }
  return { starts, ends, firstWeights, lastWeights, invSums };
}

/**
 * 可分离两阶段面积加权盒式缩放（水平 1D + 垂直 1D）：
 * 与 2D 面积加权等价，文字与 UI 线条清晰无锯齿，复杂度从 O(W*H*kx*ky) 降至 O(W*H)。
 */
function downscalePixels(image, targetW, targetH) {
  const { width: srcW, height: srcH, channels, pixels: src } = image;
  if (targetW === srcW && targetH === srcH) return image;

  const planX = buildAxisPlan(srcW, targetW);
  const planY = buildAxisPlan(srcH, targetH);

  // 阶段 1：水平缩放 srcW -> targetW（保留高度 srcH，存为 Float32Array 避免中间量化误差）
  const mid = new Float32Array(targetW * srcH * channels);
  const srcRowStride = srcW * channels;
  const midRowStride = targetW * channels;

  if (channels === 3) {
    for (let y = 0; y < srcH; y++) {
      const sRow = y * srcRowStride;
      const mRow = y * midRowStride;
      for (let dx = 0; dx < targetW; dx++) {
        const i0 = planX.starts[dx];
        const i1 = planX.ends[dx];
        const inv = planX.invSums[dx];
        let r = 0;
        let g = 0;
        let b = 0;
        if (i0 === i1) {
          const p = sRow + i0 * 3;
          r = src[p];
          g = src[p + 1];
          b = src[p + 2];
        } else {
          const wf = planX.firstWeights[dx];
          const p0 = sRow + i0 * 3;
          r = src[p0] * wf;
          g = src[p0 + 1] * wf;
          b = src[p0 + 2] * wf;
          for (let sx = i0 + 1; sx < i1; sx++) {
            const p = sRow + sx * 3;
            r += src[p];
            g += src[p + 1];
            b += src[p + 2];
          }
          const wl = planX.lastWeights[dx];
          const p1 = sRow + i1 * 3;
          r = (r + src[p1] * wl) * inv;
          g = (g + src[p1 + 1] * wl) * inv;
          b = (b + src[p1 + 2] * wl) * inv;
        }
        const mOff = mRow + dx * 3;
        mid[mOff] = r;
        mid[mOff + 1] = g;
        mid[mOff + 2] = b;
      }
    }
  } else {
    for (let y = 0; y < srcH; y++) {
      const sRow = y * srcRowStride;
      const mRow = y * midRowStride;
      for (let dx = 0; dx < targetW; dx++) {
        const i0 = planX.starts[dx];
        const i1 = planX.ends[dx];
        const inv = planX.invSums[dx];
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        if (i0 === i1) {
          const p = sRow + i0 * 4;
          r = src[p];
          g = src[p + 1];
          b = src[p + 2];
          a = src[p + 3];
        } else {
          const wf = planX.firstWeights[dx];
          const p0 = sRow + i0 * 4;
          r = src[p0] * wf;
          g = src[p0 + 1] * wf;
          b = src[p0 + 2] * wf;
          a = src[p0 + 3] * wf;
          for (let sx = i0 + 1; sx < i1; sx++) {
            const p = sRow + sx * 4;
            r += src[p];
            g += src[p + 1];
            b += src[p + 2];
            a += src[p + 3];
          }
          const wl = planX.lastWeights[dx];
          const p1 = sRow + i1 * 4;
          r = (r + src[p1] * wl) * inv;
          g = (g + src[p1 + 1] * wl) * inv;
          b = (b + src[p1 + 2] * wl) * inv;
          a = (a + src[p1 + 3] * wl) * inv;
        }
        const mOff = mRow + dx * 4;
        mid[mOff] = r;
        mid[mOff + 1] = g;
        mid[mOff + 2] = b;
        mid[mOff + 3] = a;
      }
    }
  }

  // 阶段 2：垂直缩放 srcH -> targetH
  const dst = new Uint8Array(targetW * targetH * channels);
  if (channels === 3) {
    for (let dy = 0; dy < targetH; dy++) {
      const i0 = planY.starts[dy];
      const i1 = planY.ends[dy];
      const inv = planY.invSums[dy];
      const wf = planY.firstWeights[dy];
      const wl = planY.lastWeights[dy];
      const dRow = dy * midRowStride;
      if (i0 === i1) {
        const mRow = i0 * midRowStride;
        for (let i = 0; i < midRowStride; i++) {
          const v = Math.round(mid[mRow + i]);
          dst[dRow + i] = v < 0 ? 0 : v > 255 ? 255 : v;
        }
      } else {
        const mRow0 = i0 * midRowStride;
        const mRow1 = i1 * midRowStride;
        for (let dx = 0; dx < targetW; dx++) {
          const col = dx * 3;
          let r = mid[mRow0 + col] * wf;
          let g = mid[mRow0 + col + 1] * wf;
          let b = mid[mRow0 + col + 2] * wf;
          for (let sy = i0 + 1; sy < i1; sy++) {
            const p = sy * midRowStride + col;
            r += mid[p];
            g += mid[p + 1];
            b += mid[p + 2];
          }
          r = Math.round((r + mid[mRow1 + col] * wl) * inv);
          g = Math.round((g + mid[mRow1 + col + 1] * wl) * inv);
          b = Math.round((b + mid[mRow1 + col + 2] * wl) * inv);
          dst[dRow + col] = r < 0 ? 0 : r > 255 ? 255 : r;
          dst[dRow + col + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
          dst[dRow + col + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
        }
      }
    }
  } else {
    for (let dy = 0; dy < targetH; dy++) {
      const i0 = planY.starts[dy];
      const i1 = planY.ends[dy];
      const inv = planY.invSums[dy];
      const wf = planY.firstWeights[dy];
      const wl = planY.lastWeights[dy];
      const dRow = dy * midRowStride;
      if (i0 === i1) {
        const mRow = i0 * midRowStride;
        for (let i = 0; i < midRowStride; i++) {
          const v = Math.round(mid[mRow + i]);
          dst[dRow + i] = v < 0 ? 0 : v > 255 ? 255 : v;
        }
      } else {
        const mRow0 = i0 * midRowStride;
        const mRow1 = i1 * midRowStride;
        for (let dx = 0; dx < targetW; dx++) {
          const col = dx * 4;
          let r = mid[mRow0 + col] * wf;
          let g = mid[mRow0 + col + 1] * wf;
          let b = mid[mRow0 + col + 2] * wf;
          let a = mid[mRow0 + col + 3] * wf;
          for (let sy = i0 + 1; sy < i1; sy++) {
            const p = sy * midRowStride + col;
            r += mid[p];
            g += mid[p + 1];
            b += mid[p + 2];
            a += mid[p + 3];
          }
          r = Math.round((r + mid[mRow1 + col] * wl) * inv);
          g = Math.round((g + mid[mRow1 + col + 1] * wl) * inv);
          b = Math.round((b + mid[mRow1 + col + 2] * wl) * inv);
          a = Math.round((a + mid[mRow1 + col + 3] * wl) * inv);
          dst[dRow + col] = r < 0 ? 0 : r > 255 ? 255 : r;
          dst[dRow + col + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
          dst[dRow + col + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
          dst[dRow + col + 3] = a < 0 ? 0 : a > 255 ? 255 : a;
        }
      }
    }
  }

  return { width: targetW, height: targetH, channels, pixels: dst };
}

/**
 * 预校验裁剪/缩放参数并判断是否需要进入像素编解码；
 * 无需裁剪与缩放时可直接走 0 拷贝快路径。
 */
export function planScreenshotProcessing(pngBuffer, { crop = null, maxWidth = null } = {}) {
  const header = readPngHeader(pngBuffer);
  const screenW = header.width;
  const screenH = header.height;

  const originX = crop ? crop.x : 0;
  const originY = crop ? crop.y : 0;
  const sourceW = crop ? crop.width : screenW;
  const sourceH = crop ? crop.height : screenH;

  if (originX < 0 || originY < 0 || sourceW < 1 || sourceH < 1 || originX + sourceW > screenW || originY + sourceH > screenH) {
    throw new PngError(400, "bad_request", `裁剪区域超出截图尺寸（${screenW}x${screenH}）。`);
  }

  const needsCrop = Boolean(crop && (originX !== 0 || originY !== 0 || sourceW !== screenW || sourceH !== screenH));
  const needsScale = Boolean(maxWidth && sourceW > maxWidth);

  return {
    screenW,
    screenH,
    originX,
    originY,
    sourceW,
    sourceH,
    needsCrop,
    needsScale,
    effectiveCrop: needsCrop ? { x: originX, y: originY, width: sourceW, height: sourceH } : null,
  };
}

/**
 * 对 PNG 执行可选裁剪与按 maxWidth 等比缩小。
 * 未裁剪且未触发缩小时走快路径，原样返回原始 PNG 字节流。
 */
export function processScreenshotPngCore(pngBuffer, { crop = null, maxWidth = null, level = 3 } = {}) {
  const plan = planScreenshotProcessing(pngBuffer, { crop, maxWidth });
  if (!plan.needsCrop && !plan.needsScale) {
    return {
      png: pngBuffer,
      screen: { width: plan.screenW, height: plan.screenH },
      origin: { x: 0, y: 0 },
      source: { width: plan.screenW, height: plan.screenH },
      output: { width: plan.screenW, height: plan.screenH },
      scale: 1,
      scaleX: 1,
      scaleY: 1,
    };
  }

  let img = decodePng(pngBuffer, plan.effectiveCrop);
  let outW = plan.sourceW;
  let outH = plan.sourceH;
  if (plan.needsScale) {
    outW = maxWidth;
    outH = Math.max(1, Math.round((plan.sourceH * outW) / plan.sourceW));
    img = downscalePixels(img, outW, outH);
  }
  const png = encodePng(img.pixels, img.width, img.height, img.channels, { level });
  const scaleX = Number((outW / plan.sourceW).toFixed(6));
  const scaleY = Number((outH / plan.sourceH).toFixed(6));
  return {
    png,
    screen: { width: plan.screenW, height: plan.screenH },
    origin: { x: plan.originX, y: plan.originY },
    source: { width: plan.sourceW, height: plan.sourceH },
    output: { width: outW, height: outH },
    scale: scaleX,
    scaleX,
    scaleY,
  };
}

// ---------- Worker 线程消息处理循环 ----------
if (!isMainThread && parentPort) {
  parentPort.on("message", (msg) => {
    if (!msg || typeof msg.id !== "number") return;
    try {
      const raw = msg.pngBuffer;
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      const processed = processScreenshotPngCore(buf, {
        crop: msg.crop ?? null,
        maxWidth: msg.maxWidth ?? null,
        level: msg.level ?? 3,
      });
      // 回传新编码的 PNG 底层独占 ArrayBuffer 走零拷贝 transfer（绝不转移 Node Buffer 共享池）
      const outPng = processed.png;
      const transferable = outPng.byteOffset === 0 && outPng.byteLength === outPng.buffer.byteLength
        ? new Uint8Array(outPng.buffer, 0, outPng.byteLength)
        : new Uint8Array(outPng);
      parentPort.postMessage(
        {
          id: msg.id,
          ok: true,
          result: {
            png: transferable,
            screen: processed.screen,
            origin: processed.origin,
            source: processed.source,
            output: processed.output,
            scale: processed.scale,
            scaleX: processed.scaleX,
            scaleY: processed.scaleY,
          },
        },
        [transferable.buffer],
      );
    } catch (err) {
      parentPort.postMessage({
        id: msg.id,
        ok: false,
        error: {
          status: typeof err?.status === "number" ? err.status : 500,
          code: typeof err?.code === "string" ? err.code : "screenshot_failed",
          message: String(err?.message || err),
        },
      });
    }
  });
}
