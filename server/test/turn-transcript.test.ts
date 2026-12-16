import { describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { HobEvent, TurnTranscript } from "../../shared/types.ts";
import { deriveTurnTranscript } from "../src/transcript.ts";
import { createApp } from "../src/http.ts";
import { readSessionWindowFromEntries, walkSessionEntries } from "../src/session-tail.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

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
});
