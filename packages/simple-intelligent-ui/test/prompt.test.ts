import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CARD_ICONS, parseReply } from "../src/index.ts";
import {
  CARD_CHEATSHEET_EN,
  CARD_CHEATSHEET_ZH,
  CARD_GUIDE_EN,
  CARD_GUIDE_ZH,
  getCardCheatsheet,
  getCardGuide,
} from "../src/prompt/index.ts";

function parserTags(source: string): string[] {
  return [...new Set([...source.matchAll(/case "([a-z]+)":/g)].map((m) => m[1]!))].sort();
}

function guideTags(text: string): string[] {
  const skip = new Set(["card", "summary", "col", "option"]);
  return [...new Set([...text.matchAll(/<([a-z]+)[\s>]/g)].map((m) => m[1]!).filter((tag) => !skip.has(tag)))].sort();
}

describe("simple-intelligent-ui/prompt", () => {
  it("returns zh and en cheatsheets and guides via helpers", () => {
    expect(getCardCheatsheet("en")).toBe(CARD_CHEATSHEET_EN);
    expect(getCardCheatsheet("zh")).toBe(CARD_CHEATSHEET_ZH);
    expect(getCardCheatsheet()).toBe(CARD_CHEATSHEET_EN);

    expect(getCardGuide("en")).toBe(CARD_GUIDE_EN);
    expect(getCardGuide("zh")).toBe(CARD_GUIDE_ZH);
    expect(getCardGuide()).toBe(CARD_GUIDE_EN);

    expect(CARD_CHEATSHEET_ZH.length).toBeGreaterThan(1000);
    expect(CARD_CHEATSHEET_EN.length).toBeGreaterThan(1000);
    expect(CARD_GUIDE_ZH).toContain("# 写卡片");
    expect(CARD_GUIDE_EN).toContain("# Writing Inline Cards");
  });

  it("documents only component tags and icon names recognized by the parser", () => {
    const parserSource = readFileSync(new URL("../src/inline-cards.ts", import.meta.url), "utf8");
    const known = parserTags(parserSource);
    for (const [label, guide] of [["zh", CARD_GUIDE_ZH], ["en", CARD_GUIDE_EN]] as const) {
      for (const tag of guideTags(guide)) {
        expect(known, `${label} guide mentions <${tag}> not in parser`).toContain(tag);
      }
      for (const match of guide.matchAll(/icon="([a-z]+)"/g)) {
        expect(CARD_ICONS, `${label} guide mentions icon="${match[1]}"`).toContain(match[1]);
      }
    }
    const sample = parseReply('<card title="Smoke"><stat label="A" value="1" /></card>');
    expect(sample.issues).toEqual([]);
  });
});
