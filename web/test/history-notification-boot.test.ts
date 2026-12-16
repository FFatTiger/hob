import { beforeAll, describe, expect, it, vi } from "vitest";

// 从通知点进来，一打开就在对话里：第一条历史是首页（地址也是首页），首帧画完才压对话这一条
const { app } = vi.hoisted(() => ({
  app: { page: "main", section: null, sub: null, gsel: null as string | null, sel: "hob" as string | null, mobile: "chat", sheet: false, panelStack: [] as { kind: string }[], viewer: null },
}));
vi.mock("../src/store.ts", () => ({
  getState: () => app,
  subscribe: () => () => undefined,
  leaveChat: () => { app.mobile = "list"; },
  backPanel: () => undefined, closeApp: () => undefined, closeFeedWatch: () => undefined, leaveTopicList: () => undefined, goHome: () => undefined,
  closeImageViewer: () => undefined, closeTextReader: () => undefined, closeKnowledge: () => undefined, closePlugins: () => undefined, openPlugins: () => undefined, closeSettings: () => undefined, closeSheet: () => undefined, closeSub: () => undefined, setMobile: () => undefined, setSection: () => undefined,
}));

const entries: { state: { hobDepth: number }; url: string }[] = [];
const frames: (() => void)[] = [];

beforeAll(async () => {
  vi.stubGlobal("location", { pathname: "/", search: "?a=hob", hash: "" });
  vi.stubGlobal("window", { innerWidth: 390, addEventListener: () => undefined });
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => { frames.push(fn); return 0; });
  vi.stubGlobal("history", {
    get state() { return entries.at(-1)?.state; },
    replaceState: (state: { hobDepth: number }, _: string, url: string) => { entries[Math.max(entries.length - 1, 0)] = { state, url }; },
    pushState: (state: { hobDepth: number }, _: string, url: string) => { entries.push({ state, url }); },
    go: () => undefined,
  });
  const { startHistory } = await import("../src/history.ts");
  startHistory();
});

describe("从通知打开", () => {
  it("第一条是首页，两帧后才压对话，地址里不留 ?a=", () => {
    expect(entries).toEqual([{ state: { hobDepth: 0 }, url: "/" }]);
    frames.shift()!();
    expect(entries).toHaveLength(1);
    frames.shift()!();
    expect(entries.map((e) => e.state.hobDepth)).toEqual([0, 1]);
    expect(entries[1]!.url).toBe("/#/chat/hob");
  });
});
