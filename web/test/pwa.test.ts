import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/store.ts", () => ({ markUpdateReady: () => undefined }));
const { newerBuild } = await import("../src/pwa.ts");

function loadSw() {
  const listeners = new Map<string, (event: any) => void>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const existingNotifications: { data?: { url?: string }; close: ReturnType<typeof vi.fn> }[] = [];
  const opened: string[] = [];
  const selfObj = {
    location: { origin: "https://hob.example" },
    addEventListener: (type: string, fn: (event: any) => void) => { listeners.set(type, fn); },
    registration: {
      active: null,
      showNotification: vi.fn(async (title: string, options: Record<string, unknown>) => { shown.push({ title, options }); }),
      getNotifications: vi.fn(async () => existingNotifications),
    },
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async () => []),
      openWindow: vi.fn(async (url: string) => { opened.push(url); }),
    },
    skipWaiting: vi.fn(async () => undefined),
  };
  const code = readFileSync(resolve(import.meta.dirname, "../public/sw.js"), "utf8");
  vm.runInNewContext(code, { self: selfObj, URL, Response, caches: { open: vi.fn(), keys: vi.fn(async () => []), delete: vi.fn() }, fetch: vi.fn() });
  return { listeners, shown, existingNotifications, opened, selfObj };
}

describe("Hob 的 SW 注册", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([true, false])("子路径注册成功为 %s 时，刷新都不通知父站的 waiting worker", async (success) => {
    vi.stubEnv("BASE_URL", "./");
    const scope = "https://hob.example/a/b/";
    const parent = { scope: "https://hob.example/", active: {}, waiting: { postMessage: vi.fn() } };
    const own = { scope, active: {}, waiting: { postMessage: vi.fn() }, addEventListener: vi.fn() };
    const register = vi.fn(async () => { if (!success) throw new Error("unavailable"); return own; });
    const serviceWorker = { register, getRegistration: vi.fn(async () => parent), addEventListener: vi.fn() };
    vi.stubGlobal("navigator", { serviceWorker });
    vi.stubGlobal("document", { baseURI: `${scope}index.html?a=hob`, querySelector: () => null, addEventListener: vi.fn() });
    vi.stubGlobal("location", { reload: vi.fn() });
    vi.stubGlobal("window", { addEventListener: (_event: string, load: () => void) => load() });
    const { registerServiceWorker, applyUpdate } = await import("../src/pwa.ts");
    vi.useFakeTimers();
    try {
      registerServiceWorker(vi.fn());
      await applyUpdate();
      expect(parent.waiting.postMessage).not.toHaveBeenCalled();
      expect(register).toHaveBeenCalledWith("./sw.js", { scope: "./" });
      if (success) expect(own.waiting.postMessage).toHaveBeenCalledWith("skip-waiting");
      else expect(location.reload).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

describe("newerBuild", () => {
  const page = (src: string) => `<head><script type="module" crossorigin src="${src}"></script></head>`;
  it("服务器上的入口脚本换了才算有新构建", () => {
    expect(newerBuild(page("/assets/index-B.js"), "/assets/index-A.js")).toBe(true);
    expect(newerBuild(page("/assets/index-A.js"), "/assets/index-A.js")).toBe(false);
  });
  it("取不到首页或者自己不是构建出来的页面，不提示", () => {
    expect(newerBuild("", "/assets/index-A.js")).toBe(false);
    expect(newerBuild(page("/assets/index-B.js"), "")).toBe(false);
  });
});

describe("sw.js 通知行为", () => {
  it("同一个对话的推送用会话目标作 tag 并 renotify，新的顶掉旧的；没带 tag 的通知照旧", async () => {
    const { listeners, shown } = loadSw();
    const waitPromises: Promise<unknown>[] = [];
    const push = listeners.get("push")!;

    push({
      data: { json: () => ({ title: "话题 A", body: "第一条", url: "/#/group/g1", tag: "group:g1" }) },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });
    push({
      data: { json: () => ({ title: "话题 A", body: "第二条", url: "/#/group/g1", tag: "group:g1" }) },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });
    push({
      data: { json: () => ({ title: "Hob", body: "测试通知", url: "/" }) },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });
    await Promise.all(waitPromises);

    expect(shown).toHaveLength(3);
    expect(shown[0]?.options).toMatchObject({ body: "第一条", tag: "group:g1", renotify: true, data: { url: "/#/group/g1" }, navigate: "https://hob.example/#/group/g1" });
    // 同一个 tag：浏览器里只剩最新这条，仍会提醒
    expect(shown[1]?.options).toMatchObject({ body: "第二条", tag: "group:g1", renotify: true });
    // 测试通知这种没有对话的通知不合并
    expect(shown[2]?.options).not.toHaveProperty("tag");
    expect(shown[2]?.options).not.toHaveProperty("renotify");
  });

  it("点开通知时清理同 url 旧通知，不影响其他会话通知", async () => {
    const { listeners, existingNotifications, opened } = loadSw();
    const same1 = { data: { url: "/#/group/g1" }, close: vi.fn() };
    const same2 = { data: { url: "/#/group/g1" }, close: vi.fn() };
    const other = { data: { url: "/#/group/g2" }, close: vi.fn() };
    existingNotifications.push(same1, same2, other);

    const clickedClose = vi.fn();
    const waitPromises: Promise<unknown>[] = [];
    listeners.get("notificationclick")!({
      notification: { close: clickedClose, data: { url: "/#/group/g1" } },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });
    await Promise.all(waitPromises);

    expect(clickedClose).toHaveBeenCalledTimes(1);
    expect(same1.close).toHaveBeenCalledTimes(1);
    expect(same2.close).toHaveBeenCalledTimes(1);
    expect(other.close).not.toHaveBeenCalled();
    expect(opened).toEqual(["https://hob.example/#/group/g1"]);
  });
});
