// cli-acp-turn 单测：直接喂 HobEvent 验证一轮的状态机，不起进程、不碰网络。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateElicitationResponse, SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type { AnswerApprovalBody, Approval, AssistantSummary, HobEvent, Job } from "../../shared/types.ts";
import { buildApprovalElicitation } from "../src/cli-acp-format.ts";
import { AcpTurn } from "../src/cli-acp-turn.ts";

function makeAssistant(busy: boolean, id = "hob"): AssistantSummary {
  return {
    id,
    name: "Hob",
    duty: "主助手",
    sprite: "hob",
    primary: true,
    pinned: true,
    hidden: false,
    notify: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    unread: 0,
    busy,
  };
}

function makeJob(id: string, status: Job["status"], title = "检查任务", summary?: string): Job {
  return {
    id,
    assistantId: "hob",
    title,
    instruction: "执行检查",
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
    stats: { reads: 0, commands: 0, edits: 0 },
    activity: [],
    ...(summary ? { summary } : {}),
  };
}

function makeHarness(init: {
  busy?: boolean;
  sentItemId?: string;
  supportsForm?: boolean;
  skipped?: string[];
  buffering?: boolean;
} = {}) {
  const updates: SessionUpdate[] = [];
  const submitted: Array<{ id: string; body: AnswerApprovalBody }> = [];
  const cancelledForms: number[] = [];
  const elicitations: Array<{
    id: number;
    toolCallId?: string;
    message: string;
    resolve: (res: CreateElicitationResponse) => void;
    reject: (err: Error) => void;
  }> = [];
  const jobs = new Map<string, Job>();
  const approvals = new Map<string, Approval>();
  let finishReason: StopReason | undefined;
  let formSeq = 0;

  const turn = new AcpTurn({
    id: 1,
    assistantId: "hob",
    supportsForm: init.supportsForm ?? true,
    busy: init.busy ?? false,
    buffering: init.buffering ?? false,
    sentItemId: init.sentItemId ?? "u-mine",
    skipped: init.skipped,
    callbacks: {
      sendUpdate: (u) => updates.push(u),
      sendElicitation: ({ toolCallId, message }) => {
        const id = ++formSeq;
        let resolve!: (res: CreateElicitationResponse) => void;
        let reject!: (err: Error) => void;
        const promise = new Promise<CreateElicitationResponse>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        elicitations.push({ id, toolCallId, message, resolve, reject });
        return { cancel: () => cancelledForms.push(id), promise };
      },
      submitApproval: async (id, body) => {
        submitted.push({ id, body });
      },
      onPendingTextApproval: () => {},
      onFinish: (reason) => {
        finishReason = reason;
      },
      getJob: (id) => jobs.get(id),
      getApproval: (id) => approvals.get(id),
      formatItem: () => undefined,
      conversationUrl: () => "https://hob.example.com/#/chat/hob",
    },
  });

  const feed = (event: HobEvent) => {
    if (event.type === "job") jobs.set(event.job.id, event.job);
    if (event.type === "approval") approvals.set(event.approval.id, event.approval);
    turn.handleEvent(event);
  };

  const text = () =>
    updates
      .filter((u): u is Extract<SessionUpdate, { sessionUpdate: "agent_message_chunk" }> => u.sessionUpdate === "agent_message_chunk")
      .map((u) => (u.content.type === "text" ? u.content.text : ""))
      .join("");

  return {
    turn,
    feed,
    updates,
    text,
    submitted,
    elicitations,
    cancelledForms,
    jobs,
    approvals,
    finishReason: () => finishReason,
  };
}

describe("AcpTurn 状态机", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("手机上那段正在回，编辑器发一句插进同一段：只转读到我们这条以后的条目，end_turn 正常返回", () => {
    const h = makeHarness({ busy: true, sentItemId: "u-editor" });

    // 手机那段的流式条目在 mine=false 时到达 -> 进入 skipped
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-phone", at: "", text: "", streaming: true } });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-phone", text: "给手机的回复" });

    // 助手读到编辑器插进来的消息
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-editor" });

    // 手机那段的定稿延迟一拍到达 -> 因为已在 skipped 中，绝不转发
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-phone", at: "", text: "给手机的回复" } });

    // 编辑器这条的回复
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-editor", at: "", text: "", streaming: true } });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-editor", text: "给编辑器的回复" });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });
    // 定稿紧跟在 busy: false 后面
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-editor", at: "", text: "给编辑器的回复" } });

    expect(h.finishReason()).toBeUndefined();
    vi.advanceTimersByTime(200);
    expect(h.finishReason()).toBe("end_turn");
    expect(h.text()).toBe("给编辑器的回复");
  });

  it("编辑器这段正在回，手机上插发一句：同一段照常转完并结束", () => {
    const h = makeHarness({ busy: false, sentItemId: "u-editor" });

    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-editor" });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-1", at: "", text: "", streaming: true } });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-1", text: "正在回编辑器，" });

    // 同一段正在说时，手机上插进来一条消息
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-phone" });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-2", at: "", text: "", streaming: true } });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-2", text: "顺便也答了这句。" });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    vi.advanceTimersByTime(200);
    expect(h.finishReason()).toBe("end_turn");
    expect(h.text()).toBe("正在回编辑器，顺便也答了这句。");
  });

  it("任务在跑期间手机上聊了一轮：那一轮不转，等任务汇报转完才结束", () => {
    const h = makeHarness({ busy: false, sentItemId: "u-editor" });

    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-editor" });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-1", at: "", text: "", streaming: true } });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-1", text: "已派任务去查。" });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "job", id: "j-item-1", at: "", jobId: "t-1" } });
    h.feed({ type: "job", job: makeJob("t-1", "running", "查日志") });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    // 任务还在跑，不会结束
    vi.advanceTimersByTime(30_000);
    expect(h.finishReason()).toBeUndefined();

    // 手机上聊了一整轮
    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-phone" });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-phone", at: "", text: "", streaming: true } });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-phone", text: "手机私聊，不该出现" });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-phone", at: "", text: "手机私聊，不该出现" } });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    vi.advanceTimersByTime(30_000);
    expect(h.finishReason()).toBeUndefined();
    expect(h.text()).not.toContain("手机私聊");

    // 任务完成，随后助手汇报
    h.feed({ type: "job", job: makeJob("t-1", "done", "查日志", "没有异常") });
    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", jobId: "t-1" });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "a-report", at: "", text: "", streaming: true } });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-report", text: "日志查完了，一切正常。" });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    vi.advanceTimersByTime(200);
    expect(h.finishReason()).toBe("end_turn");
    expect(h.text()).toContain("已派任务去查。");
    expect(h.text()).toContain("日志查完了，一切正常。");
    expect(h.text()).not.toContain("手机私聊");
  });

  it("任务结束但没有汇报：20 秒后自动 end_turn", () => {
    const h = makeHarness({ busy: false, sentItemId: "u-editor" });

    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-editor" });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "job", id: "j-item-1", at: "", jobId: "t-silent" } });
    h.feed({ type: "job", job: makeJob("t-silent", "running", "安静任务") });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    h.feed({ type: "job", job: makeJob("t-silent", "done", "安静任务", "完成") });

    vi.advanceTimersByTime(19_999);
    expect(h.finishReason()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(h.finishReason()).toBe("end_turn");
  });

  it("两个任务先后汇报：第一个汇报后继续等第二个，两个都报完才结束", () => {
    const h = makeHarness({ busy: false, sentItemId: "u-editor" });

    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-editor" });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "job", id: "ji-1", at: "", jobId: "t-1" } });
    h.feed({ type: "item", assistantId: "hob", item: { kind: "job", id: "ji-2", at: "", jobId: "t-2" } });
    h.feed({ type: "job", job: makeJob("t-1", "running", "任务一") });
    h.feed({ type: "job", job: makeJob("t-2", "running", "任务二") });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    // 任务一先完成并汇报，任务二仍在运行
    h.feed({ type: "job", job: makeJob("t-1", "done", "任务一", "一完了") });
    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", jobId: "t-1" });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-r1", text: "任务一已完成。" });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    vi.advanceTimersByTime(30_000);
    expect(h.finishReason()).toBeUndefined();

    // 任务二完成并汇报
    h.feed({ type: "job", job: makeJob("t-2", "done", "任务二", "二完了") });
    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", jobId: "t-2" });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-r2", text: "任务二也完成了。" });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    vi.advanceTimersByTime(200);
    expect(h.finishReason()).toBe("end_turn");
    expect(h.text()).toBe("任务一已完成。任务二也完成了。");
  });

  it("助手自己提问并用表单答了：等接着说的话转完才结束", async () => {
    const h = makeHarness({ busy: false, sentItemId: "u-editor", supportsForm: true });

    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-editor" });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-ask", text: "先确认一下。" });
    const apr: Approval = {
      id: "apr-router-1",
      assistantId: "hob",
      title: "是否发送？",
      options: [{ key: "A", label: "发送" }, { key: "B", label: "取消" }],
      recommended: "A",
      status: "pending",
      source: "router",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    h.feed({ type: "approval", approval: apr });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    // 等表单回答，不结束
    vi.advanceTimersByTime(30_000);
    expect(h.finishReason()).toBeUndefined();
    expect(h.elicitations).toHaveLength(1);

    // 用户答完表单
    h.elicitations[0]!.resolve({ action: "accept", content: { choice: "A" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.submitted).toEqual([{ id: "apr-router-1", body: { key: "A" } }]);

    // 还没收到 answer 的 turn，不会在 200ms 结束
    vi.advanceTimersByTime(500);
    expect(h.finishReason()).toBeUndefined();

    // 助手收到回答并接着说
    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", answer: true });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-follow", text: "已经发出了。" });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    vi.advanceTimersByTime(200);
    expect(h.finishReason()).toBe("end_turn");
    expect(h.text()).toBe("先确认一下。已经发出了。");
  });

  it("助手自己提问带附带内容、在 Hob 里答了：等接着说的话转完才结束", () => {
    const h = makeHarness({ busy: false, sentItemId: "u-editor", supportsForm: true });

    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-editor" });
    const apr: Approval = {
      id: "apr-router-login",
      assistantId: "hob",
      title: "登录演示网站",
      options: [{ key: "A", label: "已完成" }],
      status: "pending",
      source: "router",
      login: { site: "demo.example.com", reason: "需要登录" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    h.feed({ type: "approval", approval: apr });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    expect(h.elicitations).toHaveLength(0);
    expect(h.text()).toContain("需要在 Hob 里处理：登录演示网站");
    vi.advanceTimersByTime(30_000);
    expect(h.finishReason()).toBeUndefined();

    // 用户在 Hob 里答掉了 -> approval 变为 answered -> 设 followUp，再等 turn(answer: true)
    h.feed({ type: "approval", approval: { ...apr, status: "answered", chosen: "A" } });
    vi.advanceTimersByTime(500);
    expect(h.finishReason()).toBeUndefined();

    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", answer: true });
    h.feed({ type: "delta", assistantId: "hob", itemId: "a-after-login", text: "登录好了，继续处理。" });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });

    vi.advanceTimersByTime(200);
    expect(h.finishReason()).toBe("end_turn");
    expect(h.text()).toContain("登录好了，继续处理。");
  });

  it("回复失败（含无模型说明）：说明那句转出去并结束", () => {
    const h = makeHarness({ busy: false, sentItemId: "u-nomodel" });

    h.feed({ type: "assistant", assistant: makeAssistant(true) });
    h.feed({ type: "turn", assistantId: "hob", itemId: "u-nomodel" });
    h.feed({ type: "assistant", assistant: makeAssistant(false) });
    // 说明可能在「忙完了」之后才写进来
    h.feed({ type: "item", assistantId: "hob", item: { kind: "note", id: "n-1", at: "", icon: "info", text: "未能回复：模型服务返回 429。" } });

    vi.advanceTimersByTime(200);
    expect(h.finishReason()).toBe("end_turn");
    expect(h.text()).toBe("未能回复：模型服务返回 429。");
  });

  it("表单选择题不带 default，推荐项仍标在选项名里", () => {
    const single = buildApprovalElicitation({
      id: "apr-single",
      assistantId: "hob",
      title: "删除旧文件吗？",
      options: [{ key: "A", label: "删除" }, { key: "B", label: "保留" }],
      recommended: "A",
      status: "pending",
      source: "router",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const choiceProp = single.requestedSchema.properties.choice as Record<string, unknown>;
    expect(choiceProp).not.toHaveProperty("default");
    expect(choiceProp.oneOf).toEqual([
      { const: "A", title: "删除（推荐）" },
      { const: "B", title: "保留" },
    ]);

    const multi = buildApprovalElicitation({
      id: "apr-multi",
      assistantId: "hob",
      title: "确认发布",
      options: [],
      questions: [
        {
          title: "目标环境",
          options: [{ key: "A", label: "预发" }, { key: "B", label: "正式" }],
          recommended: "A",
        },
      ],
      status: "pending",
      source: "router",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const q1Prop = multi.requestedSchema.properties.q1 as Record<string, unknown>;
    expect(q1Prop).not.toHaveProperty("default");
    expect(q1Prop.oneOf).toEqual([
      { const: "A", title: "预发（推荐）" },
      { const: "B", title: "正式" },
    ]);
  });
});
