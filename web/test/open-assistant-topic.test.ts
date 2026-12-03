import { describe, expect, it, vi } from "vitest";

const memory = new Map<string, string>();
vi.stubGlobal("window", Object.assign(globalThis, { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.stubGlobal("location", new URL("http://127.0.0.1/"));
vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) });
vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], more: false }), { headers: { "content-type": "application/json" } })));
const { getState, openAssistant } = await import("../src/store.ts");

const topic = (id: string, extra: object = {}) => ({ id, assistantId: "w", name: id, createdAt: "2026-01-01T00:00:00Z", unread: 0, busy: false, ...extra });
function setup(extra: object) {
  Object.assign(getState(), {
    page: "main", sel: null, tsel: null, gsel: null, approvals: {}, jobs: {},
    assistants: [{ id: "w", name: "Writer", duty: "", topics: true, unread: 0, busy: false, createdAt: "2026-01-01T00:00:00Z" }],
    assistantTopics: [topic("t-a"), topic("t-b"), topic("t-c")],
    ...extra,
  });
}
const open = async () => { openAssistant("w"); await new Promise((r) => setTimeout(r, 0)); return getState().tsel; };

describe("点多话题助手进哪个话题", () => {
  it("等你回答的、正在回复的、在跑任务的、有新回复的话题优先，没事就进主对话", async () => {
    setup({ approvals: { q: { id: "q", status: "pending", assistantId: "w", topicId: "t-b", source: "job", createdAt: "2026-01-01T00:00:00Z" } } });
    expect(await open()).toBe("t-b");

    setup({ assistantTopics: [topic("t-a"), topic("t-b"), topic("t-c", { busy: true })] });
    expect(await open()).toBe("t-c");

    setup({ jobs: { j: { id: "j", assistantId: "w", topicId: "t-a", status: "running", createdAt: "2026-01-01T00:00:00Z", activity: [] } } });
    expect(await open()).toBe("t-a");

    setup({ assistantTopics: [topic("t-a", { unread: 1, last: { text: "", at: "2026-01-01T00:00:00Z" } }), topic("t-b", { unread: 2, last: { text: "", at: "2026-01-02T00:00:00Z" } })] });
    expect(await open()).toBe("t-b");

    // 主对话自己在回复：进主对话
    setup({ assistantTopics: [topic("t-a", { busy: true })] });
    getState().assistants[0]!.busy = true;
    expect(await open()).toBeNull();

    setup({});
    expect(await open()).toBeNull();
  });
});
