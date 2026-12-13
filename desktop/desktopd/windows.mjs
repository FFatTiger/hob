// 屏幕级非浏览器 GUI 窗口控制、裁剪/缩放截图与定向输入模块（P2B-4）。
// 所有 X11 命令通过 run(cmd, argv) 以独立参数执行，绝不经 shell 拼接。
// 截图裁剪与等比缩小复用 Node 22 内置 node:zlib 与 node:worker_threads（零额外依赖），
// 高分辨率图像处理运行在独立 Worker 线程，不阻塞 desktopd 主事件循环与 VNC/CDP 转发。
import os from "node:os";
import { Worker } from "node:worker_threads";
import {
  PngError,
  decodePng as decodePngCore,
  encodePng as encodePngCore,
  planScreenshotProcessing,
  processScreenshotPngCore,
  readPngHeader as readPngHeaderCore,
} from "./png-worker.mjs";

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

// ---------- PNG 读取 / 裁剪 / 等比缩小 / Worker 线程异步池 ----------

const PNG_WORKER_URL = new URL("./png-worker.mjs", import.meta.url);

function wrapPngError(err) {
  if (err instanceof WindowError) return err;
  if (err instanceof PngError || (err && typeof err.status === "number" && typeof err.code === "string")) {
    return new WindowError(err.status, err.code, String(err.message || err));
  }
  return new WindowError(500, "screenshot_failed", String(err?.message || err));
}

/** 快速读取 PNG IHDR 元信息（无需解压像素）。 */
export function readPngHeader(buf) {
  try {
    return readPngHeaderCore(buf);
  } catch (err) {
    throw wrapPngError(err);
  }
}

/** 解码非隔行 PNG（支持灰度/RGB/调色板/灰+透明/RGBA，1/2/4/8 位）为 RGB 或 RGBA 像素数组。 */
export function decodePng(buf, crop = null) {
  try {
    return decodePngCore(buf, crop);
  } catch (err) {
    throw wrapPngError(err);
  }
}

/** 编码 RGB(3) 或 RGBA(4) 像素数组为标准 PNG Buffer。 */
export function encodePng(pixels, width, height, channels = 3, opts) {
  try {
    return encodePngCore(pixels, width, height, channels, opts);
  } catch (err) {
    throw wrapPngError(err);
  }
}

/**
 * 同步执行 PNG 裁剪与等比缩小（保留供单元测试与直接调用）。
 * 服务端在线截图请使用 processScreenshotPngAsync / worker pool，避免阻塞主事件循环。
 */
export function processScreenshotPng(pngBuffer, opts = {}) {
  try {
    return processScreenshotPngCore(pngBuffer, opts);
  } catch (err) {
    throw wrapPngError(err);
  }
}

/**
 * 创建受限并发的 PNG 处理 Worker 线程池：
 * - 无需裁剪和缩放时在主线程 O(1) 走快路径原样返回，零 Worker 开销；
 * - 需要裁剪/缩放时交由后台 Worker 线程异步处理，彻底避免阻塞 desktopd 主事件循环；
 * - 限制最大并发 Worker 数与等待队列深度，防止高分屏并发截图撑爆内存；
 * - Worker 空闲自动退出并 unref()，不阻碍进程正常退出。
 */
export function createScreenshotWorkerPool({
  maxWorkers = 2,
  maxQueue = 16,
  idleTimeoutMs = 15_000,
  taskTimeoutMs = 30_000,
} = {}) {
  const slots = new Set();
  const queue = [];
  let closed = false;
  let nextTaskId = 1;

  function clearIdleTimer(slot) {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
  }

  function scheduleIdleTimer(slot) {
    clearIdleTimer(slot);
    if (idleTimeoutMs <= 0 || closed) return;
    slot.idleTimer = setTimeout(() => {
      if (slot.busy) return;
      terminateSlot(slot);
    }, idleTimeoutMs);
    slot.idleTimer.unref?.();
  }

  function terminateSlot(slot) {
    clearIdleTimer(slot);
    slots.delete(slot);
    try {
      void slot.worker.terminate();
    } catch {}
  }

  function finishTask(slot, task, err, result) {
    if (task.settled) return;
    task.settled = true;
    if (task.timer) clearTimeout(task.timer);
    if (slot.current === task) {
      slot.current = null;
      slot.busy = false;
    }
    if (err) task.reject(err);
    else task.resolve(result);
    if (!closed && slots.has(slot) && !slot.exited) {
      if (queue.length > 0) dispatchToSlot(slot, queue.shift());
      else scheduleIdleTimer(slot);
    } else if (!closed) {
      pumpQueue();
    }
  }

  function spawnSlot() {
    // 显式清空 execArgv，避免继承父进程的 --input-type=module / --test 等参数导致 Worker 启动失败
    const worker = new Worker(PNG_WORKER_URL, { execArgv: [] });
    worker.unref();
    const slot = { worker, busy: false, exited: false, current: null, idleTimer: null };
    slots.add(slot);

    worker.on("message", (msg) => {
      const task = slot.current;
      if (!task || !msg || msg.id !== task.id) return;
      if (msg.ok && msg.result) {
        const rawOut = msg.result.png;
        const png = Buffer.isBuffer(rawOut)
          ? rawOut
          : Buffer.from(rawOut.buffer, rawOut.byteOffset, rawOut.byteLength);
        finishTask(slot, task, null, { ...msg.result, png });
      } else {
        const errInfo = msg.error || {};
        finishTask(
          slot,
          task,
          new WindowError(
            typeof errInfo.status === "number" ? errInfo.status : 500,
            typeof errInfo.code === "string" ? errInfo.code : "screenshot_failed",
            String(errInfo.message || "截图处理失败。"),
          ),
        );
      }
    });

    const handleWorkerFailure = (reason) => {
      slot.exited = true;
      const task = slot.current;
      terminateSlot(slot);
      if (task) {
        finishTask(slot, task, new WindowError(500, "screenshot_failed", reason));
      } else if (!closed) {
        pumpQueue();
      }
    };

    worker.on("error", (err) => handleWorkerFailure(`截图处理线程异常：${err?.message || err}`));
    worker.on("exit", (code) => {
      if (slot.exited) return;
      handleWorkerFailure(code === 0 ? "截图处理线程已退出。" : `截图处理线程意外退出（code=${code}）。`);
    });

    return slot;
  }

  function dispatchToSlot(slot, task) {
    clearIdleTimer(slot);
    slot.busy = true;
    slot.current = task;
    task.timer = setTimeout(() => {
      slot.exited = true;
      terminateSlot(slot);
      finishTask(slot, task, new WindowError(504, "screenshot_timeout", "截图裁剪/缩放处理超时。"));
    }, taskTimeoutMs);
    task.timer.unref?.();
    try {
      slot.worker.postMessage({
        id: task.id,
        pngBuffer: task.pngBuffer,
        crop: task.crop,
        maxWidth: task.maxWidth,
        level: task.level,
      });
    } catch (err) {
      slot.exited = true;
      terminateSlot(slot);
      finishTask(slot, task, new WindowError(500, "screenshot_failed", `向截图处理线程发送数据失败：${err?.message || err}`));
    }
  }

  function pumpQueue() {
    if (closed || queue.length === 0) return;
    for (const slot of slots) {
      if (!slot.busy && !slot.exited && queue.length > 0) {
        dispatchToSlot(slot, queue.shift());
      }
    }
    while (queue.length > 0 && slots.size < maxWorkers) {
      const slot = spawnSlot();
      dispatchToSlot(slot, queue.shift());
    }
  }

  async function process(pngBuffer, { crop = null, maxWidth = null, level = 3 } = {}) {
    let plan;
    try {
      plan = planScreenshotProcessing(pngBuffer, { crop, maxWidth });
    } catch (err) {
      throw wrapPngError(err);
    }

    // 无需裁剪且无需缩小：主线程零拷贝直出，不唤醒 Worker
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

    if (closed) {
      throw new WindowError(503, "screenshot_closed", "截图处理服务正在关闭。");
    }
    if (queue.length >= maxQueue) {
      throw new WindowError(503, "screenshot_busy", "当前高分辨率截图处理任务过多，请稍后重试。");
    }

    return await new Promise((resolve, reject) => {
      const task = {
        id: nextTaskId++,
        pngBuffer,
        crop: plan.effectiveCrop,
        maxWidth: plan.needsScale ? maxWidth : null,
        level,
        settled: false,
        timer: null,
        resolve,
        reject,
      };
      queue.push(task);
      pumpQueue();
    });
  }

  async function close() {
    if (closed) return;
    closed = true;
    while (queue.length > 0) {
      const task = queue.shift();
      if (!task.settled) {
        task.settled = true;
        task.reject(new WindowError(503, "screenshot_closed", "截图处理服务正在关闭。"));
      }
    }
    const terminations = [];
    for (const slot of [...slots]) {
      clearIdleTimer(slot);
      slot.exited = true;
      const task = slot.current;
      slot.current = null;
      slot.busy = false;
      if (task && !task.settled) {
        task.settled = true;
        if (task.timer) clearTimeout(task.timer);
        task.reject(new WindowError(503, "screenshot_closed", "截图处理服务正在关闭。"));
      }
      slots.delete(slot);
      terminations.push(slot.worker.terminate().catch(() => {}));
    }
    await Promise.allSettled(terminations);
  }

  return {
    process,
    close,
    stats: () => ({ workers: slots.size, busy: [...slots].filter((s) => s.busy).length, queued: queue.length }),
  };
}

let defaultWorkerPool = null;

/** 异步非阻塞处理 PNG 裁剪与等比缩小（复用模块级懒启动 Worker 池）。 */
export function processScreenshotPngAsync(pngBuffer, opts = {}) {
  if (!defaultWorkerPool) {
    defaultWorkerPool = createScreenshotWorkerPool();
  }
  return defaultWorkerPool.process(pngBuffer, opts);
}

export async function closeDefaultScreenshotWorkers() {
  if (!defaultWorkerPool) return;
  const pool = defaultWorkerPool;
  defaultWorkerPool = null;
  await pool.close();
}

// ---------- X11 输出解析 ----------

const WMCTRL_PREFIX_RE = /^\s*(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(.*)$/;
const STANDARD_HOST_PROBE_RE = /^(\S+\.\S+)(\s{2,})(\S+)(?:\s|$)/;

function hasBalancedParens(str) {
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "(") depth++;
    else if (str[i] === ")" && depth > 0) depth--;
  }
  return depth === 0;
}

function readNextToken(str, fromIndex) {
  let i = fromIndex;
  while (i < str.length && (str[i] === " " || str[i] === "\t")) i++;
  const gapLen = i - fromIndex;
  if (i >= str.length) return null;
  const start = i;
  while (i < str.length && str[i] !== " " && str[i] !== "\t") i++;
  return { token: str.slice(start, i), start, end: i, gapLen };
}

/**
 * 从 fromIndex 起寻找满足括号平衡（depth === 0）后包含 '.' 的第一个完整非空词尾，
 * 用于准确识别如 "google-chrome (/data/profiles/shared-a).hob-shared-a" 的含空格 WM_CLASS。
 */
function findBalancedDottedClassEnd(rest) {
  let depth = 0;
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && (rest[i] === " " || rest[i] === "\t")) i++;
    if (i >= rest.length) break;
    const tokStart = i;
    let sawDotAtZero = false;
    while (i < rest.length && rest[i] !== " " && rest[i] !== "\t") {
      const ch = rest[i];
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (ch === "." && depth === 0 && i > tokStart && i + 1 < rest.length && rest[i + 1] !== " " && rest[i + 1] !== "\t") {
        sawDotAtZero = true;
      }
      i++;
    }
    if (depth === 0 && sawDotAtZero) return i;
  }
  return -1;
}

/** 在 startFrom 之后寻找第一个命中 knownHosts 的独立 token（且之前未出现作为 host 占位的 N/A）。 */
function findKnownHostToken(rest, startFrom, knownHosts, { allowNA = false } = {}) {
  if (!knownHosts.size && !allowNA) return null;
  let pos = startFrom;
  while (pos < rest.length) {
    const next = readNextToken(rest, pos);
    if (!next) return null;
    if (next.token === "N/A") {
      return allowNA ? next : null;
    }
    if (knownHosts.has(next.token)) return next;
    pos = next.end;
  }
  return null;
}

function splitWmctrlTail(rest, knownHosts) {
  const first = readNextToken(rest, 0);
  if (!first) return { wmClass: "", host: "", title: "" };

  const finalize = (rawClass, hostTok) => {
    const cleanClass = rawClass.trim();
    const wmClass = cleanClass === "N/A" ? "" : cleanClass;
    if (!hostTok) return { wmClass, host: "", title: "" };
    const host = hostTok.token === "N/A" ? "" : hostTok.token;
    const title = rest.slice(hostTok.end).trim();
    return { wmClass, host, title };
  };

  // Case A: 无 WM_CLASS（N/A）
  if (first.token === "N/A") {
    return finalize("", readNextToken(rest, first.end));
  }

  // Case B: 首 token 已是完整的 <instance>.<class> 且括号平衡（绝大多数普通窗口）
  if (first.token.includes(".") && hasBalancedParens(first.token)) {
    const second = readNextToken(rest, first.end);
    if (!second) return finalize(first.token, null);
    if (second.token === "N/A" || knownHosts.has(second.token) || second.gapLen >= 2) {
      return finalize(first.token, second);
    }
    // wmctrl 使用 %-20s 填充：若首 token 长度 < 20 却仅隔 1 空格，说明空白属于 WM_CLASS 内部（如 "code.Code - Insiders"）
    if (first.token.length < 20 && knownHosts.size > 0) {
      const hostTok = findKnownHostToken(rest, second.end, knownHosts);
      if (hostTok) return finalize(rest.slice(0, hostTok.start), hostTok);
    }
    return finalize(first.token, second);
  }

  // Case C: 首 token 不含 '.' 或括号未闭合（如真实 Chrome "google-chrome (/data/profiles/shared-a).hob-shared-a"）
  const classEnd = findBalancedDottedClassEnd(rest);
  if (classEnd > 0) {
    const afterClass = readNextToken(rest, classEnd);
    if (!afterClass) return finalize(rest.slice(0, classEnd), null);
    if (afterClass.token === "N/A" || knownHosts.has(afterClass.token) || knownHosts.size === 0 || afterClass.gapLen >= 2) {
      return finalize(rest.slice(0, classEnd), afterClass);
    }
    // 若未遇到 " ).class " 这类显式闭合路径类，允许在有限类名后缀内匹配已知主机名（如 "code - insiders.Code - Insiders"）
    const candidatePrefix = rest.slice(0, classEnd);
    if (!/\)\.\S+$/.test(candidatePrefix)) {
      const hostTok = findKnownHostToken(rest, afterClass.end, knownHosts);
      if (hostTok) return finalize(rest.slice(0, hostTok.start), hostTok);
    }
    return finalize(candidatePrefix, afterClass);
  }

  // 兜底：若能唯一命中已知主机名（或 N/A），以之切分；否则保守退回标准首 token + host
  const fallbackHost = findKnownHostToken(rest, first.end, knownHosts, { allowNA: true });
  if (fallbackHost) return finalize(rest.slice(0, fallbackHost.start), fallbackHost);
  return finalize(first.token, readNextToken(rest, first.end));
}

export function parseWmctrlOutput(text, { hostname = "" } = {}) {
  const rawLines = [];
  const knownHosts = new Set();
  const explicitHost = typeof hostname === "string" ? hostname.trim() : "";
  if (explicitHost && explicitHost !== "N/A" && !/\s/.test(explicitHost)) {
    knownHosts.add(explicitHost);
  }

  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, "").trimEnd();
    if (!line.trim()) continue;
    const m = WMCTRL_PREFIX_RE.exec(line);
    if (!m) continue;
    const id = normalizeX11WindowId(m[1]);
    if (!id) continue;
    const rest = m[8] ?? "";
    // 从无空格的标准行收集同屏主机名作为上下文辅助，避免空格 WM_CLASS 误切
    const probe = STANDARD_HOST_PROBE_RE.exec(rest);
    if (probe && hasBalancedParens(probe[1]) && probe[3] !== "N/A") {
      knownHosts.add(probe[3]);
    }
    rawLines.push({ m, id, rest });
  }

  const entries = [];
  for (const { m, id, rest } of rawLines) {
    const { wmClass, host, title } = splitWmctrlTail(rest, knownHosts);
    entries.push({
      id,
      desktop: Number.parseInt(m[2], 10),
      pid: Number.parseInt(m[3], 10),
      x: Number.parseInt(m[4], 10),
      y: Number.parseInt(m[5], 10),
      width: Number.parseInt(m[6], 10),
      height: Number.parseInt(m[7], 10),
      wmClass,
      host,
      title,
    });
  }
  return entries;
}

/**
 * 解析 xprop 输出的引号字符串列表（如 WM_CLASS(STRING) = "a", "b" 或 _NET_WM_NAME(UTF8_STRING) = "..."）。
 * 正确处理引号内的逗号、\"、\\、\n/\r/\t 及非 UTF-8 locale 下 xprop 输出的八进制 UTF-8 字节转义（如 \344\270\255）。
 */
export function parseXpropQuotedStrings(rhs) {
  const s = String(rhs || "");
  const results = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && s[i] !== "\"") i++;
    if (i >= s.length) break;
    i++; // skip opening quote
    const bytes = [];
    while (i < s.length) {
      const ch = s[i];
      if (ch === "\"") {
        i++;
        break;
      }
      if (ch === "\\" && i + 1 < s.length) {
        const next = s[i + 1];
        if (next >= "0" && next <= "7") {
          let oct = next;
          let j = i + 2;
          while (j < s.length && oct.length < 3 && s[j] >= "0" && s[j] <= "7") {
            oct += s[j];
            j++;
          }
          bytes.push(Number.parseInt(oct, 8) & 0xff);
          i = j;
          continue;
        }
        if (next === "n") bytes.push(0x0a);
        else if (next === "r") bytes.push(0x0d);
        else if (next === "t") bytes.push(0x09);
        else if (next === "\"") bytes.push(0x22);
        else if (next === "\\") bytes.push(0x5c);
        else {
          for (const b of Buffer.from(next, "utf8")) bytes.push(b);
        }
        i += 2;
        continue;
      }
      // 读取完整 Unicode 码点（含代理对如 Emoji）并按 UTF-8 编码写入字节数组
      const cp = s.codePointAt(i);
      const step = cp > 0xffff ? 2 : 1;
      for (const b of Buffer.from(s.slice(i, i + step), "utf8")) bytes.push(b);
      i += step;
    }
    results.push(Buffer.from(bytes).toString("utf8"));
  }
  return results;
}

export function parseXpropWindowProps(text) {
  const raw = String(text || "");
  const types = [];
  const states = [];
  let icccmState = null;
  let wmClass = null;
  let netWmName = null;
  let wmName = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let m = /^_NET_WM_WINDOW_TYPE\([^)]+\)\s*=\s*(.+)$/.exec(line);
    if (m) {
      for (const atom of m[1].split(",")) {
        const clean = atom.trim();
        if (clean) types.push(clean);
      }
      continue;
    }
    m = /^_NET_WM_STATE\([^)]+\)\s*=\s*(.+)$/.exec(line);
    if (m) {
      for (const atom of m[1].split(",")) {
        const clean = atom.trim();
        if (clean) states.push(clean);
      }
      continue;
    }
    m = /^window state:\s*(Normal|Iconic|Withdrawn)\b/i.exec(line);
    if (m) {
      icccmState = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
      continue;
    }
    m = /^WM_CLASS\([^)]+\)\s*=\s*(.+)$/.exec(line);
    if (m) {
      const parts = parseXpropQuotedStrings(m[1]);
      if (parts.length >= 2) {
        const inst = parts[0];
        const cls = parts[1];
        wmClass = inst && cls ? `${inst}.${cls}` : (inst || cls || "");
      } else if (parts.length === 1) {
        wmClass = parts[0];
      }
      continue;
    }
    m = /^_NET_WM_NAME\([^)]+\)\s*=\s*(.+)$/.exec(line);
    if (m) {
      const parts = parseXpropQuotedStrings(m[1]);
      if (parts.length > 0) netWmName = parts[0];
      continue;
    }
    m = /^WM_NAME\([^)]+\)\s*=\s*(.+)$/.exec(line);
    if (m) {
      const parts = parseXpropQuotedStrings(m[1]);
      if (parts.length > 0) wmName = parts[0];
      continue;
    }
  }

  let title = null;
  if (netWmName !== null && netWmName !== "") title = netWmName;
  else if (wmName !== null && wmName !== "") title = wmName;
  else if (netWmName !== null || wmName !== null) title = "";

  return { types, states, icccmState, wmClass, title, netWmName, wmName };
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
  screenshotWorkerPool = null,
  getHostname = () => os.hostname(),
}) {
  const ownsWorkerPool = !screenshotWorkerPool;
  const workerPool = screenshotWorkerPool || createScreenshotWorkerPool();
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
    const rawEntries = parseWmctrlOutput(listed.out, { hostname: getHostname() });
    const activeWindowId = await getActiveWindowId();

    const windows = [];
    for (const entry of rawEntries) {
      const propRes = await run(
        "xprop",
        ["-id", entry.id, "_NET_WM_WINDOW_TYPE", "_NET_WM_STATE", "WM_STATE", "WM_CLASS", "_NET_WM_NAME", "WM_NAME"],
        { timeoutMs: 5000 },
      );
      // 窗口在两次查询之间已关闭（BadWindow）：安静跳过
      if (propRes.code !== 0) {
        const msg = `${propRes.err || ""}\n${propRes.out || ""}`;
        if (/BadWindow|no such window/i.test(msg)) continue;
      }
      const props = propRes.code === 0
        ? parseXpropWindowProps(propRes.out)
        : { types: [], states: [], icccmState: null, wmClass: null, title: null, netWmName: null, wmName: null };

      // 优先采用 X11 权威属性 WM_CLASS 与 _NET_WM_NAME/WM_NAME（天然不含容器主机名、支持含空格类名与 UTF-8），
      // 若窗口或旧 mock 未提供则回退到 parseWmctrlOutput 的解析结果。
      const effectiveEntry = {
        ...entry,
        wmClass: props.wmClass !== null ? props.wmClass : entry.wmClass,
        title: props.title !== null ? props.title : entry.title,
      };

      if (!includeAll && isSystemOrHiddenWindow(effectiveEntry, props)) continue;

      const minimized = props.states.includes("_NET_WM_STATE_HIDDEN") || props.icccmState === "Iconic";
      const maximized = props.states.includes("_NET_WM_STATE_MAXIMIZED_VERT") && props.states.includes("_NET_WM_STATE_MAXIMIZED_HORZ");

      // 用 xdotool getwindowgeometry --shell 获取真实屏幕坐标，避免 Openbox 下 wmctrl -G 重复累加标题栏偏移
      let x = effectiveEntry.x;
      let y = effectiveEntry.y;
      let width = effectiveEntry.width;
      let height = effectiveEntry.height;
      const geomRes = await run("xdotool", ["getwindowgeometry", "--shell", effectiveEntry.id], { timeoutMs: 5000 });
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

      const active = Boolean(activeWindowId && activeWindowId === effectiveEntry.id && !minimized);
      windows.push({
        id: effectiveEntry.id,
        title: effectiveEntry.title,
        wmClass: effectiveEntry.wmClass,
        pid: effectiveEntry.pid,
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

    // 阶段 1：X11 采集（仅聚焦指定窗口时进同屏串行队列；若已是活跃非最小化窗口则跳过冗余聚焦与重绘等待）
    const capturePhase = async () => {
      let targetWindow = null;
      if (opts.windowId) {
        const initial = await resolveTargetWindow(opts.windowId);
        if (!opts.focus) {
          targetWindow = initial;
          if (targetWindow.minimized) {
            throw new WindowError(409, "window_minimized", `窗口 ${targetWindow.id} 处于最小化状态，无法截图；请先聚焦或省略 focus=0。`);
          }
        } else if (initial.active && !initial.minimized) {
          // 活跃且未最小化的窗口免去冗余 wmctrl 切换和 80ms 等待，直接抓图
          targetWindow = initial;
        } else {
          targetWindow = await focusWindowUnlocked(opts.windowId);
          if (targetWindow.minimized) {
            throw new WindowError(409, "window_minimized", `窗口 ${targetWindow.id} 处于最小化状态，无法截图；请先聚焦或省略 focus=0。`);
          }
          await sleep(80);
        }
      }

      const rawPng = await captureRawPng();
      const header = readPngHeader(rawPng);

      let crop = null;
      if (targetWindow) {
        // 截前再次确认窗口未在等待期被挪动或消失（若已消失直接报错）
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

      return { rawPng, targetWindow, crop };
    };

    // 仅在需要聚焦同步时占用 inputQueue，拿到原始 PNG 后立即释放队列，避免图像处理阻塞后续输入
    const { rawPng, targetWindow, crop } = opts.windowId && opts.focus
      ? await enqueueInput(capturePhase)
      : await capturePhase();

    // 阶段 2：在独立 Worker 线程异步完成 PNG 裁剪/等比缩小/编码，不阻塞 desktopd 主事件循环
    const processed = await workerPool.process(rawPng, { crop, maxWidth: opts.maxWidth });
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
    close: async () => {
      if (ownsWorkerPool) await workerPool.close();
    },
  };
}
