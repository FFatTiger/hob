// 票 489：执行过程的上下文进度条和「正在压缩」提示的服务端行为。
// 活动状态带压缩态、压缩开始 / 结束切换；turnTranscript 和任务 transcript 带上下文比例，拿不到时不带。
import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { HobEvent, RouterActivity } from "../../shared/types.ts";
import { RouterManager } from "../src/router.ts";
import { makeHob, call, text, waitFor } from "./helpers.ts";

describe("执行过程的上下文进度条与压缩态（489）", () => {
  it("turnTranscript 带这段会话的上下文比例（单聊、群成员一样）；拿不到用量时不带", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([text("好的，我看一下。")]);
      await hob.runtime.router.send("hob", { text: "看看现在的状态" });
      await hob.runtime.router.waitIdle("hob");

      const turn = hob.runtime.router.turnTranscript("hob", "current");
      expect(turn).not.toBeNull();
      expect(typeof turn!.contextPercent).toBe("number");
      expect(turn!.contextPercent!).toBeGreaterThanOrEqual(0);
      expect(turn!.contextPercent!).toBeLessThanOrEqual(100);

      // 群成员会话走同一条路
      const group = hob.runtime.groups.create({ name: "测试群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      hob.faux.setResponses([text("群里收到。")]);
      await hob.runtime.groups.send(group.id, { text: "群里的活分一下" });
      await hob.runtime.router.waitIdle("hob", 15_000, { groupId: group.id });
      const groupTurn = hob.runtime.router.turnTranscript("hob", "current", { groupId: group.id });
      expect(typeof groupTurn!.contextPercent).toBe("number");

      // 拿不到用量（会话没报窗口、刚压缩完用量未知）时不带，不显示假数字
      const state = await hob.runtime.router.ensure("hob");
      const usage = vi.spyOn(state.session!, "getContextUsage");
      usage.mockReturnValue(undefined);
      expect(hob.runtime.router.turnTranscript("hob", "current")!.contextPercent).toBeUndefined();
      usage.mockReturnValue({ tokens: null, contextWindow: 200_000, percent: null });
      expect(hob.runtime.router.turnTranscript("hob", "current")!.contextPercent).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("任务结束时把最后的上下文比例记在任务上，续做时跟着那一轮走", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([call("report", { outcome: "done", result: "核对完了" }), text("完成")]);
      const job = await hob.runtime.jobs.start("hob", { title: "核对清单", instruction: "核对两份清单" });
      await waitFor(() => hob.runtime.store.job(job.id)?.status === "done", 15_000);
      const done = hob.runtime.store.job(job.id)!;
      expect(typeof done.contextPercent).toBe("number");
      expect(done.contextPercent!).toBeGreaterThanOrEqual(0);
      expect(done.contextPercent!).toBeLessThanOrEqual(100);
    } finally {
      hob.close();
    }
  });

  it("压缩开始 / 结束时活动状态切到压缩态再切回，标签照实写", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      // 搬几轮长对话，压缩才有东西可整理
      for (let i = 0; i < 3; i++) {
        hob.faux.setResponses([text(`答复 ${i}：` + "答".repeat(24_000))]);
        await hob.runtime.router.send("hob", { text: `问题 ${i}：` + "问".repeat(2_000) });
        await hob.runtime.router.waitIdle("hob");
      }

      const activities: Array<RouterActivity | null> = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.type === "router-activity" && event.assistantId === "hob") activities.push(event.activity);
      });

      // 真压缩（pi-ai 假模型出摘要）：事件从会话订阅里来，Router 切活动状态
      hob.faux.setResponses([() => fauxAssistantMessage("## 摘要\n之前让 Hob 整理对话。")]);
      const state = await hob.runtime.router.ensure("hob");
      await state.session!.compact();

      const compacting = activities.find((activity) => activity?.state === "compacting");
      expect(compacting?.label).toBe("正在压缩上下文…");
      // 空闲会话压缩结束：状态行收起
      expect(activities.at(-1)).toBeNull();
      // 压缩后比例刷新（拿得到就带）
      const turn = hob.runtime.router.turnTranscript("hob", "current");
      expect(turn!.contextPercent === undefined || typeof turn!.contextPercent === "number").toBe(true);
    } finally {
      hob.close();
    }
  });

  it("任务压缩时活动流写明、推压缩态和比例，结束后切回", async () => {
    // 小窗口模型：任务里写两个大文件把上下文探过窗口，引擎在重试前真压缩（pi-ai 假模型）
    const hob = makeHob({}, { memory: "off", models: [{ id: "m-16k", contextWindow: 16_000, maxTokens: 4_000 }] });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const events: HobEvent[] = [];
      hob.runtime.bus.subscribe((event) => {
        if ((event.type === "job-context" || event.type === "activity") && event.jobId) events.push(event);
      });
      hob.faux.setResponses([
        call("write", { path: "notes-a.md", content: "甲".repeat(12_000) }),
        call("write", { path: "notes-b.md", content: "乙".repeat(12_000) }),
        () => fauxAssistantMessage("## 摘要\n任务在做数据核对。"),
        text("写完了。"),
      ]);
      const job = await hob.runtime.jobs.start("hob", { title: "核对数据", instruction: "核对两份数据的差异" });
      await waitFor(() => {
        const status = hob.runtime.store.job(job.id)?.status;
        return status === "waiting" || status === "stuck" || status === "failed" || status === "done";
      }, 30_000);

      // 活动流里有一行「正在压缩上下文…」（进行中状态行 / 正在做显示它）；连着重试不重复刷
      const lines = hob.runtime.store.job(job.id)!.activity.filter((line) => line.text === "正在压缩上下文…");
      expect(lines.length).toBeGreaterThanOrEqual(1);
      expect(lines.at(-1)?.verb).toBe("说");
      // 压缩态先 true 后收起；比例拿得到就是 0–100 的数字
      const contexts = events.filter((event): event is Extract<HobEvent, { type: "job-context" }> => event.type === "job-context");
      expect(contexts.some((event) => event.compacting === true)).toBe(true);
      expect(contexts.at(-1)?.compacting).toBeFalsy();
      expect(contexts.every((event) => event.contextPercent === undefined || (event.contextPercent >= 0 && event.contextPercent <= 100))).toBe(true);
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });
});
