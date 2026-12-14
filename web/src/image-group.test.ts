import { expect, it } from "vitest";
import type { CardRecord, Item } from "../../shared/types.ts";
import { conversationImages, fileImage } from "./image-group.ts";

const at = "2026-05-01T00:00:00Z";
const url = "https://example.org/sky";
const card: CardRecord = {
  id: "field", owner: { type: "assistant", assistantId: "guide" }, status: "open", createdAt: at,
  card: { schema: "2.0", header: { title: "观测笔记", subtitle: "![月相](https://example.org/moon)" }, body: { elements: [
    { tag: "img", src: url, alt: "星图" },
    { tag: "markdown", content: "![海岸](https://example.org/coast.jpg)" },
  ] } },
};

it("拼贴和轮播封面按对话顺序翻看，包括同一链接的不同位置", () => {
  const items: Item[] = [
    { kind: "file", id: "f", at, path: "start.jpg", name: "起点" },
    { kind: "assistant", id: "a", at, text: `<card>
<collage>
![近景](${url})
![远景](https://example.org/far.jpg)
</collage>
<carousel>
<slide title="甲" cover="${url}" alt="全景"/>
<slide title="乙" cover="https://example.org/end.jpg"/>
</carousel>
</card>` },
  ];
  const group = conversationImages(items, {}, "a", { path: url, name: "全景", external: true }, 1);
  expect(group.images.map(i => i.name)).toEqual(["起点", "近景", "远景", "全景", "乙"]);
  expect(group.index).toBe(3);
});

it("按消息顺序包含整摞附件、正文、卡片和生成结果，排除非图片和未完成的图", () => {
  const items: Item[] = [
    { kind: "user", id: "u", at, text: "", files: ["a.png", "b.jpg", "notes.md", "c.png", "d.gif", "pending/e.png"] },
    { kind: "assistant", id: "a", at, text: `\`![示例](${url})\` ![天空](${url}) ![夜空](${url}) ![坏链接](javascript:bad)` },
    { kind: "card", id: "c", at, cardId: card.id },
    { kind: "file", id: "f", at, path: "plan.svg", name: "方案" },
    { kind: "image", id: "g", at, prompt: "", startedAt: at, path: "art.webp", status: "done" },
    { kind: "image", id: "x", at, prompt: "", startedAt: at, status: "failed" },
  ];
  const group = conversationImages(items, { field: card }, "a", { path: url, name: "夜空", external: true }, 1);
  expect(group.images.map(i => i.name)).toEqual(["a.png", "b.jpg", "c.png", "d.gif", "天空", "夜空", "月相", "星图", "海岸", "方案", "art.webp"]);
  expect(group.index).toBe(5);
  expect(conversationImages(items, { field: card }, "c", group.images[7]!).index).toBe(7);
  expect(conversationImages(items, {}, "u", fileImage("d.gif")).index).toBe(3);
});
