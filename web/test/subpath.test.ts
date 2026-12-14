import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appBasePath, appUrl, wsUrl } from "../src/base-url.ts";
import { desktopVncUrl } from "../src/desktop-vnc.ts";

vi.mock("../src/store.ts", () => ({ markUpdateReady: () => undefined }));
const { newerBuild } = await import("../src/pwa.ts");

function loadSwWithScope(scope: string) {
  const listeners = new Map<string, (event: any) => void>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const focused: string[] = [];
  const navigated: string[] = [];
  const fetched: string[] = [];
  const cached = new Map<string, Response>();
  const cacheObj = {
    put: vi.fn(async (key: string | Request, res: Response) => {
      cached.set(typeof key === "string" ? key : key.url, res);
    }),
    match: vi.fn(async (key: string | Request) => cached.get(typeof key === "string" ? key : key.url)),
  };
  const fetchMock = vi.fn(async (input: string | Request) => {
    const url = typeof input === "string" ? input : input.url;
    fetched.push(url);
    if (url === scope) {
      return new Response(
        '<!doctype html><script type="module" crossorigin src="./assets/index-AAA.js"></script><link rel="stylesheet" href="./assets/index-AAA.css">',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    return new Response("ok", { status: 200 });
  });
  const scopeUrl = new URL(scope);
  const windows: Array<{ url: string; focus: () => Promise<void>; navigate?: (u: string) => Promise<void> }> = [];
  const selfObj = {
    location: { origin: scopeUrl.origin, href: new URL("sw.js", scopeUrl).href },
    addEventListener: (type: string, fn: (event: any) => void) => { listeners.set(type, fn); },
    registration: {
      scope,
      active: null,
      showNotification: vi.fn(async (title: string, options: Record<string, unknown>) => { shown.push({ title, options }); }),
      getNotifications: vi.fn(async () => []),
    },
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async () => windows),
      openWindow: vi.fn(async (url: string) => { opened.push(url); }),
    },
    skipWaiting: vi.fn(async () => undefined),
  };
  const code = readFileSync(resolve(import.meta.dirname, "../public/sw.js"), "utf8");
  const cacheStorage = { open: vi.fn(async (_name: string) => cacheObj), keys: vi.fn(async (): Promise<string[]> => []), delete: vi.fn() };
  vm.runInNewContext(code, {
    self: selfObj,
    URL,
    Response,
    caches: cacheStorage,
    fetch: fetchMock,
  });
  async function dispatch(type: string, data = {}) {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({ ...data, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  }
  return { listeners, shown, opened, focused, navigated, fetched, cached, windows, fetchMock, cacheStorage, dispatch };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("base-url 子路径解析", () => {
  it("appUrl 在相对基路径 './' 下将站内路径和服务端根绝对路径解析为相对路径", () => {
    expect(appUrl("api/me", "./")).toBe("./api/me");
    expect(appUrl("./api/me", "./")).toBe("./api/me");
    expect(appUrl("/api/apps/daka/icon?v=abc", "./")).toBe("./api/apps/daka/icon?v=abc");
    expect(appUrl("/avatars/animals-flat/lion.webp", "./")).toBe("./avatars/animals-flat/lion.webp");
    expect(appUrl("/api/avatars/user-1/gen-1.webp", "./")).toBe("./api/avatars/user-1/gen-1.webp");
    expect(appUrl("/api/plugins/p1/avatars/s/a.webp", "./")).toBe("./api/plugins/p1/avatars/s/a.webp");
    expect(appUrl("./", "./")).toBe("./");
    expect(appUrl("/", "./")).toBe("./");
    expect(appUrl("", "./")).toBe("");
  });

  it("appUrl 保留外部 URL、data URL、blob URL 与协议相对地址不变", () => {
    expect(appUrl("https://cdn.example.com/a.png", "./")).toBe("https://cdn.example.com/a.png");
    expect(appUrl("http://127.0.0.1:8080/x", "./")).toBe("http://127.0.0.1:8080/x");
    expect(appUrl("//cdn.example.com/a.png", "./")).toBe("//cdn.example.com/a.png");
    expect(appUrl("data:image/png;base64,abc", "./")).toBe("data:image/png;base64,abc");
    expect(appUrl("blob:https://hob.example/123", "./")).toBe("blob:https://hob.example/123");
  });

  it("appUrl 在根路径 '/' 和显式子路径基路径下同样正确", () => {
    expect(appUrl("api/me", "/")).toBe("/api/me");
    expect(appUrl("/api/me", "/")).toBe("/api/me");
    expect(appUrl("api/me", "/assistant-app/")).toBe("/assistant-app/api/me");
    expect(appUrl("/avatars/a/b.webp", "/assistant-app")).toBe("/assistant-app/avatars/a/b.webp");
  });

  it("appBasePath 与 wsUrl 保留反向代理子路径并正确处理 index.html", () => {
    expect(appBasePath("/", "./")).toBe("/");
    expect(appBasePath("/assistant-app/", "./")).toBe("/assistant-app/");
    expect(appBasePath("/assistant-app/index.html", "./")).toBe("/assistant-app/");
    expect(appBasePath("/a/b/c/", "./")).toBe("/a/b/c/");

    vi.stubGlobal("location", { protocol: "https:", host: "hob.example", pathname: "/assistant-app/" } as Location);
    expect(wsUrl("api/events/ws?clientId=t1", "./")).toBe("wss://hob.example/assistant-app/api/events/ws?clientId=t1");
    expect(desktopVncUrl("cid", "screen-1", true)).toBe("wss://hob.example/assistant-app/api/desktop/vnc?screen=screen-1&client=cid&preview=1");

    vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:30148", pathname: "/" } as Location);
    expect(wsUrl("api/events/ws", "./")).toBe("ws://127.0.0.1:30148/api/events/ws");
  });
});

describe("pwa.ts newerBuild 支持相对路径和子路径构建产物", () => {
  const page = (src: string) => `<head><script type="module" crossorigin src="${src}"></script></head>`;
  it("识别 ./assets/ 与子路径 /assistant-app/assets/ 入口脚本变更", () => {
    expect(newerBuild(page("./assets/index-B.js"), "./assets/index-A.js")).toBe(true);
    expect(newerBuild(page("./assets/index-A.js"), "./assets/index-A.js")).toBe(false);
    expect(newerBuild(page("/assistant-app/assets/index-B.js"), "/assistant-app/assets/index-A.js")).toBe(true);
  });
});

describe("sw.js 在子路径 scope 下工作正常", () => {
  it.each(["/", "/a/", "/a/b/"])("%s 只清理自己 scope 的旧缓存，历史无前缀缓存留给根站", async (path) => {
    const { dispatch, cacheStorage } = loadSwWithScope(`https://hob.example${path}`);
    await dispatch("install");
    const current = cacheStorage.open.mock.calls[0]![0];
    const old = `hob-shell:${encodeURIComponent(path)}:v1`;
    expect(current).toMatch(`hob-shell:${encodeURIComponent(path)}:v`);
    cacheStorage.keys.mockResolvedValue([current, old, "console", "hob-other", "hob-shell-v6", "hob-shell-v99",
      "hob-shell:%2Fa%2Fb%2Fc%2F:v1", "hob-shell:%2Fother%2F:v1"]);
    await dispatch("activate");
    expect(cacheStorage.delete.mock.calls.flat()).toEqual(path === "/" ? [old, "hob-shell-v6"] : [old]);
  });

  it.each(["/", "/a/"])("%s 只给入口页提供离线壳，通知只跳转入口窗口", async (path) => {
    const scope = `https://hob.example${path}`;
    const { listeners, dispatch, windows, opened, fetchMock, cached } = loadSwWithScope(scope);
    await dispatch("install");
    const shell = cached.get(scope);
    const navigate = (url: string) => {
      const respondWith = vi.fn();
      listeners.get("fetch")!({ request: { method: "GET", mode: "navigate", url }, respondWith });
      return respondWith.mock.calls[0]?.[0];
    };
    const skip = vi.fn();
    for (const url of [`${scope}apps/site/`, `${scope}apps-auth?app=site`, `${scope}b/`, "https://other.example/"]) {
      expect(navigate(url)).toBeUndefined();
      windows.push({ url, focus: skip });
    }
    expect(cached.get(scope)).toBe(shell);
    for (const entry of ["?a=hob", "index.html#/chat/hob"]) {
      fetchMock.mockRejectedValueOnce(new Error("offline"));
      expect(await navigate(scope + entry)).toBe(shell);
      const focus = vi.fn(), move = vi.fn();
      windows.push({ url: scope + entry, focus, navigate: move });
      await dispatch("notificationclick", { notification: { close: vi.fn(), data: { url: "/#/group/g1" } } });
      expect(focus).toHaveBeenCalledOnce();
      expect(move).toHaveBeenCalledWith(`${scope}#/group/g1`);
      windows.pop();
    }
    await dispatch("notificationclick", { notification: { close: vi.fn() } });
    expect(skip).not.toHaveBeenCalled();
    expect(opened).toEqual([scope]);
  });

  it("precache、fetch 拦截、push 图标与跳转都落在子路径 scope 内", async () => {
    const scope = "https://hob.example/assistant-app/";
    const { listeners, shown, opened, fetched, cached, windows } = loadSwWithScope(scope);

    // 1. install -> precache 抓 scope 首页及 ./assets/*
    const installWaits: Promise<unknown>[] = [];
    listeners.get("install")!({ waitUntil: (p: Promise<unknown>) => installWaits.push(p) });
    await Promise.all(installWaits);
    expect(fetched).toContain(scope);
    expect(fetched).toContain(`${scope}assets/index-AAA.js`);
    expect(fetched).toContain(`${scope}assets/index-AAA.css`);
    expect(cached.has(scope)).toBe(true);
    expect(cached.has(`${scope}assets/index-AAA.js`)).toBe(true);

    // 2. fetch：不拦子路径下的 api/，不拦 scope 外的路径，拦子路径下的 assets/ 和 fonts/
    const respondApi = vi.fn();
    listeners.get("fetch")!({
      request: { method: "GET", mode: "cors", url: `${scope}api/bootstrap` },
      respondWith: respondApi,
    });
    expect(respondApi).not.toHaveBeenCalled();

    const respondOutside = vi.fn();
    listeners.get("fetch")!({
      request: { method: "GET", mode: "cors", url: "https://hob.example/other-app/assets/x.js" },
      respondWith: respondOutside,
    });
    expect(respondOutside).not.toHaveBeenCalled();

    const respondFont = vi.fn();
    listeners.get("fetch")!({
      request: { method: "GET", mode: "cors", url: `${scope}fonts/inter-latin.woff2` },
      respondWith: respondFont,
    });
    expect(respondFont).toHaveBeenCalledTimes(1);

    // 3. push：服务端下发 /#/group/g1、/?a=hob、/ 时全部解析到子路径 scope 内
    const pushWaits: Promise<unknown>[] = [];
    const push = listeners.get("push")!;
    push({ data: { json: () => ({ title: "群", body: "新消息", url: "/#/group/g1", tag: "group:g1" }) }, waitUntil: (p: Promise<unknown>) => pushWaits.push(p) });
    push({ data: { json: () => ({ title: "Hob", body: "助手回复", url: "/?a=hob" }) }, waitUntil: (p: Promise<unknown>) => pushWaits.push(p) });
    push({ data: { json: () => ({ title: "Hob", body: "测试", url: "/" }) }, waitUntil: (p: Promise<unknown>) => pushWaits.push(p) });
    await Promise.all(pushWaits);

    expect(shown[0]?.options).toMatchObject({
      icon: `${scope}icons/icon-192.png`,
      badge: `${scope}icons/favicon-32.png`,
      navigate: `${scope}#/group/g1`,
    });
    expect(shown[1]?.options).toMatchObject({ navigate: `${scope}?a=hob` });
    expect(shown[2]?.options).toMatchObject({ navigate: scope });

    // 4. notificationclick：忽略同源其他子路径窗口，只在当前 scope 内打开
    const otherAppFocus = vi.fn(async () => undefined);
    windows.push({ url: "https://hob.example/other-app/", focus: otherAppFocus });
    const clickWaits: Promise<unknown>[] = [];
    listeners.get("notificationclick")!({
      notification: { close: vi.fn(), data: { url: "/#/group/g1" } },
      waitUntil: (p: Promise<unknown>) => clickWaits.push(p),
    });
    await Promise.all(clickWaits);
    expect(otherAppFocus).not.toHaveBeenCalled();
    expect(opened).toEqual([`${scope}#/group/g1`]);
  });
});

describe("入口 HTML 与 manifest 使用相对路径", () => {
  it("web/index.html 不包含根绝对的 manifest 或图标路径", () => {
    const html = readFileSync(resolve(import.meta.dirname, "../index.html"), "utf8");
    expect(html).toContain('href="./manifest.webmanifest?v=4"');
    expect(html).toContain('href = "./manifest-dark.webmanifest?v=4"');
    expect(html).toContain('href="./icons/favicon-32.png?v=3"');
    expect(html).toContain('href="./icons/apple-touch-icon-180.png?v=3"');
    expect(html).not.toMatch(/(?:href|src)="\/(?:manifest|icons|assets|fonts)\b/);
  });

  it("manifest.webmanifest 与 manifest-dark.webmanifest 使用相对 start_url / scope / icons", () => {
    for (const file of ["../public/manifest.webmanifest", "../public/manifest-dark.webmanifest"]) {
      const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, file), "utf8")) as {
        start_url: string;
        scope: string;
        icons: Array<{ src: string }>;
      };
      expect(manifest.start_url).toBe("./");
      expect(manifest.scope).toBe("./");
      for (const icon of manifest.icons) {
        expect(icon.src.startsWith("./icons/")).toBe(true);
      }
    }
  });
});
