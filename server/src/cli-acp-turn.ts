// hob acp 的单轮状态机（不碰网络）：根据 Hob 发出的 turn 等事件决定转发什么、何时结束。
import type { CreateElicitationResponse, ElicitationSchema, SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type { AnswerApprovalBody, Approval, HobEvent, Item, Job, JobStep } from "../../shared/types.ts";
import { createReplyStreamTracker } from "./cli-ask.ts";
import {
  buildApprovalElicitation, buildJobStepContent, formatApprovalAsText,
  hasSpecialApprovalAttachment, mapToolKind, parseApprovalElicitationContent,
} from "./cli-acp-format.ts";

export const TERMINAL_JOB_STATUSES = new Set(["done", "stuck", "failed", "stopped"]);
export const DEFAULT_SETTLE_DELAY_MS = 200;
export const DEFAULT_WAIT_TIMEOUT_MS = 20_000;

export type JobTurnState = "running" | "finished" | "reported";

export interface AcpTurnCallbacks {
  sendUpdate: (update: SessionUpdate) => void;
  sendElicitation: (params: { toolCallId?: string; message: string; requestedSchema: ElicitationSchema }) => {
    cancel: () => void;
    promise: Promise<CreateElicitationResponse>;
  };
  submitApproval: (approvalId: string, body: AnswerApprovalBody) => Promise<void>;
  onPendingTextApproval: (approval: Approval, trackedJobs: Set<string>) => void;
  onFinish: (stopReason: StopReason) => void;
  getJob: (jobId: string) => Job | undefined;
  getApproval: (approvalId: string) => Approval | undefined;
  fetchApproval?: (approvalId: string) => Promise<Approval | undefined>;
  formatItem: (item: Item) => string | undefined;
  conversationUrl: () => string;
  logError?: (msg: string) => void;
}

export interface AcpTurnOptions {
  id: number;
  assistantId: string;
  topicId?: string;
  supportsForm: boolean;
  busy: boolean;
  buffering?: boolean;
  sentItemId?: string;
  read?: boolean;
  skipped?: Iterable<string>;
  jobs?: Iterable<[string, JobTurnState]>;
  emittedJobs?: Iterable<string>;
  settleDelayMs?: number;
  waitTimeoutMs?: number;
  callbacks: AcpTurnCallbacks;
}

export interface CatchUpData {
  busy: boolean;
  items: readonly Item[];
  jobs?: ReadonlyMap<string, Job>;
  jobSteps?: ReadonlyMap<string, readonly JobStep[]>;
  approvals?: readonly Approval[];
}

interface QuestionEntry {
  source: Approval["source"];
  jobId?: string;
  superseded: boolean;
  cancel?: () => void;
}

function jobResultSummary(job: Job): string {
  if (job.status === "done") return job.summary?.trim() || "任务已完成";
  if (job.status === "stopped") return job.statusReason?.trim() || "任务已停止";
  return job.statusReason?.trim() || job.summary?.trim() || `任务结束（${job.status}）`;
}

export class AcpTurn {
  readonly id: number;
  readonly assistantId: string;
  topicId?: string;

  sentItemId: string;
  read: boolean;
  mine = false;
  busy: boolean;
  readonly jobs: Map<string, JobTurnState>;
  private readonly questions = new Map<string, QuestionEntry>();
  followUp = false;
  private readonly skipped: Set<string>;
  private readonly openCalls: Set<string>;

  private readonly supportsForm: boolean;
  private readonly settleDelayMs: number;
  private readonly waitTimeoutMs: number;
  private readonly cb: AcpTurnCallbacks;

  private readonly seen = new Set<string>();
  private readonly emittedItems = new Set<string>();
  private readonly jobTitles = new Map<string, string>();
  private readonly emittedSteps = new Set<string>();
  private readonly handledApprovals = new Set<string>();
  private readonly myApprovals = new Set<string>();
  private readonly replyTracker = createReplyStreamTracker();
  private hasOutput = false;
  private activeRouterToolId: string | null = null;
  private activeRouterToolKey = "";
  private routerToolSeq = 0;

  private buffering: boolean;
  private buffer: HobEvent[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private cancelled = false;
  settled = false;

  constructor(options: AcpTurnOptions) {
    this.id = options.id;
    this.assistantId = options.assistantId;
    this.topicId = options.topicId;
    this.supportsForm = options.supportsForm;
    this.busy = options.busy;
    this.buffering = Boolean(options.buffering);
    this.sentItemId = options.sentItemId ?? "";
    this.read = Boolean(options.read);
    this.skipped = new Set(options.skipped ?? []);
    this.jobs = new Map(options.jobs ?? []);
    for (const id of options.emittedJobs ?? []) this.jobTitles.set(id, options.callbacks.getJob(id)?.title ?? id);
    this.openCalls = new Set([...this.jobs.entries()].filter(([, s]) => s === "running").map(([id]) => id));
    this.settleDelayMs = options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
    this.waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.cb = options.callbacks;
    if (!this.buffering) this.check();
  }

  get isBuffering(): boolean { return this.buffering; }
  trackedJobIds(): string[] { return [...this.jobs.keys()]; }
  runningJobIds(): string[] { return [...this.jobs.entries()].filter(([, s]) => s === "running").map(([id]) => id); }

  start(sentItemId: string, topicId?: string): void {
    if (this.settled || this.cancelled) return;
    this.sentItemId = sentItemId;
    if (topicId) this.topicId = topicId;
    this.buffering = false;
    const queued = this.buffer;
    this.buffer = [];
    for (const event of queued) {
      if (this.settled || this.cancelled) break;
      this.handleEvent(event);
    }
    this.check();
  }

  handleEvent(event: HobEvent): void {
    if (this.settled || this.cancelled) return;
    if (this.buffering) { this.buffer.push(event); return; }

    switch (event.type) {
      case "job": this.onJob(event.job); return;
      case "job_step": this.onJobStep(event.jobId, event.step); return;
      case "approval": this.onApproval(event.approval); return;
      case "turn": {
        if (!this.matches(event.assistantId, event.topicId)) return;
        const hitSent = Boolean(this.sentItemId) && event.itemId === this.sentItemId;
        const hitJob = Boolean(event.jobId) && this.jobs.has(event.jobId!);
        const hitAnswer = Boolean(event.answer && this.followUp);
        const relevant = hitSent || hitJob || hitAnswer;
        this.mine = event.itemId ? (this.busy && this.mine) || relevant : relevant;
        if (hitSent) this.read = true;
        if (hitJob && this.jobs.get(event.jobId!) === "finished") this.jobs.set(event.jobId!, "reported");
        if (hitAnswer) this.followUp = false;
        this.check();
        return;
      }
      case "item":
        if (!this.matches(event.assistantId, event.topicId) || event.item.kind === "user") return;
        if (this.acceptItem(event.item.id)) this.emitItem(event.item);
        return;
      case "delta": {
        if (!this.matches(event.assistantId, event.topicId) || !this.acceptItem(event.itemId)) return;
        const chunk = this.replyTracker.onDelta(event.itemId, event.text);
        if (chunk) this.sendText(chunk, event.itemId);
        return;
      }
      case "router-activity": {
        if (!this.matches(event.assistantId, event.topicId)) return;
        if (!event.activity) { this.closeRouterTool("completed"); return; }
        if (!this.mine) return;
        if (event.activity.state !== "tool") { this.closeRouterTool("completed"); return; }
        const key = `${event.activity.step ?? ""}:${event.activity.label}`;
        if (this.activeRouterToolId && this.activeRouterToolKey === key) return;
        this.closeRouterTool("completed");
        const id = `act_${this.id}_${++this.routerToolSeq}`;
        this.activeRouterToolId = id;
        this.activeRouterToolKey = key;
        this.openCalls.add(id);
        this.cb.sendUpdate({ sessionUpdate: "tool_call", toolCallId: id, title: event.activity.label || "执行中", kind: "other", status: "in_progress" });
        return;
      }
      case "assistant":
        if (!this.topicId && event.assistant.id === this.assistantId) this.onBusy(Boolean(event.assistant.busy));
        return;
      case "assistant_topic":
        if (this.topicId && event.topic.assistantId === this.assistantId && event.topic.id === this.topicId) this.onBusy(Boolean(event.topic.busy));
        return;
    }
  }

  catchUp(data: CatchUpData): void {
    if (this.settled || this.cancelled || this.buffering) return;
    this.busy = data.busy;
    if (!this.busy) { this.mine = false; this.closeRouterTool("completed"); }
    this.read = true;

    if (this.sentItemId) {
      let afterSent = false;
      for (const item of data.items) {
        if (item.id === this.sentItemId) { afterSent = true; continue; }
        if (!afterSent) continue;
        if (item.kind === "user") break;
        if (this.skipped.has(item.id)) continue;
        this.seen.add(item.id);
        this.emitItem(item);
      }
    }

    for (const jobId of [...this.jobs.keys()]) {
      for (const step of data.jobSteps?.get(jobId) ?? []) this.onJobStep(jobId, step);
      const job = data.jobs?.get(jobId) ?? this.cb.getJob(jobId);
      if (job) this.onJob(job);
    }

    for (const approval of data.approvals ?? []) {
      if (approval.status === "pending") {
        if ((approval.jobId && this.jobs.has(approval.jobId)) || this.myApprovals.has(approval.id)) this.askApproval(approval);
      } else {
        this.onApproval(approval);
      }
    }
    for (const approvalId of [...this.questions.keys()]) {
      const latest = this.cb.getApproval(approvalId);
      if (latest && latest.status !== "pending") this.onApproval(latest);
    }
    this.check();
  }

  cancel(): void {
    if (this.settled) return;
    this.cancelled = true;
    this.clearTimer();
    this.clearQuestions(true);
  }

  finish(stopReason: StopReason): void {
    if (this.settled) return;
    this.settled = true;
    this.clearTimer();
    this.clearQuestions(stopReason === "cancelled");
    if (stopReason === "cancelled") {
      this.closeRouterTool("failed");
      for (const toolCallId of [...this.openCalls]) {
        this.openCalls.delete(toolCallId);
        this.cb.sendUpdate({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      }
    } else {
      this.closeRouterTool("completed");
    }
    this.cb.onFinish(stopReason);
  }

  dispose(): void {
    if (this.settled) return;
    this.settled = true;
    this.clearTimer();
    this.clearQuestions(false);
  }

  private matches(assistantId: string, topicId?: string): boolean {
    return assistantId === this.assistantId && (topicId || undefined) === (this.topicId || undefined);
  }

  private acceptItem(id: string): boolean {
    if (this.skipped.has(id)) return false;
    if (this.seen.has(id)) return true;
    if (!this.mine) { this.skipped.add(id); return false; }
    this.seen.add(id);
    return true;
  }

  private sendText(text: string, messageId?: string): void {
    if (!text) return;
    this.hasOutput = true;
    this.cb.sendUpdate({ sessionUpdate: "agent_message_chunk", ...(messageId ? { messageId } : {}), content: { type: "text", text } });
  }

  private onBusy(busy: boolean): void {
    // 新的一段从忙起来算起，归谁等 turn 说；忙完以后紧跟着的条目（比如失败说明）还是这一段的
    if (busy && !this.busy) this.mine = false;
    this.busy = busy;
    if (!busy) this.closeRouterTool("completed");
    this.check();
  }

  private emitItem(item: Item): void {
    if (item.kind === "assistant") {
      if (item.streaming) { this.replyTracker.onStreaming(item.id); return; }
      if (this.emittedItems.has(item.id)) return;
      this.emittedItems.add(item.id);
      const chunk = this.replyTracker.onFinal(item.id, item.text);
      if (chunk) this.sendText(chunk, item.id);
      return;
    }
    if (item.kind === "job") {
      if (this.jobs.has(item.jobId)) return;
      const cached = this.cb.getJob(item.jobId);
      const terminal = Boolean(cached && TERMINAL_JOB_STATUSES.has(cached.status));
      this.jobs.set(item.jobId, terminal ? "finished" : "running");
      if (cached) this.ensureJobCall(cached);
      this.check();
      return;
    }
    if (item.kind === "question") {
      this.myApprovals.add(item.approvalId);
      const cached = this.cb.getApproval(item.approvalId);
      if (cached) this.askApproval(cached);
      else if (this.cb.fetchApproval) void this.cb.fetchApproval(item.approvalId).then((a) => { if (a) this.askApproval(a); });
      return;
    }
    if (item.kind === "note") {
      if (item.icon === "info" && item.text && !this.emittedItems.has(item.id)) {
        this.emittedItems.add(item.id);
        this.sendText(`${this.hasOutput ? "\n\n" : ""}${item.text}`, item.id);
      }
      return;
    }
    if (item.kind === "file" || item.kind === "image" || item.kind === "app" || item.kind === "card" || item.kind === "topic") {
      if ((item.kind === "image" && item.status === "pending") || this.emittedItems.has(item.id)) return;
      const line = this.cb.formatItem(item);
      if (line) {
        this.emittedItems.add(item.id);
        this.sendText(`${this.hasOutput ? "\n\n" : ""}${line}\n`, item.id);
      }
    }
  }

  private ensureJobCall(job: Job): void {
    if (this.jobTitles.has(job.id)) return;
    const title = job.title || job.id;
    this.jobTitles.set(job.id, title);
    const terminal = TERMINAL_JOB_STATUSES.has(job.status);
    this.cb.sendUpdate({
      sessionUpdate: "tool_call",
      toolCallId: job.id,
      title,
      kind: "other",
      status: terminal ? (job.status === "done" ? "completed" : "failed") : "in_progress",
      ...(terminal ? { content: [{ type: "content", content: { type: "text", text: jobResultSummary(job) } }] } : {}),
    });
    if (!terminal) this.openCalls.add(job.id);
  }

  private onJob(job: Job): void {
    const state = this.jobs.get(job.id);
    if (!state) return;
    const existed = this.jobTitles.has(job.id);
    this.ensureJobCall(job);
    if (!TERMINAL_JOB_STATUSES.has(job.status)) {
      if (existed && job.title && this.jobTitles.get(job.id) !== job.title) {
        this.jobTitles.set(job.id, job.title);
        this.cb.sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: job.id, title: job.title });
      }
      return;
    }
    if (state !== "running") return;

    this.jobs.set(job.id, "finished");
    this.openCalls.delete(job.id);
    const finalStatus = job.status === "done" ? "completed" : "failed";
    for (const openId of [...this.openCalls]) {
      if (openId.startsWith(`${job.id}:`)) {
        this.openCalls.delete(openId);
        this.cb.sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: openId, status: finalStatus });
      }
    }
    for (const [approvalId, q] of [...this.questions.entries()]) {
      if (q.jobId === job.id) { this.questions.delete(approvalId); q.superseded = true; q.cancel?.(); }
    }
    this.cb.sendUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: job.id,
      title: job.title,
      status: finalStatus,
      content: [{ type: "content", content: { type: "text", text: jobResultSummary(job) } }],
    });
    this.check();
  }

  private onJobStep(jobId: string, step: JobStep): void {
    if (step.kind !== "tool" || !this.jobs.has(jobId)) return;
    if (!this.jobTitles.has(jobId)) {
      const cached = this.cb.getJob(jobId);
      if (cached) this.ensureJobCall(cached);
    }
    const toolCallId = `${jobId}:${step.id}`;
    const status = step.running ? "in_progress" : step.isError ? "failed" : "completed";
    const content = buildJobStepContent(step);
    const title = step.title || step.name || "工具调用";
    if (!this.emittedSteps.has(toolCallId)) {
      this.emittedSteps.add(toolCallId);
      this.cb.sendUpdate({
        sessionUpdate: "tool_call", toolCallId, title, ...(step.name ? { name: step.name } : {}),
        kind: mapToolKind(step.name), status, ...(content.length ? { content } : {}),
      });
    } else {
      this.cb.sendUpdate({ sessionUpdate: "tool_call_update", toolCallId, title, status, ...(content.length ? { content } : {}) });
    }
    if (step.running) this.openCalls.add(toolCallId);
    else this.openCalls.delete(toolCallId);
  }

  private onApproval(approval: Approval): void {
    if (approval.status !== "pending") {
      const q = this.questions.get(approval.id);
      if (!q) return;
      this.questions.delete(approval.id);
      q.superseded = true;
      q.cancel?.();
      if (approval.status === "answered" && q.source === "router") this.followUp = true;
      this.check();
      return;
    }
    const belongs =
      (Boolean(approval.jobId) && this.jobs.has(approval.jobId!)) ||
      (!approval.groupId && approval.source === "router" && this.matches(approval.assistantId, approval.topicId) && (this.mine || this.myApprovals.has(approval.id)));
    if (belongs) this.askApproval(approval);
  }

  private askApproval(approval: Approval): void {
    if (this.settled || this.cancelled || approval.status !== "pending" || this.handledApprovals.has(approval.id)) return;
    this.handledApprovals.add(approval.id);

    if (hasSpecialApprovalAttachment(approval)) {
      this.sendText(`${this.hasOutput ? "\n\n" : ""}需要在 Hob 里处理：${approval.title}（[在 Hob 中打开](${this.cb.conversationUrl()})）\n`);
      this.questions.set(approval.id, { source: approval.source, jobId: approval.jobId, superseded: false });
      this.check();
      return;
    }
    if (!this.supportsForm) {
      this.sendText(`${this.hasOutput ? "\n\n" : ""}${formatApprovalAsText(approval)}\n`);
      if (approval.source === "job") this.cb.onPendingTextApproval(approval, new Set(this.jobs.keys()));
      this.finish("end_turn");
      return;
    }

    const { message, requestedSchema } = buildApprovalElicitation(approval);
    const handle = this.cb.sendElicitation({ ...(approval.jobId ? { toolCallId: approval.jobId } : {}), message, requestedSchema });
    const entry: QuestionEntry = { source: approval.source, jobId: approval.jobId, superseded: false, cancel: handle.cancel };
    this.questions.set(approval.id, entry);
    this.check();

    void handle.promise.then(
      async (response) => {
        if (entry.superseded || this.settled || this.cancelled) return;
        this.questions.delete(approval.id);
        const body = response?.action === "accept"
          ? parseApprovalElicitationContent(approval, (response.content ?? undefined) as Record<string, unknown> | undefined)
          : undefined;
        if (!body) { this.fallbackAfterDeclinedForm(approval); return; }
        if (approval.source === "router") this.followUp = true;
        try {
          await this.cb.submitApproval(approval.id, body);
        } catch (error) {
          if ((error as { status?: number })?.status !== 409) {
            if (approval.source === "router") this.followUp = false;
            this.sendText(`\n提交回答失败：${error instanceof Error ? error.message : String(error)}\n`);
          }
        }
        this.check();
      },
      (error) => {
        if (entry.superseded || this.settled || this.cancelled) return;
        this.questions.delete(approval.id);
        this.cb.logError?.(`elicitation/create failed: ${error instanceof Error ? error.message : String(error)}`);
        this.fallbackAfterDeclinedForm(approval);
      },
    );
  }

  private fallbackAfterDeclinedForm(approval: Approval): void {
    this.sendText(`${this.hasOutput ? "\n\n" : ""}可以直接回复，或在 Hob 里回答。\n`);
    if (approval.source === "job") {
      this.cb.onPendingTextApproval(approval, new Set(this.jobs.keys()));
      this.finish("end_turn");
      return;
    }
    this.check();
  }

  private closeRouterTool(status: "completed" | "failed"): void {
    if (!this.activeRouterToolId) return;
    const toolCallId = this.activeRouterToolId;
    this.activeRouterToolId = null;
    this.activeRouterToolKey = "";
    this.openCalls.delete(toolCallId);
    this.cb.sendUpdate({ sessionUpdate: "tool_call_update", toolCallId, status });
  }

  private clearQuestions(sendCancel: boolean): void {
    for (const q of this.questions.values()) { q.superseded = true; if (sendCancel) q.cancel?.(); }
    this.questions.clear();
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }

  private check(): void {
    if (this.settled || this.cancelled || this.buffering) return;
    this.clearTimer();
    const hasRunningJob = [...this.jobs.values()].some((s) => s === "running");
    if (this.busy || this.questions.size > 0 || hasRunningJob) return;
    const allReported = [...this.jobs.values()].every((s) => s === "reported");
    const delay = this.read && !this.followUp && allReported ? this.settleDelayMs : this.waitTimeoutMs;
    this.timer = setTimeout(() => { this.timer = undefined; this.finish("end_turn"); }, delay);
    this.timer.unref?.();
  }
}
