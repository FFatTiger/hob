import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { apiState, handlers, preloadMermaidSpy } = vi.hoisted(() => ({
  apiState: {
    authed: false,
    failBootstrap: false,
  },
  handlers: {} as { onReconnect?: () => void },
  preloadMermaidSpy: vi.fn(() => Promise.resolve()),
}));

vi.mock("simple-intelligent-ui", async (importOriginal) => {
  const original = await importOriginal<typeof import("simple-intelligent-ui")>();
  return {
    ...original,
    preloadMermaid: preloadMermaidSpy,
  };
});

vi.mock("../src/api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api.ts")>();
  return {
    ...original,
    realApi: {
      ...original.realApi,
      me: async () => {
        if (!apiState.authed) throw new original.ApiError(401, "未登录");
        return {};
      },
      login: async (password: string) => {
        if (password !== "secret") throw new original.ApiError(401, "密码不正确");
        apiState.authed = true;
      },
      bootstrap: async () => {
        if (apiState.failBootstrap) throw new Error("网络异常");
        return {
          assistants: [{ id: "hob", name: "Hob", primary: true }],
          jobs: [],
          routines: [],
          approvals: [],
          settings: { revision: 1, settings: { general: { theme: "light", locale: "zh-CN" } } },
        };
      },
      groups: async () => [],
      groupItems: async () => ({ items: [], hasMore: false, jobs: [], approvals: [] }),
      items: async () => ({ items: [], hasMore: false, jobs: [], approvals: [] }),
      profile: async () => ({}),
      apps: async () => [],
      feed: async () => ({ posts: [] }),
      feedWatch: async () => ({ groups: [] }),
      stars: async () => ({ stars: [] }),
      visibility: async () => undefined,
      events: (h: { onReconnect: () => void }) => {
        handlers.onReconnect = h.onReconnect;
        return () => undefined;
      },
    },
  };
});

vi.mock("../src/theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => false,
}));

function setupGlobals(opts: { search?: string; withIdleCallback?: boolean } = {}) {
  const idleCallbacks: Array<() => void> = [];
  const requestIdleCallback = opts.withIdleCallback === false
    ? undefined
    : vi.fn((cb: IdleRequestCallback) => {
        idleCallbacks.push(() => cb({ didTimeout: false, timeRemaining: () => 50 }));
        return idleCallbacks.length;
      });
  const search = opts.search ?? "";
  vi.stubGlobal("location", { search, hash: "", origin: "http://127.0.0.1:31470" });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal("window", {
    location: { search, origin: "http://127.0.0.1:31470", replace: vi.fn() },
    matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
    innerWidth: 1440,
    ...(requestIdleCallback ? { requestIdleCallback } : {}),
  });
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: () => undefined,
    documentElement: { classList: { toggle: () => undefined }, style: {}, lang: "zh-CN" },
  });
  return { idleCallbacks, requestIdleCallback };
}

describe("图示引擎空闲预加载", () => {
  beforeEach(() => {
    vi.resetModules();
    preloadMermaidSpy.mockClear();
    apiState.authed = false;
    apiState.failBootstrap = false;
    handlers.onReconnect = undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("未登录停在登录页时不预加载；登录进入主界面后在空闲时调一次，重连不再重复调度", async () => {
    const { idleCallbacks, requestIdleCallback } = setupGlobals({ withIdleCallback: true });
    const store = await import("../src/store.ts");

    await store.start();
    expect(store.getState().phase).toBe("login");
    expect(requestIdleCallback).not.toHaveBeenCalled();
    expect(preloadMermaidSpy).not.toHaveBeenCalled();

    // 密码错误仍停在登录页，不预加载
    await store.login("wrong");
    expect(store.getState().phase).toBe("login");
    expect(requestIdleCallback).not.toHaveBeenCalled();
    expect(preloadMermaidSpy).not.toHaveBeenCalled();

    await store.login("secret");
    expect(store.getState().phase).toBe("ready");
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(preloadMermaidSpy).not.toHaveBeenCalled();

    idleCallbacks[0]!();
    expect(preloadMermaidSpy).toHaveBeenCalledTimes(1);

    // 断线重连会重新 loadBootstrap(true)，不再重复调度预加载
    handlers.onReconnect?.();
    await vi.waitFor(() => expect(store.getState().phase).toBe("ready"));
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(preloadMermaidSpy).toHaveBeenCalledTimes(1);
  });

  it("已登录直接进入主界面且浏览器无 requestIdleCallback 时，退回延时调用一次", async () => {
    vi.useFakeTimers();
    apiState.authed = true;
    setupGlobals({ withIdleCallback: false });
    const store = await import("../src/store.ts");

    await store.start();
    expect(store.getState().phase).toBe("ready");
    expect(preloadMermaidSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2999);
    expect(preloadMermaidSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(preloadMermaidSpy).toHaveBeenCalledTimes(1);
  });

  it("bootstrap 失败停在错误页时不预加载", async () => {
    apiState.authed = true;
    apiState.failBootstrap = true;
    const { requestIdleCallback } = setupGlobals({ withIdleCallback: true });
    const store = await import("../src/store.ts");

    await store.start();
    expect(store.getState().phase).toBe("error");
    expect(requestIdleCallback).not.toHaveBeenCalled();
    expect(preloadMermaidSpy).not.toHaveBeenCalled();
  });

  it("mock 演示/截图模式（?mock=1）进入主界面后不预加载", async () => {
    vi.useFakeTimers();
    const { requestIdleCallback } = setupGlobals({ search: "?mock=1&scene=s1", withIdleCallback: true });
    const store = await import("../src/store.ts");

    await store.start();
    expect(store.MOCK).toBe(true);
    expect(store.getState().phase).toBe("ready");
    expect(requestIdleCallback).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(preloadMermaidSpy).not.toHaveBeenCalled();
  });
});
