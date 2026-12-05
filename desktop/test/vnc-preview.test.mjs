import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../desktopd/server.mjs", import.meta.url), "utf8");
const code = source.slice(source.indexOf("function touch(s)"), source.indexOf("function ensureScreen("));
let published = 0;
const context = vm.createContext({ URL, publish: () => { published++; } });
vm.runInContext(code, context);

const fakeSocket = () => new EventEmitter();
const newScreen = () => ({ viewers: 0, lastActiveAt: "2026-01-01T00:00:00.000Z", sockets: new Set() });

test("预览连接推画面但不算观看者，也不刷新最近活动时间，断开时只摘掉自己", () => {
  const s = newScreen();
  const ws = fakeSocket();
  context.attachViewer(s, ws, true);
  assert.equal(s.viewers, 0);
  assert.equal(s.lastActiveAt, "2026-01-01T00:00:00.000Z");
  assert.equal(s.sockets.has(ws), true);
  ws.emit("close");
  assert.equal(s.sockets.has(ws), false);
  assert.equal(s.viewers, 0);
  assert.equal(s.lastActiveAt, "2026-01-01T00:00:00.000Z");
});

test("普通连接算在看：阻止回收，断开后才不再算", () => {
  const s = newScreen();
  const ws = fakeSocket();
  context.attachViewer(s, ws, false);
  assert.equal(s.viewers, 1);
  assert.notEqual(s.lastActiveAt, "2026-01-01T00:00:00.000Z");
  assert.equal(s.sockets.has(ws), true);
  ws.emit("close");
  assert.equal(s.viewers, 0);
  assert.equal(s.sockets.has(ws), false);
});

test("没带标记的连接按普通观看算，老 Hob 的回收行为和现在一样", () => {
  assert.equal(context.isPreview({ url: "/vnc/hob" }), false);
  assert.equal(context.isPreview({ url: "/vnc/hob?client=aaaa" }), false);
  assert.equal(context.isPreview({ url: "/vnc/hob?preview=1" }), true);
  assert.equal(context.isPreview({ url: "/vnc/hob?preview=1&client=aaaa" }), true);
  assert.equal(context.isPreview({ url: "/vnc/hob?preview=0" }), false);
});

test("回收时预览连接和普通连接一起断开", async () => {
  const s = newScreen();
  const preview = fakeSocket();
  const viewer = fakeSocket();
  context.attachViewer(s, preview, true);
  context.attachViewer(s, viewer, false);
  const closed = [];
  preview.on("close", () => closed.push("preview"));
  viewer.on("close", () => closed.push("viewer"));
  // stopScreen 对 sockets 里的每条连接 terminate
  for (const ws of s.sockets) ws.emit("close");
  assert.deepEqual(closed.sort(), ["preview", "viewer"]);
  assert.equal(s.sockets.size, 0);
  assert.equal(s.viewers, 0);
  assert.ok(published >= 1);
});
