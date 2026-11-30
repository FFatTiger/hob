// 外观页的头像：只有「形象」「画风」两行卡；最后一张「＋」是设计新的，点已经在用的画风进去看详情。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ANIMALS_CLAY_SERIES, ANIMALS_FLAT_SERIES, FLAME_SERIES } from "../../../shared/avatar-series.ts";
import type { AssistantSummary } from "../../../shared/types.ts";

import { AvatarPicker, styleTap } from "./AvatarPicker.tsx";

const assistant = (over: Partial<AssistantSummary> & { id: string }): AssistantSummary => ({
  name: over.id,
  duty: "",
  sprite: "hob",
  primary: false,
  pinned: false,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  unread: 0,
  busy: false,
  ...over,
});

const team = [assistant({ id: "hob", name: "Hob", primary: true }), assistant({ id: "page", name: "写作" })];

function render(over: Partial<Parameters<typeof AvatarPicker>[0]> = {}) {
  return renderToStaticMarkup(
    <AvatarPicker
      items={[FLAME_SERIES, ANIMALS_FLAT_SERIES, ANIMALS_CLAY_SERIES]}
      value={ANIMALS_FLAT_SERIES.id}
      assistants={team}
      onPick={vi.fn()}
      onOpen={vi.fn()}
      onDesign={vi.fn()}
      {...over}
    />,
  );
}

describe("外观页的头像", () => {
  it("只有形象和画风两行：没有说明段落，也没有单独占一行的入口", () => {
    const html = render();
    const plain = html.replace(/<[^>]+>/g, "\n");
    expect(plain).toContain("形象");
    expect(plain).toContain("画风");
    // 说明文字和链接行都不在了
    expect(plain).not.toContain("看这一套的全部角色");
    expect(html).not.toContain("avatar-links");
    expect(plain).not.toContain("形象决定");
  });

  it("形象那行最后一张是「＋」（设计一套新的）", () => {
    const html = render();
    expect(html).toContain('aria-label="设计一套新的"');
    const cards = [...html.matchAll(/class="avatar-card(?: [a-z-]+)?"/g)];
    expect(cards.length).toBe(3);
  });

  it("画风那行只摆这个形象已经有的画风，在用的那张带勾和进入详情的箭头", () => {
    const html = render();
    const styles = html.slice(html.indexOf('aria-label="画风"'));
    expect(styles).toContain("avatar-check");
    expect(styles).toContain("avatar-style-chev");
    // 黏土和扁平是同一张角色表的两种画风；火苗在另一个形象里
    expect(styles.match(/class="avatar-style(?: on| draft)?"/g)).toHaveLength(2);
  });

  it("点画风卡：还在设计的、已经在用的进详情，其余换过去", () => {
    expect(styleTap({ draft: false, on: false })).toBe("pick");
    expect(styleTap({ draft: false, on: true })).toBe("open");
    expect(styleTap({ draft: true, on: false })).toBe("open");
  });

  it("没加载的头像说清哪里不对", () => {
    const html = render({ errors: [{ source: "user", id: "broken", name: "坏掉的", errors: ["少了画风"] }] });
    expect(html).toContain('role="alert"');
    expect(html).toContain("坏掉的");
    expect(html).toContain("少了画风");
  });
});
