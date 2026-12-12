import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SharedLoginStore, pushCookiesToBrowsers } from "../desktopd/shared-login.mjs";

const cookie = (name, value, domain = "shop.example") => ({
  name,
  value,
  domain,
  path: "/",
  secure: false,
  httpOnly: false,
  session: true,
});

function makeTempDir(prefix = "hob-desktop-shared-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("pushCookiesToBrowsers 跳过 isolated 屏幕，只推送给共享且就绪的浏览器", async () => {
  const entries = new Map([
    ["src", { settledOk: true, isolated: false, stopping: false }],
    ["shared", { settledOk: true, isolated: false, stopping: false }],
    ["iso", { settledOk: true, isolated: true, stopping: false }],
    ["stopping", { settledOk: true, isolated: false, stopping: true }],
    ["pending", { settledOk: false, isolated: false, stopping: false }],
  ]);
  const pushed = [];
  await pushCookiesToBrowsers(
    "src",
    entries,
    [cookie("sid", "S1")],
    async (entry, cookies, removed) => {
      pushed.push({ entry, cookies, removed });
    },
    [{ name: "old", domain: "shop.example", path: "/" }],
  );
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].entry, entries.get("shared"));
  assert.equal(pushed[0].cookies.length, 1);
  assert.equal(pushed[0].removed.length, 1);
});

test("SharedLoginStore.forgetProfile 只清除该 profile 追踪标记并保留共享 Cookie 本体", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SharedLoginStore(dir);

  // 未写入任何数据时 forgetProfile 幂等返回 false 且不凭空创建目录
  assert.equal(await store.forgetProfile("missing"), false);
  assert.equal(fs.existsSync(store.paths.dir), false);

  await store.migrateProfile("a", [cookie("session", "from-a", "a.example")]);
  await store.migrateProfile("b", [cookie("token", "from-b", "b.example")]);

  const removed = await store.forgetProfile("a");
  assert.equal(removed, true);
  assert.equal(await store.forgetProfile("a"), false);

  const state = JSON.parse(fs.readFileSync(store.paths.state, "utf8"));
  assert.deepEqual(state.profiles, { b: true });

  // 共享 Cookie 本体必须完整保留（包含原本由 a 同步进去的 session）
  const snap = store.snapshot();
  assert.equal(snap.length, 2);
  assert.ok(snap.some((c) => c.name === "session" && c.value === "from-a"));
  assert.ok(snap.some((c) => c.name === "token" && c.value === "from-b"));

  // 被遗忘的 profile 重建后走首次迁移逻辑：不会覆盖已有共享同名 cookie
  const afterRejoin = await store.migrateProfile("a", [
    cookie("session", "stale-local", "a.example"),
    cookie("extra", "new-local", "c.example"),
  ]);
  assert.equal(afterRejoin.find((c) => c.name === "session")?.value, "from-a");
  assert.equal(afterRejoin.find((c) => c.name === "extra")?.value, "new-local");
});
