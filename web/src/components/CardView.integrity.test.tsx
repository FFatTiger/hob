import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CardRecord } from "../../../shared/types.ts";

vi.mock("../store.ts", () => ({
  answerCard: vi.fn(),
  saveCardValues: vi.fn(),
}));
vi.mock("./Markdown.tsx", () => ({ Markdown: ({ text }: { text: string }) => <span>{text}</span> }));

import { CardView } from "./CardView.tsx";

function renderCard(record: CardRecord): string {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  try {
    return renderToStaticMarkup(<CardView record={record} fresh={false} bare />);
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("425 CardView 动作标识与旧记录回退", () => {
  it("按 action_id 精确标出选中的 item 子按钮，同名按钮不错标", () => {
    const record: CardRecord = {
      id: "c-items",
      owner: { type: "assistant", assistantId: "hob" },
      status: "done",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: { title: "候选站点" },
        body: {
          elements: [
            {
              tag: "item",
              title: "北站广场",
              button: { tag: "button", text: "选择", action_id: "act-1", behaviors: [{ type: "callback", value: { action: "north" } }] },
            },
            {
              tag: "item",
              title: "南站东门",
              button: { tag: "button", text: "选择", action_id: "act-2", behaviors: [{ type: "callback", value: { action: "south" } }] },
            },
          ],
        },
      },
      actions: [
        { id: "act-1", kind: "button", label: "选择", itemTitle: "北站广场", actionName: "north" },
        { id: "act-2", kind: "button", label: "选择", itemTitle: "南站东门", actionName: "south" },
      ],
      result: {
        action: { tag: "button", action: "south" },
        actionId: "act-2",
        buttonText: "选择",
        itemTitle: "南站东门",
        actionName: "south",
      },
    };
    const html = renderCard(record);
    const chosenMatches = html.match(/hc-btn-chosen/g) ?? [];
    expect(chosenMatches).toHaveLength(1);
    const northIdx = html.indexOf("北站广场");
    const southIdx = html.indexOf("南站东门");
    const chosenIdx = html.indexOf("hc-btn-chosen");
    expect(chosenIdx).toBeGreaterThan(southIdx);
    expect(chosenIdx).toBeGreaterThan(northIdx);
    expect(html).not.toContain("hc-done-result");
  });

  it("旧记录没有 action_id 且同名按钮分不出是哪一个时，不猜，照原回执显示", () => {
    const record: CardRecord = {
      id: "c-legacy-ambiguous",
      owner: { type: "assistant", assistantId: "hob" },
      status: "done",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: { title: "旧站点卡" },
        body: {
          elements: [
            { tag: "item", title: "甲站点", button: { tag: "button", text: "选择" } },
            { tag: "item", title: "乙站点", button: { tag: "button", text: "选择" } },
          ],
        },
      },
      result: {
        action: { tag: "button" },
        buttonText: "选择",
      },
    };
    const html = renderCard(record);
    expect(html).not.toContain("hc-btn-chosen");
    expect(html).toContain("hc-done-result");
    expect(html).toContain("选择");
  });
});
