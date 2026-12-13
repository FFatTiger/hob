import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import {
  createScreenshotWorkerPool,
  createWindowController,
  decodePng,
  encodeHeaderJson,
  encodePng,
  isSystemOrHiddenWindow,
  parseWindowId,
  parseWmctrlOutput,
  parseXdotoolGeometryShell,
  parseXpropQuotedStrings,
  parseXpropWindowProps,
  processScreenshotPng,
  readPngHeader,
  translateWindowActions,
  validateGeometryPayload,
  validateInputPayload,
} from "../desktopd/windows.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../desktopd/server.mjs");

function cleanProxyEnv(base = process.env) {
  const env = { ...base };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    delete env[key];
  }
  return env;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function dockTokenFor(masterToken, id) {
  return crypto.createHmac("sha256", Buffer.from(masterToken, "utf8")).update(`dock:${id}`).digest("hex");
}

function writeExecutable(file, content) {
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时：${label}${lastErr ? ` (${lastErr.message})` : ""}`);
}

/** 构造四象限不同颜色的真实 PNG（用于精确校验裁剪与等比缩小像素）。 */
function makeQuadrantPng(width, height) {
  const pixels = new Uint8Array(width * height * 3);
  const halfX = Math.floor(width / 2);
  const halfY = Math.floor(height / 2);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 3;
      if (x < halfX && y < halfY) {
        // 左上：红
        pixels[off] = 220; pixels[off + 1] = 20; pixels[off + 2] = 20;
      } else if (x >= halfX && y < halfY) {
        // 右上：绿
        pixels[off] = 20; pixels[off + 1] = 200; pixels[off + 2] = 40;
      } else if (x < halfX && y >= halfY) {
        // 左下：蓝
        pixels[off] = 30; pixels[off + 1] = 60; pixels[off + 2] = 230;
      } else {
        // 右下：黄
        pixels[off] = 240; pixels[off + 1] = 220; pixels[off + 2] = 20;
      }
    }
  }
  return encodePng(pixels, width, height, 3);
}

function pixelAt(decoded, x, y) {
  const off = (y * decoded.width + x) * decoded.channels;
  return [decoded.pixels[off], decoded.pixels[off + 1], decoded.pixels[off + 2]];
}

// ---------- 纯单元测试 ----------

test("窗口 ID 校验与规范化：拒绝非十六进制、参数注入与空值", () => {
  assert.equal(parseWindowId("0x1c00004"), "0x01c00004");
  assert.equal(parseWindowId("0X00AB12CD"), "0x00ab12cd");
  for (const bad of ["", "12345", "--sync", "0x1; rm -rf /", "0x0", "0xzz", null, 42]) {
    assert.throws(() => parseWindowId(bad), (err) => err.status === 400 && err.code === "invalid_window_id");
  }
});

test("wmctrl/xprop/xdotool 解析与系统窗口过滤", () => {
  const wmctrlOut = [
    "0x00800003 -1 101   0   764 1280 36  tint2.Tint2                  host tint2",
    "0x00800009 -1 102   0     0 1280 800 pcmanfm.Pcmanfm              host desktop",
    "0x01c00004  0 1423 140   60 1000 680 soffice.bin.libreoffice-writer host 未命名文档 - LibreOffice",
    "0x01c00010  0 1500  80   80  640 480 mousepad.Mousepad            host notes.txt",
  ].join("\n");
  const rows = parseWmctrlOutput(wmctrlOut);
  assert.equal(rows.length, 4);
  assert.equal(rows[2].title, "未命名文档 - LibreOffice");
  assert.equal(rows[2].wmClass, "soffice.bin.libreoffice-writer");

  const dockProps = parseXpropWindowProps(`
_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_DOCK
_NET_WM_STATE(ATOM) = _NET_WM_STATE_SKIP_TASKBAR, _NET_WM_STATE_STICKY
WM_STATE(WM_STATE):
        window state: Normal
`);
  assert.equal(isSystemOrHiddenWindow(rows[0], dockProps), true);

  const desktopProps = parseXpropWindowProps(`
_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_DESKTOP
WM_STATE(WM_STATE):
        window state: Normal
`);
  assert.equal(isSystemOrHiddenWindow(rows[1], desktopProps), true);

  const withdrawnProps = parseXpropWindowProps(`
_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL
WM_STATE(WM_STATE):
        window state: Withdrawn
`);
  assert.equal(isSystemOrHiddenWindow(rows[2], withdrawnProps), true);

  const minimizedProps = parseXpropWindowProps(`
_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL
_NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN
WM_STATE(WM_STATE):
        window state: Iconic
`);
  assert.equal(isSystemOrHiddenWindow(rows[3], minimizedProps), false);

  assert.deepEqual(
    parseXdotoolGeometryShell("WINDOW=29360132\nX=140\nY=60\nWIDTH=1000\nHEIGHT=680\nSCREEN=0\n"),
    { x: 140, y: 60, width: 1000, height: 680 },
  );
});

test("纯 JS PNG 裁剪、等比缩小与快路径直出验证", () => {
  const full = makeQuadrantPng(400, 200);

  // 无裁剪无缩放走快路径，原样返回 Buffer
  const pass = processScreenshotPng(full);
  assert.equal(pass.png, full);
  assert.equal(pass.scale, 1);
  assert.deepEqual(pass.origin, { x: 0, y: 0 });
  assert.deepEqual(pass.output, { width: 400, height: 200 });

  // 裁剪右下黄色象限 (220, 110, 160x80)
  const cropped = processScreenshotPng(full, { crop: { x: 220, y: 110, width: 160, height: 80 } });
  assert.deepEqual(cropped.origin, { x: 220, y: 110 });
  assert.deepEqual(cropped.source, { width: 160, height: 80 });
  assert.deepEqual(cropped.output, { width: 160, height: 80 });
  assert.equal(cropped.scale, 1);
  const decCropped = decodePng(cropped.png);
  assert.equal(decCropped.width, 160);
  assert.equal(decCropped.height, 80);
  assert.deepEqual(pixelAt(decCropped, 10, 10), [240, 220, 20]);

  // 裁剪并按 maxWidth=80 等比缩小 0.5x
  const scaled = processScreenshotPng(full, { crop: { x: 20, y: 20, width: 160, height: 80 }, maxWidth: 80 });
  assert.deepEqual(scaled.origin, { x: 20, y: 20 });
  assert.deepEqual(scaled.source, { width: 160, height: 80 });
  assert.deepEqual(scaled.output, { width: 80, height: 40 });
  assert.equal(scaled.scale, 0.5);
  assert.equal(scaled.scaleX, 0.5);
  assert.equal(scaled.scaleY, 0.5);
  const decScaled = decodePng(scaled.png);
  assert.equal(decScaled.width, 80);
  assert.equal(decScaled.height, 40);
  assert.deepEqual(pixelAt(decScaled, 5, 5), [220, 20, 20]);

  // ASCII 安全 HTTP 头序列化可承载中文标题并无损反序列化
  const headerStr = encodeHeaderJson({ window: { id: "0x01c00004", title: "中文窗口 · 测试" } });
  assert.equal(/[^\x20-\x7e]/.test(headerStr), false);
  assert.deepEqual(JSON.parse(headerStr), { window: { id: "0x01c00004", title: "中文窗口 · 测试" } });
});

test("几何参数与窗口相对坐标校验拒绝越界及非法组合", () => {
  assert.throws(() => validateGeometryPayload({}, 1280, 800), (e) => e.status === 400);
  assert.throws(() => validateGeometryPayload({ state: "minimized", x: 10 }, 1280, 800), (e) => e.status === 400);
  assert.throws(() => validateGeometryPayload({ state: "maximized", width: 500 }, 1280, 800), (e) => e.status === 400);
  assert.throws(() => validateGeometryPayload({ width: 0 }, 1280, 800), (e) => e.status === 400);
  assert.throws(() => validateGeometryPayload({ x: 1280 }, 1280, 800), (e) => e.status === 400);
  assert.deepEqual(validateGeometryPayload({ x: 100, y: 50, width: 600, height: 400 }, 1280, 800), {
    x: 100, y: 50, width: 600, height: 400, state: undefined,
  });

  // coordSpace=window 缺 windowId 被拒
  assert.ok(validateInputPayload({ coordSpace: "window", actions: [{ type: "click", x: 10, y: 10 }] }, 1280, 800).error);
  // 超出窗口尺寸被拒，不误点其他窗口
  assert.throws(
    () => translateWindowActions([{ type: "click", x: 300, y: 20 }], { id: "0x01000001", x: 100, y: 50, width: 300, height: 200 }, 1280, 800),
    (e) => e.status === 400 && e.code === "coord_out_of_window",
  );
  // 合法窗口相对坐标换算为屏幕绝对坐标
  assert.deepEqual(
    translateWindowActions(
      [
        { type: "click", x: 30, y: 20 },
        { type: "drag", from: { x: 10, y: 10 }, to: { x: 50, y: 60 } },
      ],
      { id: "0x01000001", x: 100, y: 50, width: 300, height: 200 },
      1280,
      800,
    ),
    [
      { type: "click", x: 130, y: 70 },
      { type: "drag", from: { x: 110, y: 60 }, to: { x: 150, y: 110 } },
    ],
  );
});

// ---------- desktopd 全链路进程级集成测试（多屏、权限、窗口过期、中文粘贴、裁剪缩放） ----------

function createWindowMockBin(rootDir, dataDir, stateFile, logFile, pngFile) {
  const binDir = path.join(rootDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });

  // 避免绑定固定 5901，不与 multi-screen.test.mjs 抢端口
  writeExecutable(
    path.join(binDir, "Xtigervnc"),
    `#!/usr/bin/env node
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
`,
  );

  writeExecutable(
    path.join(binDir, "dbus-daemon"),
    `#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
const addrArg = process.argv.slice(2).find((a) => a.startsWith("--address=")) || "";
const sockPath = addrArg.replace(/^--address=unix:path=/, "");
try { fs.rmSync(sockPath, { force: true }); } catch {}
const srv = net.createServer(() => {});
srv.listen(sockPath);
const stop = () => srv.close(() => { try { fs.rmSync(sockPath, { force: true }); } catch {} process.exit(0); });
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`,
  );

  for (const daemon of ["openbox", "tint2"]) {
    writeExecutable(
      path.join(binDir, daemon),
      `#!/usr/bin/env node
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
`,
    );
  }

  writeExecutable(path.join(binDir, "hsetroot"), "#!/bin/sh\nexit 0\n");
  writeExecutable(path.join(binDir, "sudo"), "#!/bin/sh\nexit 1\n");
  writeExecutable(
    path.join(binDir, "localedef"),
    `#!/bin/sh
if [ "$1" = "--list-archive" ]; then
  printf 'zh_CN.utf8\\nen_US.utf8\\n'
fi
exit 0
`,
  );

  // 有状态的跨 DISPLAY Mock X11 工具集（记录每条独立 argv 与 DISPLAY）
  const commonHeader = `#!/usr/bin/env node
import fs from "node:fs";
const STATE_FILE = ${JSON.stringify(stateFile)};
const LOG_FILE = ${JSON.stringify(logFile)};
const PNG_FILE = ${JSON.stringify(pngFile)};
const DISPLAY = process.env.DISPLAY || "";
const SCREEN = process.env.DESKTOP_SCREEN || "";
const ARGS = process.argv.slice(2);
function readState() {
  return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
}
function writeState(st) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
}
function logCall(cmd, extra = {}) {
  fs.appendFileSync(LOG_FILE, JSON.stringify({ cmd, args: ARGS, display: DISPLAY, screen: SCREEN, ...extra }) + "\\n");
}
function normId(raw) {
  const n = /^0x/i.test(raw) ? parseInt(raw.slice(2), 16) : parseInt(raw, 10);
  return "0x" + n.toString(16).padStart(8, "0");
}
function displayState(st) {
  return st.displays[DISPLAY] || { activeWindowId: null, clipboard: "", windows: [] };
}
`;

  writeExecutable(
    path.join(binDir, "wmctrl"),
    `${commonHeader}
logCall("wmctrl");
const st = readState();
const d = displayState(st);
if (ARGS[0] === "-lGpx") {
  for (const w of d.windows) {
    // 刻意在 wmctrl -G 输出里加上 +24 标题栏误差，验证 windows.mjs 优先采用 xdotool getwindowgeometry 真实坐标
    const fakeY = w.wmctrlY !== undefined ? w.wmctrlY : w.y;
    process.stdout.write(\`\${w.id} \${w.desktop ?? 0} \${w.pid ?? 100} \${w.x} \${fakeY} \${w.width} \${w.height} \${w.wmClass || "N/A"} host \${w.title}\\n\`);
  }
  process.exit(0);
}
if (ARGS[0] === "-i" && ARGS[1] === "-a" && ARGS[2]) {
  const id = normId(ARGS[2]);
  const w = d.windows.find((item) => item.id === id);
  if (!w) { process.stderr.write("BadWindow\\n"); process.exit(1); }
  w.minimized = false;
  d.activeWindowId = id;
  writeState(st);
  process.exit(0);
}
if (ARGS[0] === "-i" && ARGS[1] === "-r" && ARGS[2] && ARGS[3] === "-b" && ARGS[4]) {
  const id = normId(ARGS[2]);
  const w = d.windows.find((item) => item.id === id);
  if (!w) { process.stderr.write("BadWindow\\n"); process.exit(1); }
  const spec = ARGS[4];
  if (spec.startsWith("remove,")) {
    if (spec.includes("hidden")) w.minimized = false;
    if (spec.includes("maximized")) w.maximized = false;
  } else if (spec.startsWith("add,")) {
    if (spec.includes("hidden")) { w.minimized = true; if (d.activeWindowId === id) d.activeWindowId = null; }
    if (spec.includes("maximized")) { w.maximized = true; w.x = 0; w.y = 0; w.width = 1280; w.height = 764; }
  }
  writeState(st);
  process.exit(0);
}
if (ARGS[0] === "-i" && ARGS[1] === "-r" && ARGS[2] && ARGS[3] === "-e" && ARGS[4]) {
  const id = normId(ARGS[2]);
  const w = d.windows.find((item) => item.id === id);
  if (!w) { process.stderr.write("BadWindow\\n"); process.exit(1); }
  const [, gx, gy, gw, gh] = ARGS[4].split(",").map(Number);
  if (gx >= 0) w.x = gx;
  if (gy >= 0) { w.y = gy; delete w.wmctrlY; }
  if (gw >= 0) w.width = gw;
  if (gh >= 0) w.height = gh;
  writeState(st);
  process.exit(0);
}
if (ARGS[0] === "-i" && ARGS[1] === "-c" && ARGS[2]) {
  const id = normId(ARGS[2]);
  const w = d.windows.find((item) => item.id === id);
  if (!w) { process.stderr.write("BadWindow\\n"); process.exit(1); }
  if (!w.resistClose) {
    d.windows = d.windows.filter((item) => item.id !== id);
    if (d.activeWindowId === id) d.activeWindowId = d.windows.find((item) => !item.system && !item.minimized)?.id || null;
    writeState(st);
  }
  process.exit(0);
}
process.exit(0);
`,
  );

  writeExecutable(
    path.join(binDir, "xprop"),
    `${commonHeader}
logCall("xprop");
const st = readState();
const d = displayState(st);
const idx = ARGS.indexOf("-id");
if (idx === -1 || !ARGS[idx + 1]) {
  if (ARGS.includes("_NET_SUPPORTING_WM_CHECK")) {
    process.stdout.write("_NET_SUPPORTING_WM_CHECK(WINDOW): window id # 0x100\\n");
  }
  process.exit(0);
}
const id = normId(ARGS[idx + 1]);
const w = d.windows.find((item) => item.id === id);
if (!w) { process.stderr.write("X Error: BadWindow\\n"); process.exit(1); }
const types = w.types || ["_NET_WM_WINDOW_TYPE_NORMAL"];
const states = [];
if (w.minimized) states.push("_NET_WM_STATE_HIDDEN");
if (w.maximized) states.push("_NET_WM_STATE_MAXIMIZED_VERT", "_NET_WM_STATE_MAXIMIZED_HORZ");
if (w.skipTaskbar) states.push("_NET_WM_STATE_SKIP_TASKBAR");
process.stdout.write(\`_NET_WM_WINDOW_TYPE(ATOM) = \${types.join(", ")}\\n\`);
if (states.length) process.stdout.write(\`_NET_WM_STATE(ATOM) = \${states.join(", ")}\\n\`);
process.stdout.write(\`WM_STATE(WM_STATE):\\n        window state: \${w.wmState || (w.minimized ? "Iconic" : "Normal")}\\n\`);
process.exit(0);
`,
  );

  writeExecutable(
    path.join(binDir, "xdotool"),
    `${commonHeader}
logCall("xdotool");
const st = readState();
const d = displayState(st);
if (ARGS[0] === "getdisplaygeometry") {
  process.stdout.write("400 300\\n");
  process.exit(0);
}
if (ARGS[0] === "getactivewindow") {
  if (!d.activeWindowId) process.exit(1);
  process.stdout.write(String(parseInt(d.activeWindowId.slice(2), 16)) + "\\n");
  process.exit(0);
}
if (ARGS[0] === "getwindowgeometry" && ARGS[1] === "--shell" && ARGS[2]) {
  const id = normId(ARGS[2]);
  const w = d.windows.find((item) => item.id === id);
  if (!w) { process.stderr.write("BadWindow\\n"); process.exit(1); }
  process.stdout.write(\`WINDOW=\${parseInt(id.slice(2), 16)}\\nX=\${w.x}\\nY=\${w.y}\\nWIDTH=\${w.width}\\nHEIGHT=\${w.height}\\nSCREEN=0\\n\`);
  process.exit(0);
}
if (ARGS[0] === "windowraise" && ARGS[1]) {
  const id = normId(ARGS[1]);
  if (!d.windows.some((item) => item.id === id)) { process.stderr.write("BadWindow\\n"); process.exit(1); }
  process.exit(0);
}
if (ARGS[0] === "windowactivate" && ARGS[1]) {
  const id = normId(ARGS[1]);
  const w = d.windows.find((item) => item.id === id);
  if (!w) { process.stderr.write("BadWindow\\n"); process.exit(1); }
  w.minimized = false;
  d.activeWindowId = id;
  writeState(st);
  process.exit(0);
}
if (ARGS[0] === "windowminimize" && ARGS[1]) {
  const id = normId(ARGS[1]);
  const w = d.windows.find((item) => item.id === id);
  if (!w) { process.stderr.write("BadWindow\\n"); process.exit(1); }
  w.minimized = true;
  if (d.activeWindowId === id) d.activeWindowId = null;
  writeState(st);
  process.exit(0);
}
process.exit(0);
`,
  );

  writeExecutable(
    path.join(binDir, "xclip"),
    `${commonHeader}
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const st = readState();
  const d = st.displays[DISPLAY] || (st.displays[DISPLAY] = { activeWindowId: null, clipboard: "", windows: [] });
  if (ARGS.includes("-in")) {
    const text = Buffer.concat(chunks).toString("utf8");
    d.clipboard = text;
    writeState(st);
    logCall("xclip", { mode: "in", text });
    process.exit(0);
  }
  if (ARGS.includes("-out")) {
    logCall("xclip", { mode: "out", text: d.clipboard || "" });
    process.stdout.write(d.clipboard || "");
    process.exit(0);
  }
  process.exit(0);
});
`,
  );

  writeExecutable(
    path.join(binDir, "scrot"),
    `${commonHeader}
logCall("scrot");
const outFile = ARGS[ARGS.length - 1];
fs.copyFileSync(PNG_FILE, outFile);
process.exit(0);
`,
  );

  return binDir;
}

test("desktopd 窗口控制、跨屏隔离、窗口过期、dock 401、裁剪缩放与中文输入全链路", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-win-"));
  const dataDir = path.join(tmpDir, "data");
  const runtimeDir = path.join(tmpDir, "runtime");
  const stateFile = path.join(tmpDir, "x11-state.json");
  const logFile = path.join(tmpDir, "x11-calls.jsonl");
  const pngFile = path.join(tmpDir, "screen.png");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(pngFile, makeQuadrantPng(400, 300));

  const initialState = {
    displays: {
      ":1": {
        activeWindowId: "0x01000001",
        clipboard: "",
        windows: [
          { id: "0x00800003", desktop: -1, pid: 10, x: 0, y: 264, width: 400, height: 36, wmClass: "tint2.Tint2", title: "tint2", types: ["_NET_WM_WINDOW_TYPE_DOCK"], skipTaskbar: true, system: true },
          { id: "0x00800004", desktop: -1, pid: 11, x: 0, y: 0, width: 400, height: 300, wmClass: "xfdesktop.Xfdesktop", title: "Desktop", types: ["_NET_WM_WINDOW_TYPE_DESKTOP"], system: true },
          { id: "0x01000001", desktop: 0, pid: 201, x: 10, y: 10, wmctrlY: 34, width: 180, height: 100, wmClass: "mousepad.Mousepad", title: "中文笔记 - Mousepad", minimized: false, maximized: false },
          { id: "0x01000002", desktop: 0, pid: 202, x: 220, y: 160, width: 160, height: 80, wmClass: "galculator.Galculator", title: "计算器", minimized: true, maximized: false },
          { id: "0x01000003", desktop: 0, pid: 203, x: -20, y: 160, width: 100, height: 80, wmClass: "editor.Editor", title: "半截窗口", minimized: false, maximized: false, resistClose: true },
        ],
      },
      ":2": {
        activeWindowId: "0x02000001",
        clipboard: "",
        windows: [
          { id: "0x02000001", desktop: 0, pid: 301, x: 20, y: 20, width: 150, height: 80, wmClass: "lxterminal.Lxterminal", title: "Beta Terminal", minimized: false, maximized: false },
        ],
      },
    },
  };
  fs.writeFileSync(stateFile, JSON.stringify(initialState, null, 2));
  fs.writeFileSync(logFile, "");

  const binDir = createWindowMockBin(tmpDir, dataDir, stateFile, logFile, pngFile);
  const port = await getFreePort();
  const masterToken = "win-test-master-token";
  const env = cleanProxyEnv({
    ...process.env,
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    DESKTOP_DATA: dataDir,
    DESKTOP_RUNTIME_DIR: runtimeDir,
    DESKTOP_PORT: String(port),
    DESKTOP_TOKEN: masterToken,
    DESKTOP_RESOLUTION: "400x300",
    DESKTOP_LANG: "zh-CN",
    DESKTOP_AUTO_RESTORE_PACKAGES: "0",
    DESKTOP_IDLE_MINUTES: "30",
    TZ: "UTC",
  });

  const proc = spawn(process.execPath, [SERVER_PATH], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr += d.toString(); });
  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const req = async (method, urlPath, { token = masterToken, body } = {}) => {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const ct = res.headers.get("content-type") || "";
    const payload = ct.includes("application/json") ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, body: payload };
  };
  const readLogs = () => fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const clearLogs = () => fs.writeFileSync(logFile, "");

  await waitFor(async () => {
    const r = await req("GET", "/api/health");
    return r.status === 200 ? r.body : null;
  }, { label: `desktopd ready (${stderr})` });

  // 1. /api/health 宣告 windows 能力，保留其他能力
  const health = await req("GET", "/api/health");
  assert.equal(health.status, 200);
  assert.ok(health.body.capabilities.includes("windows"));
  assert.ok(health.body.capabilities.includes("screen-files"));
  assert.ok(health.body.capabilities.includes("system-packages"));

  // 2. 未启动屏幕时列举窗口不崩溃且返回 screenRunning=false
  const sleepingList = await req("GET", "/api/screens/alpha/windows");
  assert.equal(sleepingList.status, 200);
  assert.equal(sleepingList.body.screenRunning, false);
  assert.deepEqual(sleepingList.body.windows, []);

  // 启动两块屏幕 alpha (:1) 和 beta (:2)
  assert.equal((await req("POST", "/api/screens/alpha/start", { body: {} })).status, 200);
  assert.equal((await req("POST", "/api/screens/beta/start", { body: {} })).status, 200);

  // 3. 鉴权边界：无令牌与 dock 令牌访问窗口、截图、输入一律 401
  const alphaDock = dockTokenFor(masterToken, "alpha");
  for (const [m, p, b] of [
    ["GET", "/api/screens/alpha/windows"],
    ["POST", "/api/screens/alpha/windows/0x01000001/focus"],
    ["POST", "/api/screens/alpha/windows/0x01000001/geometry", { state: "normal" }],
    ["POST", "/api/screens/alpha/windows/0x01000001/close"],
    ["GET", "/api/screens/alpha/screenshot"],
    ["POST", "/api/screens/alpha/input", { actions: [{ type: "wait", ms: 1 }] }],
  ]) {
    assert.equal((await req(m, p, { token: null, body: b })).status, 401, `no token ${m} ${p}`);
    assert.equal((await req(m, p, { token: alphaDock, body: b })).status, 401, `dock token ${m} ${p}`);
  }

  // 4. 列举窗口过滤 tint2 dock 与 desktop，采用 xdotool 真实坐标并隔离双屏 DISPLAY
  const alphaWin = await req("GET", "/api/screens/alpha/windows");
  assert.equal(alphaWin.status, 200);
  assert.equal(alphaWin.body.screenRunning, true);
  assert.deepEqual(alphaWin.body.windows.map((w) => w.id), ["0x01000001", "0x01000002", "0x01000003"]);
  assert.equal(alphaWin.body.windows[0].y, 10); // 未被 wmctrlY=34 污染
  assert.equal(alphaWin.body.windows[0].active, true);
  assert.equal(alphaWin.body.windows[0].focused, true);
  assert.equal(alphaWin.body.windows[1].minimized, true);
  assert.equal(alphaWin.body.windows[1].active, false);

  const betaWin = await req("GET", "/api/screens/beta/windows");
  assert.deepEqual(betaWin.body.windows.map((w) => w.id), ["0x02000001"]);

  // 5. 跨屏窗口操作被拒（alpha 上无法操作 beta 的窗口），且拒绝操作 dock 系统窗口
  assert.equal((await req("POST", "/api/screens/alpha/windows/0x02000001/focus")).status, 404);
  assert.equal((await req("POST", "/api/screens/alpha/windows/0x02000001/close")).status, 404);
  const dockRefused = await req("POST", "/api/screens/alpha/windows/0x00800003/close");
  assert.equal(dockRefused.status, 400);
  assert.equal(dockRefused.body.error.code, "system_window_not_allowed");

  // 6. 聚焦最小化窗口 + 窗口截图裁剪与缩放 + 中文标题 ASCII 头校验
  const minNoFocus = await req("GET", "/api/screens/alpha/screenshot?windowId=0x01000002&focus=0");
  assert.equal(minNoFocus.status, 409);
  assert.equal(minNoFocus.body.error.code, "window_minimized");

  const focusCalc = await req("POST", "/api/screens/alpha/windows/0x01000002/focus");
  assert.equal(focusCalc.status, 200);
  assert.equal(focusCalc.body.window.minimized, false);
  assert.equal(focusCalc.body.window.active, true);

  // 窗口截图（右下黄色象限 220,160 160x80）+ maxWidth=80
  const winShot = await req("GET", "/api/screens/alpha/screenshot?windowId=0x01000002&maxWidth=80");
  assert.equal(winShot.status, 200);
  const winMeta = JSON.parse(winShot.headers.get("x-hob-screenshot-meta"));
  assert.equal(winMeta.mode, "window");
  assert.deepEqual(winMeta.origin, { x: 220, y: 160 });
  assert.deepEqual(winMeta.source, { width: 160, height: 80 });
  assert.deepEqual(winMeta.output, { width: 80, height: 40 });
  assert.equal(winMeta.scale, 0.5);
  assert.equal(winMeta.window.title, "计算器");
  const decWinShot = decodePng(winShot.body);
  assert.equal(decWinShot.width, 80);
  assert.equal(decWinShot.height, 40);
  assert.deepEqual(pixelAt(decWinShot, 10, 10), [240, 220, 20]);

  // 部分超出屏幕左侧的窗口截图自动裁到可见区域并记录原窗口位置与可见原点
  const edgeShot = await req("GET", "/api/screens/alpha/screenshot?windowId=0x01000003");
  assert.equal(edgeShot.status, 200);
  const edgeMeta = JSON.parse(edgeShot.headers.get("x-hob-screenshot-meta"));
  assert.deepEqual(edgeMeta.origin, { x: 0, y: 160 });
  assert.deepEqual(edgeMeta.source, { width: 80, height: 80 });
  assert.equal(edgeMeta.window.x, -20);
  assert.equal(edgeMeta.window.width, 100);

  // 原始无参全屏 PNG 兼容
  const fullShot = await req("GET", "/api/screens/alpha/screenshot");
  assert.equal(fullShot.status, 200);
  const fullHeader = readPngHeader(fullShot.body);
  assert.equal(fullHeader.width, 400);
  assert.equal(fullHeader.height, 300);
  const fullMeta = JSON.parse(fullShot.headers.get("x-hob-screenshot-meta"));
  assert.equal(fullMeta.mode, "screen");
  assert.equal(fullMeta.scale, 1);

  // 7. 几何调整（移动缩放 / 最小化 / 最大化 / 还原）
  const moved = await req("POST", "/api/screens/alpha/windows/0x01000001/geometry", {
    body: { x: 30, y: 20, width: 150, height: 70 },
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.window.x, 30);
  assert.equal(moved.body.window.y, 20);
  assert.equal(moved.body.window.width, 150);
  assert.equal(moved.body.window.height, 70);

  const minimized = await req("POST", "/api/screens/alpha/windows/0x01000001/geometry", { body: { state: "minimized" } });
  assert.equal(minimized.status, 200);
  assert.equal(minimized.body.window.minimized, true);

  const restored = await req("POST", "/api/screens/alpha/windows/0x01000001/geometry", { body: { state: "normal" } });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.window.minimized, false);

  // 8. /input：窗口相对坐标、中文串行剪贴板粘贴、ASCII 保留与显式 paste
  clearLogs();
  const inputRes = await req("POST", "/api/screens/alpha/input", {
    body: {
      windowId: "0x01000001",
      coordSpace: "window",
      actions: [
        { type: "click", x: 15, y: 25 },
        { type: "type", text: "ascii-ok --flag" },
        { type: "type", text: "中文输入测试！Hello" },
        { type: "paste", text: "终端粘贴内容", keys: "ctrl+shift+v" },
      ],
    },
  });
  assert.equal(inputRes.status, 200);
  const logs = readLogs();
  // 所有命令均运行在 alpha 的 :1 上
  assert.ok(logs.every((l) => l.display === ":1"));
  // click (15,25) + window (30,20) => screen (45,45)
  assert.ok(logs.some((l) => l.cmd === "xdotool" && l.args[0] === "mousemove" && l.args[1] === "45" && l.args[2] === "45"));
  // 纯 ASCII 走 xdotool type -- ...
  assert.ok(logs.some((l) => l.cmd === "xdotool" && l.args[0] === "type" && l.args.at(-2) === "--" && l.args.at(-1) === "ascii-ok --flag"));
  // 非 ASCII 走 xclip 写入 + 读回校验 + ctrl+v，绝不走 xdotool type
  assert.ok(logs.some((l) => l.cmd === "xclip" && l.mode === "in" && l.text === "中文输入测试！Hello"));
  assert.ok(logs.some((l) => l.cmd === "xclip" && l.mode === "out" && l.text === "中文输入测试！Hello"));
  assert.ok(logs.some((l) => l.cmd === "xdotool" && l.args.join(" ") === "key --clearmodifiers ctrl+v"));
  assert.equal(logs.some((l) => l.cmd === "xdotool" && l.args[0] === "type" && l.args.includes("中文输入测试！Hello")), false);
  // 显式 paste 支持自定义快捷键 ctrl+shift+v
  assert.ok(logs.some((l) => l.cmd === "xclip" && l.mode === "in" && l.text === "终端粘贴内容"));
  assert.ok(logs.some((l) => l.cmd === "xdotool" && l.args.join(" ") === "key --clearmodifiers ctrl+shift+v"));

  // 窗口相对坐标越界时整批拒绝，不执行任何点击
  clearLogs();
  const oobInput = await req("POST", "/api/screens/alpha/input", {
    body: {
      windowId: "0x01000001",
      coordSpace: "window",
      actions: [
        { type: "click", x: 10, y: 10 },
        { type: "click", x: 999, y: 10 },
      ],
    },
  });
  assert.equal(oobInput.status, 400);
  assert.equal(oobInput.body.error.code, "coord_out_of_window");
  assert.equal(readLogs().some((l) => l.cmd === "xdotool" && l.args[0] === "mousemove"), false);

  // 9. 请求正常关闭窗口（已关 & 仍开着）以及窗口过期后绝不误操作其他窗口
  const closeStillOpen = await req("POST", "/api/screens/alpha/windows/0x01000003/close");
  assert.equal(closeStillOpen.status, 200);
  assert.equal(closeStillOpen.body.closed, false);
  assert.equal(closeStillOpen.body.stillOpen, true);

  const closeCalc = await req("POST", "/api/screens/alpha/windows/0x01000002/close");
  assert.equal(closeCalc.status, 200);
  assert.equal(closeCalc.body.closed, true);

  // 已关闭窗口再次操作：全部返回 404 window_not_found 且绝不触发 xdotool 点击/输入
  clearLogs();
  const staleInput = await req("POST", "/api/screens/alpha/input", {
    body: { windowId: "0x01000002", coordSpace: "window", actions: [{ type: "click", x: 10, y: 10 }] },
  });
  assert.equal(staleInput.status, 404);
  assert.equal(staleInput.body.error.code, "window_not_found");
  assert.equal(readLogs().some((l) => l.cmd === "xdotool" && (l.args[0] === "mousemove" || l.args[0] === "type")), false);
  assert.equal((await req("GET", "/api/screens/alpha/screenshot?windowId=0x01000002")).status, 404);
  assert.equal((await req("POST", "/api/screens/alpha/windows/0x01000002/focus")).status, 404);
});

test("高分辨率 4K Worker 线程异步裁剪缩放与活跃窗口免冗余聚焦：不阻塞事件循环与后续输入", async (t) => {
  const pool = createScreenshotWorkerPool({ maxWorkers: 2, idleTimeoutMs: 5000 });
  t.after(async () => {
    await pool.close();
  });

  // 1. 构造 3840x2160 4K 四象限真实 PNG 并验证 Worker 线程异步裁剪+等比缩放不卡主事件循环
  const bigPng = makeQuadrantPng(3840, 2160);
  const crop = { x: 1920, y: 1080, width: 1600, height: 900 };
  // 预热一次使统计聚焦在图像处理阶段本身
  await pool.process(makeQuadrantPng(160, 120), { crop: { x: 0, y: 0, width: 80, height: 60 }, maxWidth: 64 });

  let maxTimerLagMs = 0;
  let timerTicks = 0;
  let lastTick = performance.now();
  const ticker = setInterval(() => {
    const now = performance.now();
    const lag = now - lastTick - 10;
    if (lag > maxTimerLagMs) maxTimerLagMs = lag;
    lastTick = now;
    timerTicks++;
  }, 10);

  const startedAt = performance.now();
  const asyncOut = await pool.process(bigPng, { crop, maxWidth: 640 });
  const elapsedMs = performance.now() - startedAt;
  clearInterval(ticker);

  assert.deepEqual(asyncOut.screen, { width: 3840, height: 2160 });
  assert.deepEqual(asyncOut.origin, { x: 1920, y: 1080 });
  assert.deepEqual(asyncOut.source, { width: 1600, height: 900 });
  assert.deepEqual(asyncOut.output, { width: 640, height: 360 });
  assert.equal(asyncOut.scale, 0.4);
  // 与同步版本按字节完全一致
  const syncOut = processScreenshotPng(bigPng, { crop, maxWidth: 640 });
  assert.equal(asyncOut.png.equals(syncOut.png), true);
  // 像素落于右下黄色象限
  const decoded = decodePng(asyncOut.png);
  assert.deepEqual(pixelAt(decoded, 100, 100), [240, 220, 20]);
  // 主线程定时器延迟远低于同步计算阻塞（CI 抖动留宽余量 < 45ms，且正常应在 1-5ms）
  assert.ok(maxTimerLagMs < 45, `期望 Worker 异步处理不阻塞主线程，实测 maxTimerLagMs=${maxTimerLagMs.toFixed(1)}ms, elapsed=${elapsedMs.toFixed(1)}ms, ticks=${timerTicks}`);

  // 2. 活跃且未最小化窗口截图：跳过冗余 wmctrl -a / sleep(80)，且采集后立刻释放 inputQueue 不阻塞后续输入
  const events = [];
  let releaseFakeWorker;
  const fakeWorkerStarted = new Promise((resolve) => {
    releaseFakeWorker = resolve;
  });
  let finishFakeWorker;
  const fakeWorkerGate = new Promise((resolve) => {
    finishFakeWorker = resolve;
  });

  const fakePool = {
    async process(raw, opts) {
      events.push("worker:start");
      releaseFakeWorker();
      await fakeWorkerGate;
      events.push("worker:done");
      return await pool.process(raw, opts);
    },
    async close() {},
  };

  let inputQueue = Promise.resolve();
  const enqueueInput = (fn) => {
    inputQueue = inputQueue.catch(() => {}).then(fn);
    return inputQueue;
  };
  let sleepCalls = 0;
  let wmctrlActivateCalls = 0;
  const shotPng = makeQuadrantPng(400, 300);

  const controller = createWindowController({
    getDisplaySize: () => ({ width: 400, height: 300 }),
    enqueueInput,
    captureRawPng: async () => {
      events.push("capture:scrot");
      return shotPng;
    },
    executeInputActionsUnlocked: async () => {
      events.push("input:exec");
    },
    sleep: async () => {
      sleepCalls++;
    },
    screenshotWorkerPool: fakePool,
    run: async (cmd, args) => {
      if (cmd === "wmctrl" && args[0] === "-lGpx") {
        return { code: 0, out: "0x01000001 0 201 10 10 180 100 mousepad.Mousepad host ActiveDoc\n", err: "" };
      }
      if (cmd === "wmctrl" && args[0] === "-i" && args[1] === "-a") {
        wmctrlActivateCalls++;
        return { code: 0, out: "", err: "" };
      }
      if (cmd === "xdotool" && args[0] === "getactivewindow") {
        return { code: 0, out: String(0x01000001), err: "" };
      }
      if (cmd === "xdotool" && args[0] === "getwindowgeometry") {
        return { code: 0, out: "WINDOW=16777217\nX=10\nY=10\nWIDTH=180\nHEIGHT=100\nSCREEN=0\n", err: "" };
      }
      if (cmd === "xprop") {
        return {
          code: 0,
          out: [
            "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL",
            "_NET_WM_STATE(ATOM) = ",
            "WM_STATE(WM_STATE): window state: Normal",
          ].join("\n"),
          err: "",
        };
      }
      return { code: 0, out: "", err: "" };
    },
  });

  const shotPromise = controller.captureScreenshot(new URLSearchParams("windowId=0x01000001&maxWidth=90"));
  await fakeWorkerStarted;
  // 此时 Worker 正在处理高分 PNG，但 inputQueue 已经释放：后续输入应立即执行而不必等 Worker 完成！
  await controller.executeInput({ actions: [{ type: "key", keys: "Return" }] });
  assert.ok(events.includes("input:exec"), "后续输入不应被后台 PNG 裁剪缩放阻塞");
  assert.equal(events.includes("worker:done"), false, "输入完成时后台图像处理仍在进行");
  assert.equal(wmctrlActivateCalls, 0, "活跃非最小化窗口截图不应冗余触发 wmctrl -a");
  assert.equal(sleepCalls, 0, "活跃非最小化窗口截图不应冗余 sleep(80)");

  finishFakeWorker();
  const shotResult = await shotPromise;
  assert.equal(shotResult.meta.output.width, 90);
  assert.equal(shotResult.meta.scale, 0.5);
});

test("多能力共存与独立性：files + exec + desktop-apps + windows 同屏协同、并发健康检查不卡顿且 dockToken 全 401", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktopd-coexist-"));
  const dataDir = path.join(tmpDir, "data");
  const runtimeDir = path.join(tmpDir, "runtime");
  const stateFile = path.join(tmpDir, "x11-state.json");
  const logFile = path.join(tmpDir, "x11-log.jsonl");
  const pngFile = path.join(tmpDir, "screen-1920x1080.png");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(pngFile, makeQuadrantPng(1920, 1080));

  const initialState = {
    displays: {
      ":1": {
        activeWindowId: "0x01000001",
        clipboard: "",
        windows: [
          { id: "0x00800003", desktop: -1, pid: 10, x: 0, y: 1044, width: 1920, height: 36, wmClass: "tint2.Tint2", title: "tint2", types: ["_NET_WM_WINDOW_TYPE_DOCK"], skipTaskbar: true, system: true },
          { id: "0x01000001", desktop: 0, pid: 201, x: 100, y: 60, width: 1400, height: 900, wmClass: "mousepad.Mousepad", title: "多能力共存窗口", minimized: false, maximized: false },
        ],
      },
    },
  };
  fs.writeFileSync(stateFile, JSON.stringify(initialState, null, 2));
  fs.writeFileSync(logFile, "");

  const binDir = createWindowMockBin(tmpDir, dataDir, stateFile, logFile, pngFile);
  // 覆盖 getdisplaygeometry 返回 1920x1080
  const xdotoolPath = path.join(binDir, "xdotool");
  fs.writeFileSync(xdotoolPath, fs.readFileSync(xdotoolPath, "utf8").replace('"400 300\\n"', '"1920 1080\\n"'), { mode: 0o755 });

  const port = await getFreePort();
  const masterToken = "coexist-master-token";
  const env = cleanProxyEnv({
    ...process.env,
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    DESKTOP_DATA: dataDir,
    DESKTOP_RUNTIME_DIR: runtimeDir,
    DESKTOP_PORT: String(port),
    DESKTOP_TOKEN: masterToken,
    DESKTOP_RESOLUTION: "1920x1080",
    DESKTOP_AUTO_RESTORE_PACKAGES: "0",
    TZ: "UTC",
  });

  const child = spawn(process.execPath, [SERVER_PATH], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((r) => {
        const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} r(); }, 3000);
        child.once("exit", () => { clearTimeout(timer); r(); });
      });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const req = async (method, urlPath, { auth = masterToken, body, rawBody, headers = {} } = {}) => {
    const reqHeaders = { ...headers };
    if (auth !== null) reqHeaders.authorization = `Bearer ${auth}`;
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      reqHeaders["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: reqHeaders, body: payload });
    const ct = res.headers.get("content-type") || "";
    const data = ct.includes("application/json") ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, body: data };
  };

  await waitFor(async () => {
    const r = await req("GET", "/api/health");
    return r.status === 200;
  }, { label: `coexist desktopd ready (${stderr})` });

  // 1. /api/health 同时宣告全部多能力标记
  const health = await req("GET", "/api/health");
  assert.equal(health.status, 200);
  for (const cap of ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "system-packages", "exec", "desktop-apps", "windows"]) {
    assert.ok(health.body.capabilities.includes(cap), `health.capabilities 缺少 ${cap}`);
  }

  // 2. 启动屏幕 alpha 并验证 dockToken 对全部新能力均严格返回 401
  assert.equal((await req("POST", "/api/screens/alpha/start", { body: {} })).status, 200);
  const alphaDock = dockTokenFor(masterToken, "alpha");
  for (const [m, p, b] of [
    ["GET", "/api/screens/alpha/files", undefined],
    ["POST", "/api/screens/alpha/exec", { command: "echo nope" }],
    ["GET", "/api/desktop-apps", undefined],
    ["GET", "/api/screens/alpha/windows", undefined],
    ["GET", "/api/screens/alpha/screenshot?windowId=0x01000001", undefined],
    ["POST", "/api/screens/alpha/input", { actions: [{ type: "key", keys: "Return" }] }],
  ]) {
    assert.equal((await req(m, p, { auth: alphaDock, body: b })).status, 401, `dockToken 必须被拒绝: ${m} ${p}`);
  }

  // 3. 同屏依次执行 files + exec + desktop-apps + windows 全部共存
  const uploaded = await req("PUT", "/api/screens/alpha/files/content?path=inbox/note.txt", {
    rawBody: Buffer.from("hello-coexist", "utf8"),
    headers: { "content-type": "application/octet-stream" },
  });
  assert.equal(uploaded.status, 201);

  const execRes = await req("POST", "/api/screens/alpha/exec", {
    body: { command: "printf 'exec-ok:%s' \"$DISPLAY\"", timeoutMs: 5000 },
  });
  assert.equal(execRes.status, 200);
  assert.equal(execRes.body.exitCode, 0);
  assert.equal(execRes.body.stdout, "exec-ok::1");

  const appRes = await req("POST", "/api/desktop-apps", {
    body: {
      id: "demo-coexist",
      name: "Coexist App",
      screenId: "alpha",
      command: `${JSON.stringify(process.execPath)} -e "console.log('app-ready'); setInterval(() => {}, 60000);"`,
      autostart: false,
      restartPolicy: "never",
    },
  });
  assert.equal(appRes.status, 201);
  assert.equal(appRes.body.app.status, "running");

  const winList = await req("GET", "/api/screens/alpha/windows");
  assert.equal(winList.status, 200);
  assert.equal(winList.body.windows.length, 1);
  assert.equal(winList.body.windows[0].id, "0x01000001");

  // 4. 并发执行 1920x1080 窗口裁剪+缩放截图与连续 /api/health 请求，确认桌面服务持续响应
  const shotPromises = [
    req("GET", "/api/screens/alpha/screenshot?windowId=0x01000001&maxWidth=640"),
    req("GET", "/api/screens/alpha/screenshot?x=0&y=0&w=1920&h=1080&maxWidth=960"),
  ];
  const healthLatencies = [];
  for (let i = 0; i < 4; i++) {
    const t0 = performance.now();
    const h = await req("GET", "/api/health");
    healthLatencies.push(performance.now() - t0);
    assert.equal(h.status, 200);
  }
  const [winShot, fullScaled] = await Promise.all(shotPromises);
  assert.equal(winShot.status, 200);
  assert.equal(JSON.parse(winShot.headers.get("x-hob-screenshot-meta")).output.width, 640);
  assert.equal(fullScaled.status, 200);
  assert.equal(JSON.parse(fullScaled.headers.get("x-hob-screenshot-meta")).output.width, 960);
  assert.ok(Math.max(...healthLatencies) < 500, `并发高分截图期间 /api/health 不应长时间阻塞，实测=${healthLatencies.map((v) => v.toFixed(1)).join(",")}ms`);

  // 清理托管应用
  const rmApp = await req("DELETE", "/api/desktop-apps/demo-coexist");
  assert.equal(rmApp.status, 200);
});

/** 构造最小合成 PNG（有效签名/IHDR/IDAT/IEND），用于确定性测试解压字节长度边界。 */
function makeSyntheticRgbPng(width, height, rawScanlines) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, "ascii");
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    typeBuf.copy(out, 4);
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(data, zlib.crc32(typeBuf)) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(rawScanlines)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("PNG 解压严格校验 expectedBytes 与 maxOutputLength：多 1 字节/少 1 字节报 invalid_png，正常裁剪缩放不回退", async (t) => {
  const pool = createScreenshotWorkerPool({ maxWorkers: 1, idleTimeoutMs: 5000 });
  t.after(async () => {
    await pool.close();
  });

  // 2x2 RGB：rowBytes = 6, expectedBytes = 2 * (6 + 1) = 14
  const expectedBytes = 2 * (2 * 3 + 1);
  const exactRaw = Buffer.alloc(expectedBytes, 0);
  // 两行 filter=0，填确定性像素
  exactRaw.set([0, 10, 20, 30, 40, 50, 60, 0, 70, 80, 90, 100, 110, 120]);
  const extraOneByteRaw = Buffer.concat([exactRaw, Buffer.from([0xff])]);
  const shortOneByteRaw = exactRaw.subarray(0, expectedBytes - 1);

  const exactPng = makeSyntheticRgbPng(2, 2, exactRaw);
  const extraBytePng = makeSyntheticRgbPng(2, 2, extraOneByteRaw);
  const shortBytePng = makeSyntheticRgbPng(2, 2, shortOneByteRaw);

  const isInvalidPng = (err) => err && err.status === 500 && err.code === "invalid_png";

  // 多 1 字节：同步 decodePng / processScreenshotPng 与异步 Worker 线程池均按 invalid_png 拒绝
  assert.throws(() => decodePng(extraBytePng), isInvalidPng);
  assert.throws(
    () => processScreenshotPng(extraBytePng, { crop: { x: 0, y: 0, width: 1, height: 1 } }),
    isInvalidPng,
  );
  await assert.rejects(
    () => pool.process(extraBytePng, { crop: { x: 0, y: 0, width: 1, height: 1 } }),
    isInvalidPng,
  );

  // 少 1 字节：同样按 invalid_png 拒绝
  assert.throws(() => decodePng(shortBytePng), isInvalidPng);
  await assert.rejects(
    () => pool.process(shortBytePng, { crop: { x: 0, y: 0, width: 1, height: 1 } }),
    isInvalidPng,
  );

  // 长度精确匹配：正常解码与裁剪/缩放不回退
  const decExact = decodePng(exactPng);
  assert.equal(decExact.width, 2);
  assert.equal(decExact.height, 2);
  assert.deepEqual(pixelAt(decExact, 0, 0), [10, 20, 30]);
  assert.deepEqual(pixelAt(decExact, 1, 1), [100, 110, 120]);

  const quad = makeQuadrantPng(160, 120);
  const croppedScaled = await pool.process(quad, {
    crop: { x: 80, y: 60, width: 80, height: 60 },
    maxWidth: 64,
  });
  assert.deepEqual(croppedScaled.output, { width: 64, height: 48 });
  assert.equal(
    croppedScaled.png.equals(processScreenshotPng(quad, { crop: { x: 80, y: 60, width: 80, height: 60 }, maxWidth: 64 }).png),
    true,
  );
});

test("parseWmctrlOutput 与 xprop 权威属性解析：WM_CLASS 含空格不截断、不泄漏主机名、不误删合法前缀且兼容旧路径", async () => {
  const containerHost = "65511b1a87cd";

  // 1. parseWmctrlOutput 覆盖 QA 实测 Chrome 空格 WM_CLASS、路径含空格与点号、class 含空格与合法主机名前缀
  const wmctrlSample = [
    `0x00800001 -1 100   0   764 1280 36  tint2.Tint2                  ${containerHost} tint2`,
    `0x00800002  0 1234  0   0   1280 764 google-chrome (/data/profiles/shared-a).hob-shared-a  ${containerHost} 共享屏A 的浏览器 — Clear Cookie - Google Chrome`,
    `0x00800003  0 1235  0   0   1280 764 google-chrome (/data/profiles/v1.0 my dir).hob-a ${containerHost} ${containerHost} - 监控看板`,
    `0x00800004  0 1423 140  60  800  600 mousepad.Mousepad            ${containerHost} ${containerHost} 日志文件 - Mousepad`,
    `0x00800005  0 1424  10  10  800  600 mousepad.Mousepad            N/A ${containerHost} 重要文档`,
    `0x00800006  0 1500  10  10  900  600 code - insiders.Code - Insiders  ${containerHost} 工作区 - Visual Studio Code`,
    `0x00800007  0 1600  20  20  600  400 org.example.very-long-app-name.App remote-box ${containerHost} 远程报表`,
    `0x00800008  0 1700  0   0   400  300 N/A                          N/A 无类窗口`,
  ].join("\n");

  const parsed = parseWmctrlOutput(wmctrlSample, { hostname: containerHost });
  assert.equal(parsed.length, 8);

  // 真实 Chrome 159：完整保留空格与 .hob-shared-a，容器主机名不进入 title
  assert.equal(parsed[1].wmClass, "google-chrome (/data/profiles/shared-a).hob-shared-a");
  assert.equal(parsed[1].host, containerHost);
  assert.equal(parsed[1].title, "共享屏A 的浏览器 — Clear Cookie - Google Chrome");

  // Chrome 路径同时含空格与点号，且标题以容器主机名作为合法前缀：绝不误删合法前缀
  assert.equal(parsed[2].wmClass, "google-chrome (/data/profiles/v1.0 my dir).hob-a");
  assert.equal(parsed[2].host, containerHost);
  assert.equal(parsed[2].title, `${containerHost} - 监控看板`);

  // 普通窗口标题以主机名开头：保留合法前缀
  assert.equal(parsed[3].wmClass, "mousepad.Mousepad");
  assert.equal(parsed[3].host, containerHost);
  assert.equal(parsed[3].title, `${containerHost} 日志文件 - Mousepad`);

  // host=N/A 但标题以容器主机名开头：绝不跨过 N/A 误删标题前缀
  assert.equal(parsed[4].wmClass, "mousepad.Mousepad");
  assert.equal(parsed[4].host, "");
  assert.equal(parsed[4].title, `${containerHost} 重要文档`);

  // instance 和 class 均含空格
  assert.equal(parsed[5].wmClass, "code - insiders.Code - Insiders");
  assert.equal(parsed[5].host, containerHost);
  assert.equal(parsed[5].title, "工作区 - Visual Studio Code");

  // 超过 20 字符的无空格类名 + 外部主机 + 标题含本机名：绝不误删标题前缀
  assert.equal(parsed[6].wmClass, "org.example.very-long-app-name.App");
  assert.equal(parsed[6].host, "remote-box");
  assert.equal(parsed[6].title, `${containerHost} 远程报表`);

  // N/A 兼容
  assert.equal(parsed[7].wmClass, "");
  assert.equal(parsed[7].host, "");
  assert.equal(parsed[7].title, "无类窗口");

  // 单行静态解析（不传 hostname、无其他标准行）同样正确拆分 Chrome 空格类名
  const singleChrome = parseWmctrlOutput(
    `0x00800002  0 1234  0   0   1280 764 google-chrome (/data/profiles/shared-a).hob-shared-a  ${containerHost} 共享屏A 的浏览器 — Clear Cookie - Google Chrome`,
  );
  assert.equal(singleChrome.length, 1);
  assert.equal(singleChrome[0].wmClass, "google-chrome (/data/profiles/shared-a).hob-shared-a");
  assert.equal(singleChrome[0].host, containerHost);
  assert.equal(singleChrome[0].title, "共享屏A 的浏览器 — Clear Cookie - Google Chrome");

  // 2. parseXpropQuotedStrings 与 parseXpropWindowProps：支持真实 UTF-8、八进制转义、引号/逗号/反斜杠、优先级与缺失回退
  assert.deepEqual(
    parseXpropQuotedStrings('"google-chrome (/data/profiles/shared-a)", "hob-shared-a"'),
    ["google-chrome (/data/profiles/shared-a)", "hob-shared-a"],
  );
  assert.deepEqual(
    parseXpropQuotedStrings('"app, \\"v1\\" \\\\ dir", "My Class"'),
    ['app, "v1" \\ dir', "My Class"],
  );
  // 八进制 UTF-8 字节（非 UTF-8 locale 下 xprop 输出）：\345\205\261\344\272\253\345\261\217A === "共享屏A"
  assert.deepEqual(
    parseXpropQuotedStrings('"\\345\\205\\261\\344\\272\\253\\345\\261\\217A \\347\\232\\204\\346\\265\\217\\350\\247\\210\\345\\231\\250"'),
    ["共享屏A 的浏览器"],
  );

  const chromeXprop = parseXpropWindowProps(`
_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL
_NET_WM_STATE(ATOM) = _NET_WM_STATE_MAXIMIZED_VERT, _NET_WM_STATE_MAXIMIZED_HORZ
WM_STATE(WM_STATE):
        window state: Normal
WM_CLASS(STRING) = "google-chrome (/data/profiles/shared-a)", "hob-shared-a"
_NET_WM_NAME(UTF8_STRING) = "共享屏A 的浏览器 — Clear Cookie - Google Chrome"
WM_NAME(STRING) = "latin fallback should be ignored"
`);
  assert.equal(chromeXprop.wmClass, "google-chrome (/data/profiles/shared-a).hob-shared-a");
  assert.equal(chromeXprop.title, "共享屏A 的浏览器 — Clear Cookie - Google Chrome");

  const wmNameFallback = parseXpropWindowProps(`
_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL
_NET_WM_NAME:  not found.
WM_NAME(STRING) = "Legacy App Window"
WM_CLASS(STRING) = "legacy", "Legacy"
`);
  assert.equal(wmNameFallback.wmClass, "legacy.Legacy");
  assert.equal(wmNameFallback.title, "Legacy App Window");

  const minimalXprop = parseXpropWindowProps(`
_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL
WM_STATE(WM_STATE):
        window state: Normal
`);
  assert.equal(minimalXprop.wmClass, null);
  assert.equal(minimalXprop.title, null);

  // 3. listWindows 端到端控制器测试：新路径（xprop 权威属性优先）与旧路径（仅 wmctrl 回退）双兼容
  const makeCtrl = (xpropById) =>
    createWindowController({
      getDisplaySize: () => ({ width: 1280, height: 800 }),
      getHostname: () => containerHost,
      enqueueInput: (fn) => fn(),
      captureRawPng: async () => makeQuadrantPng(100, 100),
      executeInputActionsUnlocked: async () => {},
      run: async (cmd, args) => {
        if (cmd === "wmctrl" && args[0] === "-lGpx") {
          return {
            code: 0,
            err: "",
            out: [
              `0x00800001 -1 100   0   764 1280 36  tint2.Tint2                  ${containerHost} tint2`,
              `0x00800002  0 1234  0   0   1280 764 google-chrome (/data/profiles/shared-a).hob-shared-a  ${containerHost} 共享屏A 的浏览器 — Clear Cookie - Google Chrome`,
              `0x00800003  0 1423 100  50  640  480 weird app name.Weird Class   ${containerHost} ${containerHost} 主机名前缀笔记`,
            ].join("\n"),
          };
        }
        if (cmd === "xdotool" && args[0] === "getactivewindow") return { code: 0, out: "0x00800002\n", err: "" };
        if (cmd === "xprop") {
          const id = args[args.indexOf("-id") + 1];
          return { code: 0, out: xpropById[id] ?? "", err: "" };
        }
        if (cmd === "xdotool" && args[0] === "getwindowgeometry") {
          return { code: 0, out: "WINDOW=1\nX=0\nY=0\nWIDTH=1280\nHEIGHT=764\nSCREEN=0\n", err: "" };
        }
        return { code: 0, out: "", err: "" };
      },
    });

  // 3a. 新路径：xprop 返回权威 WM_CLASS 与 _NET_WM_NAME（含复杂含空格类名与八进制 UTF-8）
  const newPathCtrl = makeCtrl({
    "0x00800001": `_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_DOCK\nWM_CLASS(STRING) = "tint2", "Tint2"\n`,
    "0x00800002": [
      "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL",
      'WM_CLASS(STRING) = "google-chrome (/data/profiles/shared-a)", "hob-shared-a"',
      '_NET_WM_NAME(UTF8_STRING) = "共享屏A 的浏览器 — Clear Cookie - Google Chrome"',
    ].join("\n"),
    "0x00800003": [
      "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL",
      'WM_CLASS(STRING) = "weird app name", "Weird Class"',
      `_NET_WM_NAME(UTF8_STRING) = "${containerHost} \\344\\270\\273\\346\\234\\272\\345\\220\\215\\345\\211\\215\\347\\274\\200\\347\\254\\224\\350\\256\\260"`,
    ].join("\n"),
  });
  const newRes = await newPathCtrl.listWindows();
  await newPathCtrl.close();
  assert.equal(newRes.windows.length, 2);
  assert.equal(newRes.windows[0].wmClass, "google-chrome (/data/profiles/shared-a).hob-shared-a");
  assert.equal(newRes.windows[0].title, "共享屏A 的浏览器 — Clear Cookie - Google Chrome");
  assert.equal(newRes.windows[0].title.includes(containerHost), false);
  assert.equal(newRes.windows[1].wmClass, "weird app name.Weird Class");
  assert.equal(newRes.windows[1].title, `${containerHost} 主机名前缀笔记`);

  // 3b. 旧路径兼容：xprop 不返回 WM_CLASS/_NET_WM_NAME 时平滑回退到改进后的 parseWmctrlOutput
  const legacyPathCtrl = makeCtrl({
    "0x00800001": `_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_DOCK\n`,
    "0x00800002": `_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL\n`,
    "0x00800003": `_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL\n`,
  });
  const legacyRes = await legacyPathCtrl.listWindows();
  await legacyPathCtrl.close();
  assert.equal(legacyRes.windows.length, 2);
  assert.equal(legacyRes.windows[0].wmClass, "google-chrome (/data/profiles/shared-a).hob-shared-a");
  assert.equal(legacyRes.windows[0].title, "共享屏A 的浏览器 — Clear Cookie - Google Chrome");
  assert.equal(legacyRes.windows[1].wmClass, "weird app name.Weird Class");
  assert.equal(legacyRes.windows[1].title, `${containerHost} 主机名前缀笔记`);
});
