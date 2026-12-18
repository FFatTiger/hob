import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Assistant, HobEvent, TurnTranscript } from "../../shared/types.ts";
import { deriveTurnTranscript } from "../src/transcript.ts";
import { createApp } from "../src/http.ts";
import { readSessionWindowFromEntries, walkSessionEntries } from "../src/session-tail.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

function addAssistant(hob: TestHob, id: string, name: string, duty: string): Assistant {
  const base = hob.runtime.store.assistant("hob")!;
  const assistant: Assistant = { ...base, id, name, duty, primary: false, pinned: false, sprite: "page" };
  hob.runtime.store.saveAssistant(assistant);
  return assistant;
}

function msgEntry(id: string, timestamp: string, message: Record<string, unknown>): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp,
    message: { timestamp: Date.parse(timestamp), ...message },
  } as unknown as SessionEntry;
}

describe("单轮执行过程切片与接口", () => {
  it("deriveTurnTranscript 按触发边界切分多轮（用户消息与 hob.event）并复用 deriveSteps", () => {
    const entries: SessionEntry[] = [
      msgEntry("e1", "2026-05-15T10:00:00.000Z", { role: "user", content: [{ type: "text", text: "你好" }] }),
      msgEntry("e2", "2026-05-15T10:00:02.000Z", { role: "assistant", content: [{ type: "text", text: "你好，有什么可以帮你的？" }] }),
      // 第二轮：用户触发，连续调用两个工具
      msgEntry("e3", "2026-05-15T10:05:00.000Z", { role: "user", content: [{ type: "text", text: "帮我检查脚本" }] }),
      msgEntry("e4", "2026-05-15T10:05:02.000Z", {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先读脚本再跑测试" },
          { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "/work/run.py" } },
        ],
      }),
      msgEntry("e5", "2026-05-15T10:05:05.000Z", {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "read",
        content: [{ type: "text", text: "print('ok')" }],
        isError: false,
      }),
      msgEntry("e6", "2026-05-15T10:05:08.000Z", {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "python3 /work/run.py" } },
        ],
      }),
      msgEntry("e7", "2026-05-15T10:05:12.000Z", {
        role: "toolResult",
        toolCallId: "tc-2",
        toolName: "bash",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      }),
      msgEntry("e8", "2026-05-15T10:05:20.000Z", {
        role: "assistant",
        content: [{ type: "text", text: "脚本运行正常。" }],
      }),
      // 第三轮：事件触发（如定时任务/后台回流），且仍在运行中
      {
        type: "custom_message",
        id: "e9",
        parentId: null,
        timestamp: "2026-05-15T10:10:00.000Z",
        customType: "hob.event",
        content: "[hob-event] 后台任务完成",
        display: false,
      } as unknown as SessionEntry,
      msgEntry("e10", "2026-05-15T10:10:03.000Z", {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc-3", name: "bash", arguments: { command: "ls -la" } },
        ],
      }),
    ];

    // 第一轮（a-1）：纯文字，0 个工具
    const turn1 = deriveTurnTranscript(entries, { assistantId: "hob", itemId: "a-1" });
    expect(turn1).not.toBeNull();
    expect(turn1!.running).toBe(false);
    expect(turn1!.toolCount).toBe(0);
    expect(turn1!.durationMs).toBe(2000);
    expect(turn1!.steps.map((s) => s.kind)).toEqual(["text"]);

    // 第二轮（最后一条助手消息是 a-4，前面两段是 a-2 / a-3）
    const turn2 = deriveTurnTranscript(entries, { assistantId: "hob", itemId: "a-4", cwd: "/work" });
    expect(turn2).not.toBeNull();
    expect(turn2!.itemId).toBe("a-4");
    expect(turn2!.toolCount).toBe(2);
    expect(turn2!.durationMs).toBe(20_000);
    expect(turn2!.steps.map((s) => s.kind)).toEqual(["thinking", "tool", "tool", "text"]);
    expect(turn2!.steps[1]!.output).toBe("print('ok')");
    expect(turn2!.steps[1]!.running).toBeUndefined();

    // 正在跑的第三轮（current）：保留未返回结果的 running 标记
    const turn3 = deriveTurnTranscript(entries, { assistantId: "hob", itemId: "current", running: true });
    expect(turn3).not.toBeNull();
    expect(turn3!.running).toBe(true);
    expect(turn3!.toolCount).toBe(1);
    expect(turn3!.steps[0]!.running).toBe(true);
    expect(turn3!.startedAt).toBe("2026-05-15T10:10:00.000Z");

    // 查不到的 itemId 返回 null
    expect(deriveTurnTranscript(entries, { assistantId: "hob", itemId: "a-99" })).toBeNull();
  });

  it("deriveTurnTranscript 带这一轮用的模型：取最后一条助手消息记的模型，还没回出消息时用会话现在的模型", () => {
    const entries: SessionEntry[] = [
      msgEntry("m1", "2026-05-15T10:00:00.000Z", { role: "user", content: [{ type: "text", text: "查一下" }] }),
      msgEntry("m2", "2026-05-15T10:00:02.000Z", { role: "assistant", provider: "acme", model: "swift-1", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "/a.md" } }] }),
      msgEntry("m3", "2026-05-15T10:00:03.000Z", { role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: "a" }], isError: false }),
      msgEntry("m4", "2026-05-15T10:00:05.000Z", { role: "assistant", provider: "acme", model: "deep-2", content: [{ type: "text", text: "查完了" }] }),
      msgEntry("m5", "2026-05-15T10:05:00.000Z", { role: "user", content: [{ type: "text", text: "再查一个" }] }),
    ];
    // 一轮中途换了模型：写最后回话的那个
    expect(deriveTurnTranscript(entries, { assistantId: "hob", itemId: "a-2", runningModel: "acme/other" })!.model).toBe("acme/deep-2");
    // 正在跑、还没回出消息：用会话现在的模型
    expect(deriveTurnTranscript(entries, { assistantId: "hob", itemId: "current", running: true, runningModel: "acme/swift-1" })!.model).toBe("acme/swift-1");
    // 已结束又没有助手消息记的模型：不带，不猜
    expect(deriveTurnTranscript(entries.slice(0, 1).concat(msgEntry("x", "2026-05-15T10:00:01.000Z", { role: "assistant", content: [{ type: "text", text: "好" }] })), { assistantId: "hob", itemId: "a-1", runningModel: "acme/other" })!.model).toBeUndefined();
  });

  it("walkSessionEntries 只在用过工具的轮次最后一条回复上附带 turn 摘要，且与分页等价", () => {
    const entries: SessionEntry[] = [
      { type: "custom", id: "u1", parentId: null, timestamp: "2026-05-15T10:00:00.000Z", customType: "hob.user", data: { text: "纯文字问题" } } as unknown as SessionEntry,
      msgEntry("m1", "2026-05-15T10:00:00.000Z", { role: "user", content: [{ type: "text", text: "纯文字问题" }] }),
      msgEntry("m2", "2026-05-15T10:00:03.000Z", { role: "assistant", content: [{ type: "text", text: "直接回答" }] }),
      { type: "custom", id: "u2", parentId: null, timestamp: "2026-05-15T10:02:00.000Z", customType: "hob.user", data: { text: "调工具的问题" } } as unknown as SessionEntry,
      msgEntry("m3", "2026-05-15T10:02:00.000Z", { role: "user", content: [{ type: "text", text: "调工具的问题" }] }),
      msgEntry("m4", "2026-05-15T10:02:02.000Z", {
        role: "assistant",
        content: [
          { type: "text", text: "我先看一下。" },
          { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.txt" } },
          { type: "toolCall", id: "t2", name: "bash", arguments: { command: "echo hi" } },
        ],
      }),
      msgEntry("m5", "2026-05-15T10:02:15.000Z", {
        role: "assistant",
        content: [{ type: "text", text: "看完了，一切正常。" }],
      }),
    ];

    const full = walkSessionEntries(entries).items;
    const assistants = full.filter((i) => i.kind === "assistant");
    expect(assistants).toHaveLength(3);
    // 纯文字轮次没有 turn
    expect(assistants[0]!.turn).toBeUndefined();
    // 同一轮前面的过渡回复没有 turn，最后一条回复带上 2 次工具与总用时
    expect(assistants[1]!.turn).toBeUndefined();
    expect(assistants[2]!.turn).toEqual({ tools: 2, durationMs: 15_000 });

    // 分页只拿最后 2 条也能还原出同样的 turn 摘要
    const tail = readSessionWindowFromEntries(entries, { limit: 2 }).items;
    expect(tail).toEqual(full.slice(-2));
  });

  it("助手一轮里先回一段话再接着干活，状态行的开始时间不重置", async () => {
    const hob = makeHob();
    const events: HobEvent[] = [];
    hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      hob.faux.setResponses([
        fauxAssistantMessage([fauxText("先记一下。"), fauxToolCall("set_rule", { text: "开始时间测试规则" })], { stopReason: "toolUse" }),
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return fauxAssistantMessage([fauxText("再记一条。"), fauxToolCall("set_rule", { text: "开始时间测试规则二" })], { stopReason: "toolUse" });
        },
        text("都记下了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "记两条规则" });
      await hob.runtime.router.waitIdle("hob");
      const acts = events.flatMap((e) => (e.type === "router-activity" ? [e.activity] : []));
      // 第一段话出来时状态行收起（null），之后接着用工具，开始时间仍是这一轮开头那个
      const firstGap = acts.indexOf(null);
      expect(firstGap).toBeGreaterThan(0);
      const turnStart = acts[firstGap - 1]?.startedAt;
      expect(turnStart).toBeTruthy();
      const later = acts.slice(firstGap).flatMap((a) => (a ? [a.startedAt] : []));
      expect(later.length).toBeGreaterThan(0);
      expect(new Set(later)).toEqual(new Set([turnStart]));
    } finally {
      hob.close();
    }
  });

  it("模型出错自动重试仍是同一轮：状态行的开始时间不变，执行过程不清空", async () => {
    const hob = makeHob();
    const events: HobEvent[] = [];
    hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      let during: TurnTranscript | null = null;
      hob.faux.setResponses([
        fauxAssistantMessage([fauxText("先记一下。"), fauxToolCall("set_rule", { text: "重试测试规则" })], { stopReason: "toolUse" }),
        // 出错前耗了两秒多：重试开始时离最后一条记录已超过两秒
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 2100));
          return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" });
        },
        () => {
          during = hob.runtime.router.turnTranscript("hob", "current");
          return text("记好了。");
        },
      ]);
      await hob.runtime.router.send("hob", { text: "记一条规则" });
      await hob.runtime.router.waitIdle("hob");
      const starts = new Set(events.flatMap((e) => (e.type === "router-activity" && e.activity ? [e.activity.startedAt] : [])));
      expect(starts.size).toBe(1);
      expect(during!.running).toBe(true);
      expect(during!.startedAt).toBe([...starts][0]);
      expect(during!.steps.some((step) => step.kind === "tool")).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("current 带 since：停在面板正在看的那一轮，后面又开了一轮也不跟过去", () => {
    const entries: SessionEntry[] = [
      msgEntry("e1", "2026-05-15T10:00:00.000Z", { role: "user", content: [{ type: "text", text: "查一下库存" }] }),
      msgEntry("e2", "2026-05-15T10:00:05.000Z", { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "/work/stock.csv" } }] }),
      msgEntry("e3", "2026-05-15T10:00:06.000Z", { role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false }),
      msgEntry("e4", "2026-05-15T10:00:10.000Z", { role: "assistant", content: [{ type: "text", text: "查好了" }] }),
      { type: "custom_message", id: "e5", parentId: null, timestamp: "2026-05-15T10:00:11.000Z", customType: "hob.event", content: "任务结束", display: false } as unknown as SessionEntry,
    ];
    const base = { assistantId: "hob", itemId: "current", running: true, runningStartedAt: "2026-05-15T10:00:11.000Z" };
    expect(deriveTurnTranscript(entries, base)!.startedAt).toBe("2026-05-15T10:00:11.000Z");
    // 面板记的开始时间早于触发消息（收到消息后先准备了一会儿）也认得出是哪一轮
    for (const since of ["2026-05-15T10:00:00.000Z", "2026-05-15T09:59:58.500Z"]) {
      const watched = deriveTurnTranscript(entries, { ...base, since })!;
      expect(watched).toMatchObject({ running: false, startedAt: "2026-05-15T10:00:00.000Z", itemId: "a-2", toolCount: 1 });
    }
    // 正在跑的这一轮从开始准备时算起，和状态行一致
    const preparing = deriveTurnTranscript(entries.slice(0, 1), { ...base, runningStartedAt: "2026-05-15T09:59:58.500Z" })!;
    expect(preparing.startedAt).toBe("2026-05-15T09:59:58.500Z");
  });

  it("HTTP 接口可按 item id 与 current 查询单轮步骤，RouterActivity 带开始时间与步数", async () => {
    const hob = makeHob();
    const events: HobEvent[] = [];
    hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      hob.faux.setResponses([
        async () => {
          await gate;
          return call("set_rule", { text: "单轮过程测试规则" });
        },
        text("规则已记下。"),
      ]);

      await hob.runtime.router.send("hob", { text: "记下这条测试规则" });
      await waitFor(() => hob.runtime.router.bootstrap().assistants[0]!.activity?.state === "thinking");

      const currentRes = await app.request("/api/assistants/hob/turns/current", { headers: { cookie } });
      expect(currentRes.status).toBe(200);
      const currentTurn = (await currentRes.json()) as TurnTranscript;
      expect(currentTurn.running).toBe(true);
      expect(currentTurn.startedAt).toBeTruthy();

      release();
      await hob.runtime.router.waitIdle("hob");

      const actEvents = events.filter((e) => e.type === "router-activity" && e.activity);
      expect(actEvents.length).toBeGreaterThan(0);
      const toolAct = actEvents.find((e) => e.type === "router-activity" && e.activity?.state === "tool");
      expect(toolAct && toolAct.type === "router-activity" ? toolAct.activity : undefined).toMatchObject({
        state: "tool",
        label: "编辑规则",
        step: 1,
      });
      expect(toolAct && toolAct.type === "router-activity" ? toolAct.activity?.startedAt : undefined).toBeTruthy();
      expect(toolAct && toolAct.type === "router-activity" ? toolAct.activity?.lastStepAt : undefined).toBeTruthy();

      const itemsPage = hob.runtime.router.items("hob");
      const lastReply = itemsPage.items.findLast((item) => item.kind === "assistant");
      expect(lastReply?.kind).toBe("assistant");
      if (lastReply?.kind === "assistant") {
        expect(lastReply.turn?.tools).toBe(1);
        const turnRes = await app.request(`/api/assistants/hob/turns/${encodeURIComponent(lastReply.id)}`, { headers: { cookie } });
        expect(turnRes.status).toBe(200);
        const doneTurn = (await turnRes.json()) as TurnTranscript;
        expect(doneTurn.running).toBe(false);
        expect(doneTurn.itemId).toBe(lastReply.id);
        expect(doneTurn.toolCount).toBe(1);
        expect(doneTurn.steps.some((s) => s.kind === "tool" && s.name === "set_rule")).toBe(true);
        expect(doneTurn.steps.some((s) => s.kind === "text" && s.text?.includes("规则已记下"))).toBe(true);
      }

      const missingRes = await app.request("/api/assistants/hob/turns/a-999", { headers: { cookie } });
      expect(missingRes.status).toBe(404);
    } finally {
      hob.close();
    }
  });

  it("deriveTurnTranscript 支持群聊 displayItemId 与无 sessionItemId 时的正文/时间兜底匹配", () => {
    const entries: SessionEntry[] = [
      msgEntry("e1", "2026-05-15T10:00:00.000Z", { role: "user", content: [{ type: "text", text: "第一问" }] }),
      msgEntry("e2", "2026-05-15T10:00:04.000Z", { role: "assistant", content: [{ type: "text", text: "收到，已经处理。" }] }),
      msgEntry("e3", "2026-05-15T10:05:00.000Z", { role: "user", content: [{ type: "text", text: "第二问" }] }),
      msgEntry("e4", "2026-05-15T10:05:02.000Z", {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-g1", name: "bash", arguments: { command: "df -h" } }],
      }),
      msgEntry("e5", "2026-05-15T10:05:05.000Z", {
        role: "toolResult",
        toolCallId: "tc-g1",
        toolName: "bash",
        content: [{ type: "text", text: "87G free" }],
        isError: false,
      }),
      msgEntry("e6", "2026-05-15T10:05:08.000Z", { role: "assistant", content: [{ type: "text", text: "收到，已经处理。" }] }),
    ];

    const matched = deriveTurnTranscript(entries, {
      assistantId: "ops",
      groupId: "g-1",
      itemId: "g-12",
      displayItemId: "g-12",
      match: { text: "收到，已经处理。", at: "2026-05-15T10:05:09.000Z" },
    });
    expect(matched).not.toBeNull();
    expect(matched!.groupId).toBe("g-1");
    expect(matched!.itemId).toBe("g-12");
    expect(matched!.toolCount).toBe(1);
    expect(matched!.steps.map((s) => s.kind)).toEqual(["tool", "text"]);
  });

  it("群聊接口可查正在跑的成员与已完成回复的步骤，且只给用过工具的群回复附带 turn 摘要", async () => {
    const hob = makeHob({}, { memory: "off" });
    const events: HobEvent[] = [];
    hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      addAssistant(hob, "ops", "巡检员", "检查日志");
      const group = hob.runtime.groups.create({
        name: "值班群",
        purpose: "排查告警与巡检",
        ownerId: "hob",
        members: ["hob", "ops"],
      });
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      hob.faux.setResponses([
        async () => {
          await gate;
          return call("set_rule", { text: "群聊值班规则" });
        },
        text("规则已经记到我这边了。"),
      ]);

      await hob.runtime.groups.send(group.id, { text: "@巡检员 记一条值班规则" });
      await waitFor(() => hob.runtime.router.groupActivity(group.id).ops?.state === "thinking");

      // 正在跑时查 current 需要带 assistantId
      const missingAid = await app.request(`/api/groups/${group.id}/turns/current`, { headers: { cookie } });
      expect(missingAid.status).toBe(404);

      const runningRes = await app.request(`/api/groups/${group.id}/turns/current?assistantId=ops`, { headers: { cookie } });
      expect(runningRes.status).toBe(200);
      const runningTurn = (await runningRes.json()) as TurnTranscript;
      expect(runningTurn.running).toBe(true);
      expect(runningTurn.groupId).toBe(group.id);
      expect(runningTurn.assistantId).toBe("ops");
      expect(runningTurn.startedAt).toBeTruthy();

      release();
      await hob.runtime.router.waitIdle("ops", 15_000, { groupId: group.id });
      await waitFor(() => {
        const reply = hob.runtime.groups.items(group.id).items.findLast((item) => item.kind === "assistant" && item.speaker === "ops");
        return Boolean(reply && reply.kind === "assistant" && reply.turn?.tools === 1);
      });

      const groupActs = events.filter((e) => e.type === "group-activity" && e.groupId === group.id && e.speaker === "ops" && e.activity);
      expect(groupActs.length).toBeGreaterThan(0);
      const toolAct = groupActs.find((e) => e.type === "group-activity" && e.activity?.state === "tool");
      expect(toolAct && toolAct.type === "group-activity" ? toolAct.activity : undefined).toMatchObject({
        state: "tool",
        step: 1,
      });
      expect(toolAct && toolAct.type === "group-activity" ? toolAct.activity?.startedAt : undefined).toBeTruthy();

      const toolReply = hob.runtime.groups.items(group.id).items.findLast((item) => item.kind === "assistant" && item.speaker === "ops");
      expect(toolReply?.kind).toBe("assistant");
      if (toolReply?.kind === "assistant") {
        expect(toolReply.turn?.tools).toBe(1);
        expect(toolReply.turn?.sessionItemId).toMatch(/^a-\d+$/);

        const doneRes = await app.request(`/api/groups/${group.id}/turns/${encodeURIComponent(toolReply.id)}`, { headers: { cookie } });
        expect(doneRes.status).toBe(200);
        const doneTurn = (await doneRes.json()) as TurnTranscript;
        expect(doneTurn.running).toBe(false);
        expect(doneTurn.groupId).toBe(group.id);
        expect(doneTurn.assistantId).toBe("ops");
        expect(doneTurn.itemId).toBe(toolReply.id);
        expect(doneTurn.toolCount).toBe(1);
        expect(doneTurn.steps.some((s) => s.kind === "tool" && s.name === "set_rule")).toBe(true);
        expect(doneTurn.steps.some((s) => s.kind === "text" && s.text?.includes("规则已经记到我这边了"))).toBe(true);
      }

      // 纯文字回复不带 turn 摘要
      hob.faux.setResponses([text("收到，不用调工具。")]);
      await hob.runtime.groups.send(group.id, { text: "@巡检员 简单回个收到" });
      await hob.runtime.router.waitIdle("ops", 15_000, { groupId: group.id });
      await waitFor(() =>
        hob.runtime.groups.items(group.id).items.some((item) => item.kind === "assistant" && item.speaker === "ops" && item.text.includes("收到，不用调工具")),
      );
      const plainReply = hob.runtime.groups.items(group.id).items.findLast((item) => item.kind === "assistant" && item.speaker === "ops");
      expect(plainReply?.kind).toBe("assistant");
      if (plainReply?.kind === "assistant") {
        expect(plainReply.turn).toBeUndefined();
      }

      const missingGroup = await app.request("/api/groups/g-nope/turns/g-1", { headers: { cookie } });
      expect(missingGroup.status).toBe(404);
      const missingItem = await app.request(`/api/groups/${group.id}/turns/g-999`, { headers: { cookie } });
      expect(missingItem.status).toBe(404);
    } finally {
      hob.close();
    }
  });
});
