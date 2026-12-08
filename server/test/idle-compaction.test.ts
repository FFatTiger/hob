import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Approval, Job } from "../../shared/types.ts";
import { IDLE_COMPACTION_IDLE_MS, IDLE_COMPACTION_TOKEN_THRESHOLD, RouterManager } from "../src/router.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

const context = { tokens: IDLE_COMPACTION_TOKEN_THRESHOLD + 1, contextWindow: 1_000_000, percent: 15 };

async function openIdleConversation(hob: ReturnType<typeof makeHob>, groupId?: string) {
  hob.faux.setResponses([text("旧回复")]);
  if (groupId) {
    await hob.runtime.groups.send(groupId, { text: "旧消息" });
    await hob.runtime.router.waitIdle("hob", 15_000, { groupId });
  } else {
    await hob.runtime.router.send("hob", { text: "旧消息" });
    await hob.runtime.router.waitIdle("hob");
  }
  const state = await hob.runtime.router.ensure("hob", groupId ? { groupId } : undefined);
  vi.spyOn(state.session!, "getContextUsage").mockReturnValue(context);
  return state;
}

function activeJob(id: string, status: Job["status"], groupId?: string): Job {
  return {
    id,
    assistantId: "hob",
    title: id,
    instruction: "测试任务",
    status,
    createdAt: new Date().toISOString(),
    stats: { reads: 0, commands: 0, edits: 0 },
    activity: [],
    ...(groupId ? { groupId } : {}),
  };
}

/** 把会话文件改成 6 小时以前结束的样子：助手消息的时间和文件修改时间都往前拨；可选改写最后一次用量的 token 数。 */
function ageSession(file: string, tokens?: number) {
  const old = new Date(Date.now() - IDLE_COMPACTION_IDLE_MS - 1_000);
  const entries = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
    const entry = JSON.parse(line) as { type?: string; timestamp?: string; message?: { role?: string; usage?: Record<string, unknown> } };
    if (entry.type !== "message" || entry.message?.role !== "assistant") return line;
    const message = tokens !== undefined
      ? {
          ...entry.message,
          usage: {
            ...(entry.message.usage ?? {}),
            input: tokens,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: tokens,
          },
        }
      : entry.message;
    return JSON.stringify({ ...entry, timestamp: old.toISOString(), message });
  });
  writeFileSync(file, `${entries.join("\n")}\n`);
  utimesSync(file, old, old);
}

/** 之后打开的会话：上下文超过阈值，compact 换成假的，并记下被整理过的会话文件。 */
function mockOpenedSessions(hob: ReturnType<typeof makeHob>, compactedFiles: string[] = []) {
  const originalOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
  return vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
    const result = await originalOpen(options);
    vi.spyOn(result.session, "getContextUsage").mockReturnValue(context);
    vi.spyOn(result.session, "compact").mockImplementation(async () => {
      compactedFiles.push(options.file);
    });
    return result;
  });
}

describe("Router 闲置会话整理", () => {
  it("满 6 小时且上下文超过阈值时只整理一次，分页条目保持完整", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      const compact = vi.spyOn(state.session!, "compact").mockResolvedValue(undefined as never);
      const before = hob.runtime.router.items("hob").items;

      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);

      expect(compact).toHaveBeenCalledTimes(1);
      expect(hob.runtime.router.items("hob").items).toEqual(before);
    } finally {
      hob.close();
    }
  });

  it("不到闲置时间或上下文没有超过阈值都不整理", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      const compact = vi.spyOn(state.session!, "compact").mockResolvedValue(undefined as never);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS / 2);
      expect(compact).not.toHaveBeenCalled();

      vi.spyOn(state.session!, "getContextUsage").mockReturnValue({ ...context, tokens: IDLE_COMPACTION_TOKEN_THRESHOLD });
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });

  it.each(["running", "queued", "waiting"] as const)("有 %s 任务时不整理", async (status) => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      const compact = vi.spyOn(state.session!, "compact").mockResolvedValue(undefined as never);
      hob.runtime.store.saveJob(activeJob(`job-${status}`, status));
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });

  it("有进行中的转交或待答问题时不整理", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      const compact = vi.spyOn(state.session!, "compact").mockResolvedValue(undefined as never);
      const now = new Date().toISOString();
      hob.runtime.store.saveDelegation({ id: "dg-idle", from: "hob", to: "other", text: "交接", createdAt: now, status: "running", jobIds: [] });
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact).not.toHaveBeenCalled();

      hob.runtime.store.saveDelegation({ id: "dg-idle", from: "hob", to: "other", text: "交接", createdAt: now, status: "done", jobIds: [], endedAt: now });
      const approval: Approval = {
        id: "approval-idle",
        assistantId: "hob",
        title: "要继续吗？",
        options: [{ key: "A", label: "继续" }],
        status: "pending",
        source: "router",
        createdAt: now,
      };
      hob.runtime.store.saveApproval(approval);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });

  it("群会话只看本群的任务，不受助手单聊任务影响", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "测试群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      const single = await openIdleConversation(hob);
      const member = await openIdleConversation(hob, group.id);
      const singleCompact = vi.spyOn(single.session!, "compact").mockResolvedValue(undefined as never);
      const memberCompact = vi.spyOn(member.session!, "compact").mockResolvedValue(undefined as never);
      const future = Date.now() + IDLE_COMPACTION_IDLE_MS;

      hob.runtime.store.saveJob(activeJob("single-job", "running"));
      await hob.runtime.router.compactIdleSessions(future);
      expect(singleCompact).not.toHaveBeenCalled();
      expect(memberCompact).toHaveBeenCalledTimes(1);

      hob.runtime.store.saveJob({ ...activeJob("single-job", "done"), endedAt: new Date().toISOString() });
      hob.runtime.store.saveJob(activeJob("group-job", "running", group.id));
      await hob.runtime.router.compactIdleSessions(future);
      expect(singleCompact).toHaveBeenCalledTimes(1);
      expect(memberCompact).toHaveBeenCalledTimes(1);
    } finally {
      hob.close();
    }
  });

  it("整理进行中收到新消息时等待整理完成，消息不丢", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      let release!: () => void;
      const compact = vi.spyOn(state.session!, "compact").mockImplementation(() => new Promise((resolve) => { release = () => resolve(undefined as never); }));
      const scan = hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      await waitFor(() => compact.mock.calls.length === 1);

      hob.faux.setResponses([text("新回复")]);
      const send = hob.runtime.router.send("hob", { text: "整理期间的新消息" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(hob.faux.getPendingResponseCount()).toBe(1);
      release();
      await scan;
      await send;
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.items("hob").items).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "user", text: "整理期间的新消息" }),
        expect.objectContaining({ kind: "assistant", text: "新回复" }),
      ]));
    } finally {
      hob.close();
    }
  });

  it("重启后第一次打开闲置会话时先整理再处理消息", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await openIdleConversation(hob);
      ageSession(hob.runtime.store.routerFile("hob"));
      hob.runtime.router.disposeAll();
      const open = mockOpenedSessions(hob);
      hob.faux.setResponses([text("重启后的回复")]);
      const state = await hob.runtime.router.ensure("hob");
      expect(open).toHaveBeenCalledTimes(1);
      expect(state.session!.compact).toHaveBeenCalledTimes(1);
      await hob.runtime.router.send("hob", { text: "重启后的消息" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.items("hob").items).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "assistant", text: "重启后的回复" }),
      ]));
    } finally {
      hob.close();
    }
  });

  it("已经从内存里放掉的会话，定时检查按会话文件找到并整理；压缩后立即释放且文件没变不再打开", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "测试群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      await openIdleConversation(hob);
      await openIdleConversation(hob, group.id);
      const hobFile = hob.runtime.store.routerFile("hob");
      const groupFile = hob.runtime.store.groupMemberFile(group.id, "hob");
      ageSession(hobFile, IDLE_COMPACTION_TOKEN_THRESHOLD + 1);
      ageSession(groupFile, IDLE_COMPACTION_TOKEN_THRESHOLD + 1);
      hob.runtime.router.disposeAll();
      const compacted: string[] = [];
      const open = mockOpenedSessions(hob, compacted);

      await hob.runtime.router.compactIdleSessions();
      expect(open).toHaveBeenCalledTimes(2);
      expect(compacted).toEqual([hobFile, groupFile]);
      const routers = (hob.runtime.router as unknown as { routers: Map<string, { session?: unknown }> }).routers;
      expect(routers.size).toBe(0);

      await hob.runtime.router.compactIdleSessions();
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      hob.close();
    }
  });

  it("已关闭的话题和群不打开；未过线与刚压缩的会话重启后也不打开；过线会话压缩后不在内存里", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, topics: true });
      hob.runtime.store.saveAssistant({ ...base, id: "low", name: "低用量", primary: false });
      hob.runtime.store.saveAssistant({ ...base, id: "compacted", name: "已压缩", primary: false });

      // 1. 过线待压缩的单聊会话
      await openIdleConversation(hob);
      const hobFile = hob.runtime.store.routerFile("hob");
      ageSession(hobFile, IDLE_COMPACTION_TOKEN_THRESHOLD + 1);

      // 2. 未过线的会话
      hob.faux.setResponses([text("低用量回复")]);
      await hob.runtime.router.send("low", { text: "你好" });
      await hob.runtime.router.waitIdle("low");
      ageSession(hob.runtime.store.routerFile("low"), IDLE_COMPACTION_TOKEN_THRESHOLD);

      // 3. 已压缩过的会话
      hob.faux.setResponses([text("已压缩回复")]);
      await hob.runtime.router.send("compacted", { text: "你好" });
      await hob.runtime.router.waitIdle("compacted");
      const compactedState = await hob.runtime.router.ensure("compacted");
      const firstId = compactedState.manager!.getEntries()[0]!.id;
      compactedState.manager!.appendCompaction("摘要", firstId, 160_000);
      ageSession(hob.runtime.store.routerFile("compacted"), IDLE_COMPACTION_TOKEN_THRESHOLD + 50_000);

      // 4. 已关闭的助手话题（即使文件过线也不打开）；关闭话题会异步向主对话发说明，等空闲后再调主对话时间
      const closedTopic = (await hob.runtime.assistantTopics.create("hob", { title: "旧话题" })).topic;
      hob.faux.setResponses([text("旧话题回复")]);
      await hob.runtime.router.send("hob", { text: "话题消息" }, { topicId: closedTopic.id });
      await hob.runtime.router.waitIdle("hob", 15_000, { topicId: closedTopic.id });
      ageSession(hob.runtime.store.assistantTopicRouterFile("hob", closedTopic.id), IDLE_COMPACTION_TOKEN_THRESHOLD + 1);
      hob.faux.setResponses([text("收到关闭")]);
      hob.runtime.assistantTopics.close("hob", closedTopic.id, "关闭");
      await hob.runtime.router.waitIdle("hob");
      ageSession(hobFile, IDLE_COMPACTION_TOKEN_THRESHOLD + 1);

      // 5. 已关闭的群话题（即使文件过线也不打开）
      const group = hob.runtime.groups.create({ name: "群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      const closedGroupTopic = hob.runtime.groups.createTopic(group.id, "旧群话题", "user");
      await openIdleConversation(hob, closedGroupTopic.id);
      ageSession(hob.runtime.store.groupMemberFile(closedGroupTopic.id, "hob"), IDLE_COMPACTION_TOKEN_THRESHOLD + 1);
      hob.runtime.groups.closeByUser(closedGroupTopic.id, "关闭");

      // 重启（新建 RouterManager）后执行检查：只打开需要压缩的 hob 主对话，且压缩写入 compaction 后从内存释放
      hob.runtime.router.disposeAll();
      hob.runtime.router = new RouterManager(hob.runtime);
      const originalOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      const openSpy = vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        const result = await originalOpen(options);
        vi.spyOn(result.session, "getContextUsage").mockReturnValue(context);
        vi.spyOn(result.session, "compact").mockImplementation(async () => {
          const keepId = result.manager.getEntries()[0]!.id;
          result.manager.appendCompaction("新摘要", keepId, 160_000);
          return undefined as never;
        });
        return result;
      });

      await hob.runtime.router.compactIdleSessions();
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy.mock.calls[0]![0].file).toBe(hobFile);
      const routers = (hob.runtime.router as unknown as { routers: Map<string, { session?: unknown }> }).routers;
      expect(routers.size).toBe(0);

      // 再重启一次（新的 RouterManager 清空 idleChecked）：刚刚压缩过的文件、未过线的、已关闭的都不再打开
      openSpy.mockClear();
      hob.runtime.router.disposeAll();
      hob.runtime.router = new RouterManager(hob.runtime);
      // 保留文件 mtime 为 6 小时前以模拟重启后文件仍满足闲置时间窗口
      const old = new Date(Date.now() - IDLE_COMPACTION_IDLE_MS - 1_000);
      utimesSync(hobFile, old, old);
      await hob.runtime.router.compactIdleSessions();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });
});
