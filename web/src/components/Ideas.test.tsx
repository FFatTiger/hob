// 灵感在首页那一节和灵感页长什么样。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary, Idea } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({ ideas: [] as Idea[] }));
vi.mock("../store.ts", () => ({
  useAppSelect: () => ({ ideas: state.ideas, assistants: [{ id: "hob", name: "Hob", sprite: "hob" }] as AssistantSummary[], ideaFocusId: null }),
  shallow: () => true,
  chatIdea: vi.fn(), clearIdeaFocus: vi.fn(), dismissIdea: vi.fn(), goHome: vi.fn(), openIdeas: vi.fn(), startIdea: vi.fn(),
}));
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span className="avatar" /> }));
vi.mock("./HomeBoard.tsx", () => ({ useCardFocus: () => null }));
vi.mock("./HomeBits.tsx", () => ({ HomeSec: ({ title, aside, children }: { title: string; aside?: React.ReactNode; children: React.ReactNode }) => <section><h2>{title}{aside}</h2>{children}</section> }));

import { HomeIdeas, IdeasPage } from "./Ideas.tsx";

const idea = (id: string, extra: Partial<Idea> = {}): Idea => ({ id, assistantId: "hob", at: "2026-12-03T02:00:00.000Z", text: `想法 ${id}`, action: "来吧", say: "来吧。", ...extra });

describe("首页的灵感", () => {
  it("一条都没有时整节不出现", () => {
    expect(renderToStaticMarkup(<HomeIdeas ideas={[]} assistants={[]} />)).toBe("");
  });

  it("只放最新两条，只有那句话，带「全部」", () => {
    const html = renderToStaticMarkup(<HomeIdeas ideas={[idea("1", { why: "因为甲" }), idea("2"), idea("3")]} assistants={[]} />);
    expect(html).toContain("想法 1");
    expect(html).toContain("想法 2");
    expect(html).not.toContain("想法 3");
    expect(html).not.toContain("因为甲");
    expect(html).not.toContain("来吧");
    expect(html).toContain("全部");
  });
});

describe("灵感页", () => {
  it("一张卡：名字、那句话、来由、主按钮、聊聊、不需要", () => {
    state.ideas = [idea("1", { why: "因为甲" })];
    const html = renderToStaticMarkup(<IdeasPage />);
    for (const piece of ["Hob", "想法 1", "因为甲", ">来吧</button>", ">聊聊</button>", "aria-label=\"不需要\""]) expect(html).toContain(piece);
  });

  it("空页说实话", () => {
    state.ideas = [];
    expect(renderToStaticMarkup(<IdeasPage />)).toContain("暂无灵感");
  });
});
