import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { answerCard } from "../src/actions.ts";
import { createRuntime } from "../src/runtime.ts";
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

  it("第 4 条：router.event() 返回 false 时客户端仍算成功，服务端自动重投并在进入会话后清掉待投递", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const reply = '<card title="投递测试"><choice name="pick" label="选一项" options="甲|乙" /></card>';
      hob.faux.setResponses([text(reply), text("收到了甲。")]);
      await hob.runtime.router.send("hob", { text: "出个选择题" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);
      const record = hob.runtime.store.cards()[0]!;
      const firstAction = record.actions![0]!;

      const realEvent = hob.runtime.router.event.bind(hob.runtime.router);
      let failOnce = true;
      const eventSpy = vi.spyOn(hob.runtime.router, "event").mockImplementation(async (...args) => {
        if (failOnce) {
          failOnce = false;
          return false;
        }
        return await realEvent(...args);
      });

      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "select_static", name: "pick", option: "甲" },
        action_id: firstAction.id,
      });
      // 答案已经存下，客户端算成功，不返回 503
      expect(res.status).toBe(200);
      expect(hob.runtime.store.card(record.id)?.status).toBe("done");
      expect(hob.runtime.store.card(record.id)?.pendingDelivery?.id).toBeTruthy();

      // 服务端自动重投，最终送进会话并清掉 pendingDelivery
      await waitFor(() => hob.faux.state.callCount >= 2, 5000);
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => !hob.runtime.store.card(record.id)?.pendingDelivery, 3000);
      expect(eventSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      hob.close();
    }
  });

  it("第 4 条：锁卡后重启由 recover 重投；已进入会话的同 id 事件去重不重复投递", async () => {
    const hob = makeHob({}, { memory: "off" });
    let restarted: ReturnType<typeof createRuntime> | undefined;
    try {
      const reply = '<card title="重启重投"><button>确认</button></card>';
      hob.faux.setResponses([text(reply)]);
      await hob.runtime.router.send("hob", { text: "发张按钮卡" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);
      const record = hob.runtime.store.cards()[0]!;

      // 模拟投递一直返回 false（尚未送达时进程重启）
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue(false);
      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "button" },
        action_id: record.actions![0]!.id,
      });
      expect(res.status).toBe(200);
      const pending = hob.runtime.store.card(record.id)?.pendingDelivery;
      expect(pending?.id).toBeTruthy();
      const callsBeforeRestart = hob.faux.state.callCount;
      // 模拟进程重启：停掉旧 router，再以同一 home 重建 runtime
      hob.runtime.router.disposeAll();

      restarted = createRuntime({ home: hob.home, config: hob.runtime.config, pi: hob.runtime.pi });
      hob.faux.setResponses([text("重启后收到确认。")]);
      await restarted.router.recover();
      await waitFor(() => hob.faux.state.callCount >= callsBeforeRestart + 1, 5000);
      await restarted.router.waitIdle("hob");
      await waitFor(() => !restarted!.store.card(record.id)?.pendingDelivery, 3000);

      // 人为放回同一个 pendingDelivery.id 再 recover，接收方按 id 去重，不再多发一次
      const locked = restarted.store.card(record.id)!;
      restarted.store.saveCard({ ...locked, pendingDelivery: pending });
      await restarted.router.recover();
      await waitFor(() => !restarted!.store.card(record.id)?.pendingDelivery, 3000);
      expect(hob.faux.state.callCount).toBe(callsBeforeRestart + 1);
      const events = readFileSync(restarted.store.routerFile("hob"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; customType?: string; details?: { deliveryId?: string } })
        .filter((entry) => entry.type === "custom_message" && entry.customType === "hob.event" && entry.details?.deliveryId === pending!.id);
      expect(events).toHaveLength(1);
    } finally {
      restarted?.jobs.disposeAll();
      restarted?.router.disposeAll();
      restarted?.cleanup.stop();
      restarted?.desktopControl.dispose();
      restarted?.desktopEvents.stop();
      hob.close();
    }
  });

  it("第 4 条：群投递失败后自动重投并去重；助手被删时记日志并清理待投递", async () => {
    const hob = makeHob({}, { memory: "off" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const grp = hob.runtime.groups.create({ name: "重投群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      const reply = '<card title="群里确认"><button>同意</button></card>';
      hob.faux.setResponses([text(reply), text("群里已收到同意。")]);
      await hob.runtime.groups.send(grp.id, { text: "发一张确认卡" });
      await waitFor(() => hob.runtime.store.cards().length === 1);
      await waitFor(() => hob.runtime.groups.summary(grp.id).busy.length === 0);
      const record = hob.runtime.store.cards()[0]!;

      const realDeliver = hob.runtime.groups.deliverEvent.bind(hob.runtime.groups);
      let failOnce = true;
      vi.spyOn(hob.runtime.groups, "deliverEvent").mockImplementation(async (...args) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("模拟群投递瞬时失败");
        }
        return await realDeliver(...args);
      });

      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "button" },
        action_id: record.actions![0]!.id,
      });
      expect(res.status).toBe(200);
      await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && item.text.includes("群里已收到同意")), 5000);
      await waitFor(() => !hob.runtime.store.card(record.id)?.pendingDelivery, 3000);

      // 永久投递不了（目标助手已不存在）：记日志并清掉 pendingDelivery
      const orphanId = "c-orphan-delivery";
      hob.runtime.store.saveCard({
        id: orphanId,
        owner: { type: "assistant", assistantId: "ghost-assistant" },
        card: { schema: "2.0", header: { title: "孤儿卡" }, body: { elements: [{ tag: "button", text: "确认", action_id: "act-1" }] } },
        status: "done",
        createdAt: new Date().toISOString(),
        pendingDelivery: { id: "cev-orphan", text: "用户在卡片「孤儿卡」上点了「确认」。", createdAt: new Date().toISOString() },
      });
      await hob.runtime.router.recover();
      await waitFor(() => !hob.runtime.store.card(orphanId)?.pendingDelivery, 3000);
      expect(errSpy.mock.calls.flat().map(String).join("\n")).toContain("ghost-assistant");
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });
});
