import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";

const storage = new Map<string, string>();
const api = vi.hoisted(() => ({
  addStar: vi.fn(),
  deleteStar: vi.fn(),
  stars: vi.fn(),
}));

vi.mock("../src/api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api.ts")>();
  return { ...original, realApi: { ...original.realApi, ...api } };
});
vi.mock("../src/theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => false,
}));

let store: typeof import("../src/store.ts");

beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
    innerWidth: 1440,
  });
  vi.stubGlobal("document", {
    documentElement: { classList: { toggle: () => undefined }, style: {} },
  });
  store = await import("../src/store.ts");
});

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("zh-CN");
  Object.assign(store.getState(), {
    page: "main",
    notice: null,
    stars: [
      {
        conversation: { kind: "assistant", id: "hob" },
        itemId: "a-1",
        speaker: "assistant",
        at: "2026-01-01T00:00:01Z",
        starredAt: "2026-01-01T00:00:02Z",
        text: "在的",
      },
    ],
    starsLoaded: true,
    conversationStars: { "assistant:hob": ["a-1"] },
    feed: [],
  });
});

describe("收藏先亮再存与失败退回", () => {
  it("收藏在接口返回前立即生效，失败退回并提示原因", async () => {
    let resolveAdd!: (value: { star: Record<string, unknown> }) => void;
    api.addStar.mockImplementationOnce(() => new Promise((resolve) => { resolveAdd = resolve; }));
    const pending = store.toggleStar({ kind: "assistant", id: "hob" }, "u-1");
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "u-1")).toBe(true);
    resolveAdd({
      star: {
        conversation: { kind: "assistant", id: "hob" },
        itemId: "u-1",
        speaker: "user",
        at: "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:03Z",
        text: "你好",
      },
    });
    await pending;
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "u-1")).toBe(true);

    api.addStar.mockRejectedValueOnce(new Error("磁盘已满"));
    await store.toggleStar({ kind: "assistant", id: "hob" }, "u-2");
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "u-2")).toBe(false);
    expect(store.getState().notice).toContain("收藏操作失败：磁盘已满");
  });

  it("取消收藏立即移除，失败恢复原位并提示原因", async () => {
    api.deleteStar.mockRejectedValueOnce(new Error("权限不足"));
    await store.toggleStar({ kind: "assistant", id: "hob" }, "a-1");
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "a-1")).toBe(true);
    expect(store.getState().stars.map((s) => s.itemId)).toEqual(["a-1"]);
    expect(store.getState().notice).toContain("收藏操作失败：权限不足");
  });
});
