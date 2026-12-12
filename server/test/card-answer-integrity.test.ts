import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { answerCard } from "../src/actions.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

describe("425 卡片作答完整性 · 服务端", () => {
  it("第 3 条：两个同名 item 按钮各带稳定标识，点击第二个时回执写清卡片标题、条目标题、按钮文字和动作名", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const reply = [
        '<card title="候选站点">',
        '<item title="北站广场" sub="近地铁口"><button action="north">选择</button></item>',
        '<item title="南站东门" sub="有停车场"><button action="south">选择</button></item>',
        "</card>",
      ].join("\n");
      hob.faux.setResponses([text(reply), text("好的，已选定南站东门。")]);
      await hob.runtime.router.send("hob", { text: "帮我列两个站点" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);

      const record = hob.runtime.store.cards()[0]!;
      expect(record.actions).toHaveLength(2);
      const [first, second] = record.actions!;
      expect(first).toMatchObject({ kind: "button", label: "选择", itemTitle: "北站广场", actionName: "north" });
      expect(second).toMatchObject({ kind: "button", label: "选择", itemTitle: "南站东门", actionName: "south" });
      expect(first!.id).not.toBe(second!.id);

      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "button", action: "south" },
        action_id: second!.id,
        button_text: "选择",
      });
      expect(res.status).toBe(200);
      const locked = hob.runtime.store.card(record.id)!;
      expect(locked.result).toMatchObject({
        actionId: second!.id,
        buttonText: "选择",
        itemTitle: "南站东门",
        actionName: "south",
      });

      await waitFor(() => hob.faux.state.callCount >= 2);
      await hob.runtime.router.waitIdle("hob");
      const events = readFileSync(hob.runtime.store.routerFile("hob"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; customType?: string; content?: string })
        .filter((entry) => entry.type === "custom_message" && entry.customType === "hob.event");
      expect(events).toHaveLength(1);
      const receipt = events[0]!.content ?? "";
      expect(receipt).toContain("候选站点");
      expect(receipt).toContain("南站东门");
      expect(receipt).toContain("选择");
      expect(receipt).toContain("south");
      expect(receipt).not.toContain("北站广场");
    } finally {
      hob.close();
    }
  });

  it("第 3 条：快捷提问的每个选项和自定义项也分配稳定标识", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const reply = '<card title="会议时段"><choice name="slot" label="挑个时间" options="周三上午|周四下午" allow-custom /></card>';
      hob.faux.setResponses([text(reply), text("定在周四下午。")]);
      await hob.runtime.router.send("hob", { text: "约个时间" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);

      const record = hob.runtime.store.cards()[0]!;
      expect(record.actions).toHaveLength(3);
      const second = record.actions![1]!;
      expect(second).toMatchObject({ kind: "choice", fieldName: "slot", optionValue: "周四下午", label: "周四下午" });

      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "select_static", name: "slot", option: "周四下午" },
        action_id: second.id,
      });
      expect(res.status).toBe(200);
      expect(hob.runtime.store.card(record.id)?.result?.actionId).toBe(second.id);
    } finally {
      hob.close();
    }
  });
});
