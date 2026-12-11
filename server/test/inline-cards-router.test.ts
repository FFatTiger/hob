import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { HobEvent } from "../../shared/types.ts";
import { parseReply } from "../../shared/inline-cards.ts";
import { deriveItems } from "../src/router.ts";
import { Store } from "../src/store.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

const INLINE_FORM = [
  "三家场地都回来了，周六下午都有空档。",
  "",
  '<card title="三个候选场地" subtitle="12 月 19 日周六 14:00–17:30" badge="待你定" tone="warning">',
  '<item icon="star" title="天文馆阶梯厅" sub="4K 投影 + 专业音响" value="800 元" />',
  '<item icon="book" title="巷尾书店二楼" sub="含 25 杯饮品，无独立音响" value="450 元" />',
  '<choice name="venue" label="定哪一家" options="天文馆阶梯厅（800 元）|巷尾书店二楼（450 元）" allow-custom required />',
  "<button primary submit>锁定这家</button>",
  "<button>都不是，再找</button>",
  "</card>",
  "",
  "你选好之后我会去跟场地确认并锁定档期。",
].join("\n");

const DISPLAY_THEN_FORM = [
  "四棚这周整体正常。",
  "",
  '<card title="本周四棚汇总" badge="需关注" tone="warning">',
  '<stat label="平均棚温" value="24.6°C" note="达标" tone="good" />',
  '<stat label="平均湿度" value="78%" note="偏高" tone="bad" />',
  '<callout tone="warning" title="湿度偏高">连续几天就容易起灰霉。</callout>',
  "</card>",
  "",
  "要不要我这两天盯着通风？",
  "",
  '<card title="通风安排">',
  '<choice name="vent" label="什么时候放风" options="今天|明天|先不用" required />',
  "<button primary submit>定下来</button>",
  "</card>",
];

const wrappedReply = (body: string[]) => ["```xml", ...body, "```"].join("\n");

describe("回复正文里的卡片：服务端", () => {
  it("交互卡片在回复写完时建记录，条目按顺序记下第几张是哪条记录；刷新后还在", async () => {
    const hob = makeHob({}, { memory: "off" });
    const events: HobEvent[] = [];
    const stop = hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      hob.faux.setResponses([text(DISPLAY_THEN_FORM.join("\n"))]);
      await hob.runtime.router.send("hob", { text: "看一下这周的情况" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming && item.text));

      const page = hob.runtime.router.items("hob");
      const reply = page.items.find((item) => item.kind === "assistant" && item.text.includes("四棚这周"));
      if (!reply || reply.kind !== "assistant") throw new Error("没找到回复");
      // 两张卡：第一张只展示（null），第二张要用户选（记录 id）
      expect(reply.cards).toHaveLength(2);
      expect(reply.cards[0]).toBeNull();
      expect(reply.cards[1]).toMatch(/^c-/);
      expect(reply.streaming).toBeFalsy();
      // 卡片记录随页面一起给，刷新后还是它
      expect(page.cards?.map((card) => card.id)).toEqual([reply.cards[1]]);
      const record = hob.runtime.store.card(reply.cards[1]!)!;
      expect(record).toMatchObject({ owner: { type: "assistant", assistantId: "hob" }, status: "open" });
      expect(record.card.header?.title).toBe("通风安排");
      // 交互卡片自己推「等待你的操作」，这一轮收尾不再推「做完了」
      expect(push).toHaveBeenCalledTimes(1);
      expect(push.mock.calls[0]?.[0]).toMatchObject({ title: "通风安排", body: "Hob · 等待你的操作" });
      // 实时：先是流式条目，最后按条目发带 cards 的最终版；卡片事件也发了
      const finalItems = events.filter((event) => event.type === "item" && event.item.kind === "assistant" && !event.item.streaming);
      expect(finalItems.at(-1)).toMatchObject({ item: { kind: "assistant", cards: [null, reply.cards[1]] } });
      expect(events.some((event) => event.type === "card" && event.card.id === reply.cards[1])).toBe(true);
      // 时间线里没有多出 kind:"card" 的条目：卡片就在这条回复里
      expect(page.items.some((item) => item.kind === "card")).toBe(false);

      // 提交以后结果回到对话；卡片锁成 done；换设备打开（重新读）还是已提交
      const { answerCard } = await import("../src/actions.ts");
      const answered = await answerCard(hob.runtime, record.id, { action: { tag: "button" }, button_text: "定下来", form_value: { vent: "明天" } });
      expect(answered.status).toBe(200);
      expect(hob.runtime.store.card(record.id)).toMatchObject({ status: "done", result: { buttonText: "定下来", fields: { vent: "明天" } } });
      // 结果作为 [hob-event] 送回助手：模型接着跑第二轮
      await waitFor(() => hob.faux.state.callCount >= 2);
      await hob.runtime.router.waitIdle("hob");
      // 重启后（直接从会话文件重新推导，和刷新页面走的是同一条路）：条目和记录都对得上，卡片仍是已提交
      const file = hob.runtime.store.routerFile("hob");
      const reloaded = deriveItems(readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
      const reply2 = reloaded.find((item) => item.kind === "assistant" && item.text.includes("四棚这周"));
      expect(reply2?.kind === "assistant" ? reply2.cards : undefined).toEqual([null, record.id]);
      expect(new Store(hob.home).card(record.id)).toMatchObject({ id: record.id, status: "done" });
    } finally {
      stop();
      hob.close();
    }
  });

  it("包在代码块里的卡片也认；写法问题记进会话给模型下一轮看，不开一轮、不报错", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const body = [
        '<card title="巡检摘要" theme="dark">',
        '<stat label="在线率" value="99.8%" tone="ok" />',
        '<item icon="siren" title="华东节点" badge="在线" value="18ms" />',
        '<choice name="plan" label="下一步" options="扩容|观察" required />',
        "<button primary submit>确定</button>",
      ];
      hob.faux.setResponses([text(wrappedReply(body))]);
      await hob.runtime.router.send("hob", { text: "巡检结果呢" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.cards?.length));
      const reply = hob.runtime.router.items("hob").items.find((item) => item.kind === "assistant" && item.text.includes("巡检摘要"));
      if (!reply || reply.kind !== "assistant") throw new Error("没找到回复");
      expect(reply.cards).toHaveLength(1);
      const record = hob.runtime.store.card(reply.cards[0]!)!;
      expect(record.card.header?.title).toBe("巡检摘要");
      // 宽松规则生效：不认识的属性忽略、生造图标忽略、右侧两样只留一样、语气归一
      expect(record.card.body.elements[0]).toMatchObject({ tag: "stat", tone: "good" });
      expect(record.card.body.elements[1]).toMatchObject({ tag: "item", badge: { text: "在线" } });
      expect((record.card.body.elements[1] as { icon?: string; value?: string }).icon).toBeUndefined();
      // 问题记进会话：只有一次模型调用（没有另开一轮），会话里有一条 hob.context 说明
      expect(hob.faux.state.callCount).toBe(1);
      const context = (await import("node:fs")).readFileSync(hob.runtime.store.routerFile("hob"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
        .filter((entry) => entry.type === "custom_message" && entry.customType === "hob.context");
      expect(context).toHaveLength(1);
      expect(context[0].content).toContain("有几处写法可以改对");
      expect(context[0].content).toContain("theme");
      expect(context[0].content).toContain("siren");
      expect(context[0].content).toContain("三选一");
    } finally {
      hob.close();
    }
  });

  it("群里成员回复里的交互卡片记下群 id，操作回到这个群；别的时间线条目照旧", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const grp = hob.runtime.groups.create({ name: "场地群", purpose: "订场地", ownerId: "hob", members: ["hob"] });
      const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      hob.faux.setResponses([text(INLINE_FORM)]);
      await hob.runtime.groups.send(grp.id, { text: "场地帮我定一下" });
      await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && !item.streaming));
      await waitFor(() => hob.runtime.groups.summary(grp.id).busy.length === 0);
      const items = hob.runtime.groups.items(grp.id).items;
      const reply = items.find((item) => item.kind === "assistant" && item.text.includes("三家场地"));
      if (!reply || reply.kind !== "assistant") throw new Error("没找到回复");
      expect(reply.cards).toEqual([expect.stringMatching(/^c-/)]);
      const record = hob.runtime.store.card(reply.cards[0]!)!;
      expect(record).toMatchObject({ groupId: grp.id, status: "open" });
      expect(push.mock.calls.some((call) => (call[0] as { title?: string }).title === "三个候选场地" && call[1] === `group:${grp.id}`)).toBe(true);
      // 左栏预览不含标签
      expect(hob.runtime.store.groupState(grp.id).head?.last?.text).not.toContain("<card");
      expect(hob.runtime.store.groupState(grp.id).head?.last?.text).toContain("三个候选场地");
      const { answerCard } = await import("../src/actions.ts");
      hob.faux.setResponses([text("好，我再找几家。")]);
      const answered = await answerCard(hob.runtime, record.id, { action: { tag: "button" }, button_text: "都不是，再找", form_value: {} });
      expect(answered.status).toBe(200);
      expect(hob.runtime.store.card(record.id)?.status).toBe("done");
      // 结果作为事件送回这个群里的成员：模型接着跑第二轮
      await waitFor(() => hob.faux.state.callCount >= 2);
      await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && item.text.includes("我再找几家")));
    } finally {
      hob.close();
    }
  });

  it("只放展示内容的卡片不建记录、不写对应关系；回复和普通文字一样", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([text(DISPLAY_THEN_FORM.slice(0, 7).join("\n"))]);
      await hob.runtime.router.send("hob", { text: "看一下这周的情况" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming && item.text.includes("四棚这周")));
      const page = hob.runtime.router.items("hob");
      const reply = page.items.find((item) => item.kind === "assistant" && item.text.includes("四棚这周"));
      if (!reply || reply.kind !== "assistant") throw new Error("没找到回复");
      expect(reply.cards).toBeUndefined();
      expect(page.cards ?? []).toEqual([]);
      expect(hob.runtime.store.cards()).toEqual([]);
      expect(parseReply(reply.text).issues).toEqual([]);
    } finally {
      hob.close();
    }
  });
});
