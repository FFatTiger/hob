import { describe, expect, it } from "vitest";
import { cardIsLive, cardIsQuickChoice, cardNeedsRecord, parseReply } from "../../packages/simple-intelligent-ui/src/index.ts";
import { createMock, SCENE_UI, type SceneId } from "./mock.ts";
import { CARD_SHOWCASE_DATA, type ShowcaseModelKey } from "./mock-card-showcase.ts";

const MODELS: ShowcaseModelKey[] = ["glm", "deepseek", "gemini", "qwen"];

describe("418 card showcase mock scenes", () => {
  it("registers all 8 light/dark scenes and loads all 24 user prompts without truncation", async () => {
    for (const model of MODELS) {
      const lightScene = `card-showcase-${model}` as SceneId;
      const darkScene = `card-showcase-${model}-dark` as SceneId;
      expect(SCENE_UI[lightScene].dark).toBe(false);
      expect(SCENE_UI[darkScene].dark).toBe(true);

      const api = createMock(lightScene);
      const page = await api.items("hob");
      const users = page.items.filter((item) => item.kind === "user");
      expect(users).toHaveLength(24);
      expect(page.hasMore).toBe(false);

      const cardById = new Map((page.cards ?? []).map((record) => [record.id, record]));
      for (const item of page.items) {
        if (item.kind !== "assistant") continue;
        const parsed = parseReply(item.text);
        const cardSegs = parsed.segments.filter((s) => s.type === "card");
        if (cardSegs.some((s) => cardNeedsRecord(s.card))) {
          expect(item.cards?.length).toBe(cardSegs.length);
          cardSegs.forEach((seg, idx) => {
            const id = item.cards?.[idx];
            if (cardNeedsRecord(seg.card)) {
              expect(id).toBeTruthy();
              expect(cardById.get(id!)).toBeDefined();
            } else {
              expect(id).toBeNull();
            }
          });
        }
      }
    }
  });

  it("supports clicking quick-choice, saving live card values, and submitting question cards", async () => {
    const api = createMock("card-showcase-glm");
    const page = await api.items("hob");
    const cards = page.cards ?? [];

    const quick = cards.find((c) => cardIsQuickChoice(c.card));
    const live = cards.find((c) => cardIsLive(c.card));
    const question = cards.find((c) => !cardIsQuickChoice(c.card) && !cardIsLive(c.card));
    expect(quick).toBeDefined();
    expect(live).toBeDefined();
    expect(question).toBeDefined();

    const saved = await api.saveCardValues(live!.id, { note: "test" });
    expect(saved.card?.status).toBe("open");
    expect(saved.card?.values?.note).toBe("test");

    const quickDone = await api.answerCard(quick!.id, {
      action: { tag: "select_static", name: "restaurant", value: "老街本帮菜" },
      form_value: { restaurant: "老街本帮菜" },
    });
    expect(quickDone.card?.status).toBe("done");

    const qDone = await api.answerCard(question!.id, {
      action: { tag: "button", value: "confirm" },
      button_text: "确认报名",
      form_value: { wood: "黑胡桃木" },
    });
    expect(qDone.card?.status).toBe("done");
  });

  it("contains no local paths or tokens in exported showcase data", () => {
    const serialized = JSON.stringify(CARD_SHOWCASE_DATA);
    expect(serialized).not.toMatch(/\/Users\/|\/home\/|\/hob-skills\/|\/hob-data\/|Bearer |ghp_|sk-/);
  });
});
