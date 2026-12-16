import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CardRecord, Item } from "../../../shared/types.ts";
import { parseReply } from "simple-intelligent-ui";

const state = vi.hoisted(() => ({ cards: {} as Record<string, CardRecord> }));

vi.mock("../store.ts", () => {
  const get = () => ({
    assistants: [], approvals: {}, drafts: {}, delegations: {}, livePages: {}, stars: [], sel: "hob", gsel: null, tsel: null, tick: 0,
    settings: { revision: 1, settings: { general: { avatarSeries: "flame" } } },
    jobs: {}, cards: state.cards,
  });
  return {
    useApp: get,
    useAppSelect: <T,>(fn: (s: ReturnType<typeof get>) => T) => fn(get()),
    shallow: Object.is,
    getState: get,
    pendingOf: () => undefined,
    pendingKeyOf: () => null,
    photoUrl: (path: string) => path, fileUrl: (path: string) => path,
  };
});
vi.mock("./Markdown.tsx", () => ({ Markdown: ({ text }: { text: string }) => <span className="md-text">{text}</span> }));
vi.mock("./ImageGen.tsx", () => ({ ImageGenCard: () => null }));

import { ItemList, itemCopyText } from "./Items.tsx";

const at = "2026-01-01T00:00:00Z";
const DISPLAY = '<card title="本周汇总" badge="需关注" tone="warning">\n<stat label="平均棚温" value="24.6°C" note="达标" tone="good" />\n</card>';
const FORM = '<card title="通风安排">\n<choice name="vent" label="什么时候放风" options="今天|明天" required />\n<button primary submit>定下来</button>\n</card>';
const reply = `四棚这周整体正常。\n\n${DISPLAY}\n\n要不要我这两天盯着通风？\n\n${FORM}`;

function render(item: Item) {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  try { return renderToStaticMarkup(<ItemList items={[item]} />); }
  finally { vi.unstubAllGlobals(); }
}

/** 按出现顺序取这块是什么：气泡文字、表格卡、卡片 */
function order(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/class="([^"]*)"/g)) {
    const classes = m[1]!.split(/\s+/);
    if (classes.includes("hc") && classes.includes("b") && classes.includes("q")) out.push("card");
    else if (classes.includes("tablecard")) out.push("table");
    else if (classes.includes("b") && !classes.includes("q")) out.push("bubble");
  }
  return out;
}

describe("回复正文里的卡片", () => {
  it("一条回复按「文字 → 卡片 → 文字 → 卡片」的顺序显示，卡片里没有标签原文", () => {
    const html = render({ kind: "assistant", id: "a-1", at, text: reply, cards: [null, null] });
    expect(order(html)).toEqual(["bubble", "card", "bubble", "card"]);
    expect(html).toContain("本周汇总");
    expect(html).toContain("平均棚温");
    expect(html).toContain("需关注");
    expect(html).toContain("通风安排");
    expect(html).not.toContain("&lt;card");
    expect(html).not.toContain("<card");
    expect(html).not.toContain("hc-skeleton");
    // 复制用的文字里也没有标签
    expect(html).not.toContain("&lt;stat");
  });

  it("交互卡片按服务端记录显示：提交后是「已提交」、填了什么；记录没就位前先只读地画出来", () => {
    const record: CardRecord = {
      id: "c-1", owner: { type: "assistant", assistantId: "hob" }, status: "done",
      card: { schema: "2.0", header: { title: "通风安排" }, body: { elements: [
        { tag: "select_static", name: "vent", label: "什么时候放风", options: [{ text: "今天", value: "今天" }, { text: "明天", value: "明天" }], required: true },
        { tag: "button", text: "定下来", type: "primary_filled", form_action_type: "submit" },
      ] } },
      result: { action: { tag: "button" }, buttonText: "定下来", fields: { vent: "明天" } },
      createdAt: at,
    };
    state.cards = { "c-1": record };
    const done = render({ kind: "assistant", id: "a-1", at, text: reply, cards: [null, "c-1"] });
    expect(done.match(/class="[^"]*\bhc\b[^"]*\bb q\b/g)).toHaveLength(2);
    expect(done).toContain("已提交");
    expect(done).toContain("什么时候放风");
    expect(done).toContain("明天");
    expect(done).not.toContain("hc-skeleton");
    // 记录还没建好（流式里）或是纯展示：不能操作，按钮禁用但不消失
    state.cards = {};
    const live = render({ kind: "assistant", id: "a-1", at, text: reply, streaming: true });
    expect(live.match(/class="[^"]*\bhc\b[^"]*\bb q\b/g)).toHaveLength(2);
    expect(live).toContain("hc-disabled");
    expect(live).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>定下来<\/button>/);
    expect(live).not.toContain("已提交");
    state.cards = {};
  });

  it("流式生成中途：写完的卡片直接显示，正在写的那张标题有了显示标题、半截标签不闪出来，标题没出来前显示骨架", () => {
    const partial = `汇总出来了。\n\n${DISPLAY}\n\n另外，通风这样安排：\n\n<card title="通风安排">\n<choice name="vent" label="什么时候放风" options="今天|明`;
    const html = render({ kind: "assistant", id: "a-1", at, text: partial, streaming: true });
    expect(order(html)).toEqual(["bubble", "card", "bubble", "card"]);
    expect(html).toContain("本周汇总");
    expect(html).toContain("通风安排");
    expect(html).not.toContain("<card");
    expect(html).not.toContain("&lt;card");
    expect(html).not.toContain("&lt;choice");
    // 只有标题、还没写出组件的卡片
    const bare = render({ kind: "assistant", id: "a-2", at, text: '先看结论。\n\n<card title="生成中">', streaming: true });
    expect(bare).toContain("生成中");
    expect(bare.match(/class="[^"]*\bhc\b[^"]*\bb q\b/g)).toHaveLength(1);
    // 标题还没出来：骨架
    const skeleton = render({ kind: "assistant", id: "a-3", at, text: "先看结论。\n\n<card>\n<stat label=\"a\" value=\"1\" />", streaming: true });
    expect(skeleton).toContain("hc-skeleton-title");
    // 末尾是半截 `<ca`：不进气泡
    const tail = render({ kind: "assistant", id: "a-4", at, text: "先给结论。\n\n<ca", streaming: true });
    expect(tail).not.toContain("&lt;ca");
    expect(tail).toContain("先给结论");
  });

  it("没写卡片的回复照旧是气泡（表格还是单独一张卡），代码块里的 <card> 不动", () => {
    const plain = render({ kind: "assistant", id: "a-1", at, text: "一句话。\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n结尾。" });
    expect(order(plain)).toEqual(["bubble", "table", "bubble"]);
    const code = render({ kind: "assistant", id: "a-2", at, text: "比如：\n\n```html\n<card title=\"不是卡片\"><stat label=\"a\" value=\"1\" /></card>\n<stat label=\"b\" value=\"2\" />\n```\n" });
    expect(code).not.toContain("b q hc");
    expect(code).toContain("不是卡片");
  });

  it("群里的回复同样按顺序显示（群时间线的条目走同一个 ItemView）", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try {
      const groupItem = { kind: "assistant", id: "g-1", at, speaker: "hob", text: reply, cards: [null, null] } as unknown as Item;
      const html = renderToStaticMarkup(<ItemList items={[groupItem]} />);
      expect(order(html)).toEqual(["bubble", "card", "bubble", "card"]);
      expect(html).not.toContain("<card");
    } finally { vi.unstubAllGlobals(); }
  });

  it("流式写到一半的 <share> 不闪出标签原文", () => {
    const partial = '看下占比：\n\n<card title="成本占比">\n<share unit="元">\n<part label="原料" value="120" />\n<part label="人工" val';
    const html = render({ kind: "assistant", id: "a-share", at, text: partial, streaming: true });
    expect(html).toContain("成本占比");
    expect(html).toContain("hc-share");
    expect(html).toContain("原料");
    expect(html).not.toContain("&lt;share");
    expect(html).not.toContain("&lt;part");
  });

  it("纯展示卡里的合法链接可以点；地址无效的链接显示成不能点的文字；url 与 submit 冲突按链接渲染", () => {
    // 纯合法链接：没建记录（只读展示卡），但链接按钮不是 disabled
    const validLink = render({
      kind: "assistant",
      id: "a-link-1",
      at,
      text: '<card title="文档"><button url="https://example.org/">阅读</button></card>',
    });
    expect(validLink).toMatch(/<button[^>]*type="button"[^>]*>阅读<\/button>/);
    expect(validLink).not.toMatch(/<button[^>]*disabled=""[^>]*>阅读<\/button>/);

    // 地址缺协议：显示成不能点的文字，不渲染成 <button>
    const badLink = render({
      kind: "assistant",
      id: "a-link-2",
      at,
      text: '<card title="文档"><button url="example.org">阅读</button></card>',
    });
    expect(badLink).toContain("hc-invalid-link");
    expect(badLink).toContain("阅读");
    expect(badLink).toContain("链接无效");
    expect(badLink).not.toMatch(/<button[^>]*>阅读<\/button>/);

    // url 和 submit 同时写：按链接按钮渲染（type="button" 且可点）
    const conflictLink = render({
      kind: "assistant",
      id: "a-link-3",
      at,
      text: '<card title="文档"><button url="https://example.org/" submit>阅读</button></card>',
    });
    expect(conflictLink).toMatch(/<button[^>]*type="button"[^>]*>阅读<\/button>/);
    expect(conflictLink).not.toMatch(/<button[^>]*type="submit"[^>]*>阅读<\/button>/);
    expect(conflictLink).not.toMatch(/<button[^>]*disabled=""[^>]*>阅读<\/button>/);
  });

  it("大写 <CARD> 流式和写完都走同一入口渲染成卡片；source 对不上时只读，不凭次序猜", () => {
    const upper = '<CARD title="大标签"><button primary>选择</button></CARD>';
    const streamed = render({ kind: "assistant", id: "a-up", at, text: upper, streaming: true });
    const settled = render({ kind: "assistant", id: "a-up", at, text: upper });
    expect(streamed).toContain("大标签");
    expect(streamed).not.toContain("&lt;CARD");
    expect(settled).toContain("大标签");
    expect(settled).not.toContain("&lt;CARD");
    expect(order(settled)).toEqual(["card"]);

    // 构造带 source 的记录，验证 itemId / cardIndex / digest 全对上才可操作，任一项对不上就只读
    const parsedCard = {
      schema: "2.0" as const,
      header: { title: "大标签" },
      body: { elements: [{ tag: "button" as const, text: "选择", type: "primary_filled" as const }] },
    };
    const makeRec = (source: { itemId: string; cardIndex: number; digest: string }): CardRecord => ({
      id: "c-src",
      owner: { type: "assistant", assistantId: "hob" },
      status: "open",
      card: parsedCard,
      source,
      createdAt: at,
    });
    // itemId 对不上 -> 只读
    state.cards = { "c-src": makeRec({ itemId: "a-other", cardIndex: 0, digest: "any" }) };
    const wrongItem = render({ kind: "assistant", id: "a-up", at, text: upper, cards: ["c-src"] });
    expect(wrongItem).toContain("hc-disabled");
    expect(wrongItem).toMatch(/<button[^>]*disabled=""[^>]*>选择<\/button>/);

    // cardIndex 对不上 -> 只读
    state.cards = { "c-src": makeRec({ itemId: "a-up", cardIndex: 1, digest: "any" }) };
    const wrongIdx = render({ kind: "assistant", id: "a-up", at, text: upper, cards: ["c-src"] });
    expect(wrongIdx).toContain("hc-disabled");
    expect(wrongIdx).toMatch(/<button[^>]*disabled=""[^>]*>选择<\/button>/);

    // digest 对不上 -> 只读
    state.cards = { "c-src": makeRec({ itemId: "a-up", cardIndex: 0, digest: "wrong-digest" }) };
    const wrongDigest = render({ kind: "assistant", id: "a-up", at, text: upper, cards: ["c-src"] });
    expect(wrongDigest).toContain("hc-disabled");
    expect(wrongDigest).toMatch(/<button[^>]*disabled=""[^>]*>选择<\/button>/);

    // 三项全对上 -> 可操作
    const seg = parseReply(upper).segments[0]!;
    if (seg.type !== "card") throw new Error("expected card");
    state.cards = { "c-src": makeRec({ itemId: "a-up", cardIndex: 0, digest: seg.digest }) };
    const matched = render({ kind: "assistant", id: "a-up", at, text: upper, cards: ["c-src"] });
    expect(matched).not.toContain("hc-disabled");
    expect(matched).not.toMatch(/<button[^>]*disabled=""[^>]*>选择<\/button>/);
    state.cards = {};
  });

  it("427-5：复制助手卡片消息时按当前值或定格快照生成文字，用户消息保留原文", () => {
    const rawUserSyntax = '<card title="排班"><toggle name="shift" checked label="夜班" /></card>';
    expect(itemCopyText({ kind: "user", id: "u-1", at, text: rawUserSyntax })).toBe(rawUserSyntax);

    const cardReply = '请核对：\n\n<card title="排班" subtitle="下周" badge="待确认" tone="warning"><toggle name="shift" checked label="夜班" /><button primary submit>确认</button></card>';
    const cardDef: CardRecord["card"] = {
      schema: "2.0",
      header: { title: "排班", subtitle: "下周", badge: { text: "待确认", tone: "warning" } },
      body: {
        elements: [
          { tag: "checker", name: "shift", text: "夜班", checked: true },
          { tag: "button", text: "确认", type: "primary_filled", form_action_type: "submit" },
        ],
      },
    };

    // 活卡：复制用当前修改后的值
    state.cards = {
      "c-open": {
        id: "c-open",
        owner: { type: "assistant", assistantId: "hob" },
        card: cardDef,
        status: "open",
        values: { shift: false },
        createdAt: at,
      },
    };
    expect(itemCopyText({ kind: "assistant", id: "a-open", at, text: cardReply, cards: ["c-open"] })).toBe(
      "请核对：\n\n排班 [待确认]\n下周\n☐ 夜班",
    );

    // 已定格卡：复制用定格时的快照
    state.cards = {
      "c-done": {
        id: "c-done",
        owner: { type: "assistant", assistantId: "hob" },
        card: cardDef,
        status: "done",
        values: { shift: false },
        result: { action: { tag: "button" }, buttonText: "确认", values: { shift: true } },
        createdAt: at,
      },
    };
    expect(itemCopyText({ kind: "assistant", id: "a-done", at, text: cardReply, cards: ["c-done"] })).toBe(
      "请核对：\n\n排班 [已提交]\n下周\n☑ 夜班\n［确认］",
    );
    state.cards = {};
  });

  it("459：按卡片来源摘要对齐记录，即使卡片位置错位也能准确匹配渲染和复制文本", () => {
    const segs = parseReply(reply).segments.filter((s): s is Extract<typeof s, { type: "card" }> => s.type === "card");
    const formSeg = segs[1]!;
    state.cards = {
      "c-form": {
        id: "c-form",
        owner: { type: "assistant", assistantId: "hob" },
        status: "done",
        card: formSeg.card,
        source: { itemId: "a-digest", cardIndex: 0, digest: formSeg.digest },
        result: { action: { tag: "button" }, buttonText: "定下来", values: { vent: "明天" } },
        createdAt: at,
      },
    };
    // cards 数组把记录放在位置 0，但正文里这张卡位于索引 1：按来源摘要对齐仍然只匹配第二张卡
    const html = render({ kind: "assistant", id: "a-digest", at, text: reply, cards: ["c-form"] });
    expect(html).toContain("已提交");
    expect(html).toContain("明天");
    expect(itemCopyText({ kind: "assistant", id: "a-digest", at, text: reply, cards: ["c-form"] })).toContain("通风安排 [已提交]");
    state.cards = {};
  });

  it("459：正文里的独立 mermaid 代码块渲染为独立图示卡片，不挤占 <card> 记录序号", () => {
    const mermaidReply = [
      "审核路径如下：",
      "",
      "```mermaid",
      "flowchart TD",
      "  A[提交] --> B{通过?}",
      "  B -->|是| C[发布]",
      "  B -->|否| D[退回]",
      "```",
      "",
      FORM,
    ].join("\n");
    const seg = parseReply(mermaidReply).segments.find((s): s is Extract<typeof s, { type: "card" }> => s.type === "card")!;
    state.cards = {
      "c-after-mmd": {
        id: "c-after-mmd",
        owner: { type: "assistant", assistantId: "hob" },
        status: "done",
        card: seg.card,
        source: { itemId: "a-mmd", cardIndex: 0, digest: seg.digest },
        result: { action: { tag: "button" }, buttonText: "定下来", values: { vent: "今天" } },
        createdAt: at,
      },
    };
    const html = render({ kind: "assistant", id: "a-mmd", at, text: mermaidReply, cards: ["c-after-mmd"] });
    expect(order(html)).toEqual(["bubble", "card", "card"]);
    expect(html).toContain("siu-mmd");
    expect(html).toContain("已提交");
    expect(html).toContain("今天");
    // 复制保留 mermaid 源码和卡片定格值
    const copied = itemCopyText({ kind: "assistant", id: "a-mmd", at, text: mermaidReply, cards: ["c-after-mmd"] });
    expect(copied).toContain("```mermaid");
    expect(copied).toContain("通风安排 [已提交]");
    state.cards = {};
  });
});
