// hob acp：通过 Agent Client Protocol（stdio JSON-RPC 2.0）把 Hob 接入编辑器与外部客户端。
import type { Readable } from "node:stream";
import type {
  AuthMethod,
  ClientCapabilities,
  CreateElicitationResponse,
  InitializeRequest,
  InitializeResponse,
  LoadSessionRequest,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  SessionConfigOption,
  SessionUpdate,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  StopReason,
} from "@agentclientprotocol/sdk";
import type {
  AppSummary,
  Approval,
  AssistantSummary,
  AssistantTopicSummary,
  Bootstrap,
  CardRecord,
  ClientContext,
  HobEvent,
  Item,
  ItemsPage,
  Job,
  JobStep,
  JobTranscript,
} from "../../shared/types.ts";
import { createReplyStreamTracker, resolveAssistant, type ReplyStreamTracker } from "./cli-ask.ts";
import {
  formatAuthRequired,
  isAuthError,
  readLocalConfigSnapshot,
  readSavedLogin,
  resolveCliConnection,
  type CliClient,
  type CliClientOptions,
  type ResolvedCliConnection,
} from "./cli-client.ts";
import {
  buildApprovalElicitation,
  buildJobStepContent,
  formatApprovalAsText,
  formatNonTextItemMarkdown,
  hasSpecialApprovalAttachment,
  hobConversationUrl,
  isValidAcpSessionId,
  lookupConnectedComputerId,
  mapToolKind,
  matchTextReplyToApproval,
  newAcpSessionId,
  parseApprovalElicitationContent,
  parsePromptBlocks,
  readAcpSession,
  writeAcpSession,
} from "./cli-acp-format.ts";
import {
  RPC_AUTH_REQUIRED,
  RPC_INTERNAL_ERROR,
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  RPC_RESOURCE_NOT_FOUND,
  RpcError,
  startRpcTransport,
  type RpcTransport,
} from "./cli-acp-rpc.ts";

const TERMINAL_JOB_STATUSES = new Set(["done", "stuck", "failed", "stopped"]);
const DEFAULT_REPORT_WAIT_MS = 20_000;
const DEFAULT_DISCONNECT_TIMEOUT_MS = 120_000;
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 5_000;

export interface RunAcpOptions {
  home: string;
  homeExplicit?: boolean;
  url?: string;
  assistant?: string;
  version: string;
  env?: NodeJS.ProcessEnv;
  stdin?: Readable;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  fetchImpl?: typeof fetch;
  clientFactory?: (opts: CliClientOptions) => CliClient;
  /** 测试可调短的超时（毫秒）。 */
  reportWaitMs?: number;
  disconnectTimeoutMs?: number;
  wsConnectTimeoutMs?: number;
}

interface PendingElicitation {
  approvalId: string;
  requestId: number;
  superseded: boolean;
}

interface ActiveTurn {
  id: number;
  sentItemId: string;
  sentItemAt: string;
  existingItemIds: Set<string>;
  processedItemIds: Set<string>;
  suppressedItemIds: Set<string>;
  replyTracker: ReplyStreamTracker;
  initialTurnDone: boolean;
  sawTurnActivity: boolean;
  activeStreamingItemId: string | null;
  suppressForeignTurn: boolean;
  sawForeignActivity: boolean;
  foreignTurnsQueued: number;
  awaitingApprovalFollowUp: boolean;
  approvalFollowUpStarted: boolean;
  trackedJobs: Set<string>;
  finishedJobs: Set<string>;
  emittedJobCalls: Set<string>;
  emittedJobTitles: Map<string, string>;
  emittedStepCalls: Set<string>;
  openToolCalls: Set<string>;
  activeRouterToolId: string | null;
  activeRouterToolKey: string;
  routerToolSeq: number;
  handledApprovals: Set<string>;
  pendingElicitations: Map<string, PendingElicitation>;
  needsJobReport: boolean;
  reportTurnStarted: boolean;
  reportWaitTimer?: ReturnType<typeof setTimeout>;
  buffering: boolean;
  buffer: HobEvent[];
  cancelled: boolean;
  settled: boolean;
  resolve: (result: PromptResponse) => void;
  reject: (error: Error) => void;
}

interface AcpSession {
  id: string;
  cwd: string;
  assistantId: string;
  assistant: AssistantSummary;
  topicId?: string;
  topicName?: string;
  locked: boolean;
  persisted: boolean;
  activeTurn?: ActiveTurn;
  pendingTextApproval?: {
    approval: Approval;
    trackedJobs: Set<string>;
  };
}

function cleanClientName(info: unknown): string {
  if (!info || typeof info !== "object") return "编辑器";
  const obj = info as { title?: unknown; name?: unknown };
  const raw = typeof obj.title === "string" && obj.title.trim()
    ? obj.title
    : typeof obj.name === "string" && obj.name.trim()
      ? obj.name
      : "";
  const cleaned = raw.replace(/[\p{C}]/gu, "").trim();
  return cleaned ? Array.from(cleaned).slice(0, 40).join("") : "编辑器";
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function jobResultSummary(job: Job): string {
  if (job.status === "done") return job.summary?.trim() || "任务已完成";
  if (job.status === "stopped") return job.statusReason?.trim() || "任务已停止";
  return job.statusReason?.trim() || job.summary?.trim() || `任务结束（${job.status}）`;
}

export async function runAcp(options: RunAcpOptions): Promise<number> {
  const env = options.env ?? process.env;
  const input = options.stdin ?? process.stdin;
  const writeStdout = options.stdout ?? ((text: string) => { process.stdout.write(text); });
  const writeStderr = options.stderr ?? ((text: string) => { process.stderr.write(text); });
  const reportWaitMs = options.reportWaitMs ?? DEFAULT_REPORT_WAIT_MS;
  const disconnectTimeoutMs = options.disconnectTimeoutMs ?? DEFAULT_DISCONNECT_TIMEOUT_MS;
  const wsConnectTimeoutMs = options.wsConnectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS;

  // 保护 stdout：ACP 模式下所有 console 输出改走 stderr，stdout 只输出一行一条的 JSON-RPC。
  const origConsole = {
    log: console.log,
    info: console.info,
    debug: console.debug,
    warn: console.warn,
  };
  const logToStderr = (...args: unknown[]) => {
    const line = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
    writeStderr(`${redact(line)}\n`);
  };
  console.log = logToStderr;
  console.info = logToStderr;
  console.debug = logToStderr;
  console.warn = logToStderr;

  const secretValues = new Set<string>();
  const recordSecrets = () => {
    const saved = readSavedLogin(env);
    if (saved?.token) secretValues.add(saved.token);
    const local = readLocalConfigSnapshot(options.home, env);
    if (local.cookieSecret) secretValues.add(local.cookieSecret);
  };
  recordSecrets();

  const redact = (text: string): string => {
    let out = text;
    for (const secret of secretValues) {
      if (secret && secret.length >= 6 && out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
    return out;
  };

  let clientName = "编辑器";
  let supportsElicitationForm = false;
  let supportsTerminalAuth = false;
  let turnSeq = 0;

  // Hob 连接与实时事件状态
  let conn: ResolvedCliConnection | undefined;
  let wsUnsubscribe: (() => void) | undefined;
  let wsConnected = false;
  let wsEverOpened = false;
  let wsOpenWaiters: Array<() => void> = [];
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;

  // 缓存
  let cachedAssistants: AssistantSummary[] = [];
  const jobsCache = new Map<string, Job>();
  const recentJobSteps = new Map<string, JobStep[]>();
  const approvalsCache = new Map<string, Approval>();
  const cardsCache = new Map<string, CardRecord>();
  const appsCache = new Map<string, AppSummary>();
  const topicNamesCache = new Map<string, string>();
  const busyByKey = new Map<string, boolean>();
  const sessions = new Map<string, AcpSession>();

  const convKey = (assistantId: string, topicId?: string) => (topicId ? `${assistantId}@${topicId}` : assistantId);

  const resolveConn = (refresh = false): ResolvedCliConnection => {
    if (!conn || refresh) {
      recordSecrets();
      conn = resolveCliConnection({
        home: options.home,
        homeExplicit: options.homeExplicit,
        url: options.url,
        env,
        fetchImpl: options.fetchImpl,
        clientFactory: options.clientFactory,
      });
    }
    return conn;
  };

  const throwIfAuthError = (error: unknown, activeConn: ResolvedCliConnection): never => {
    if (isAuthError(error)) {
      throw new RpcError(RPC_AUTH_REQUIRED, formatAuthRequired(activeConn.url, activeConn.usedSavedToken));
    }
    throw error;
  };

  const fetchBootstrap = async (): Promise<{ conn: ResolvedCliConnection; bootstrap: Bootstrap }> => {
    const activeConn = resolveConn(true);
    try {
      const bootstrap = await activeConn.client.getJson<Bootstrap>("/api/bootstrap");
      ingestBootstrap(bootstrap);
      return { conn: activeConn, bootstrap };
    } catch (error) {
      return throwIfAuthError(error, activeConn);
    }
  };

  const ingestBootstrap = (bootstrap: Bootstrap) => {
    cachedAssistants = bootstrap.assistants;
    for (const a of bootstrap.assistants) {
      busyByKey.set(convKey(a.id), Boolean(a.busy));
    }
    for (const topic of bootstrap.assistantTopics ?? []) {
      topicNamesCache.set(topic.id, topic.name);
      busyByKey.set(convKey(topic.assistantId, topic.id), Boolean(topic.busy));
    }
    for (const job of bootstrap.jobs ?? []) {
      jobsCache.set(job.id, job);
    }
    for (const approval of bootstrap.approvals ?? []) {
      approvalsCache.set(approval.id, approval);
    }
  };

  let transport!: RpcTransport;

  const sendUpdate = (sessionId: string, update: SessionUpdate) => {
    transport.sendNotification("session/update", { sessionId, update });
  };

  const sendAgentChunk = (sessionId: string, text: string, messageId?: string) => {
    if (!text) return;
    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      ...(messageId ? { messageId } : {}),
      content: { type: "text", text },
    });
  };

  const buildConfigOptions = (session: AcpSession): SessionConfigOption[] => {
    const list = session.locked
      ? [session.assistant]
      : (cachedAssistants.length ? cachedAssistants : [session.assistant]);
    return [
      {
        id: "assistant",
        name: "助手",
        category: "model",
        type: "select",
        currentValue: session.assistantId,
        options: list.map((a) => ({
          value: a.id,
          name: a.name,
          ...(a.duty ? { description: a.duty } : {}),
        })),
      },
    ];
  };

  const persistSession = (session: AcpSession, targetUrl: string) => {
    writeAcpSession(
      session.id,
      {
        url: targetUrl,
        assistantId: session.assistantId,
        ...(session.topicId ? { topicId: session.topicId } : {}),
        cwd: session.cwd,
      },
      env,
    );
    session.persisted = true;
  };

  // ---------- WS 订阅与重连补拉 ----------

  const ensureWsSubscribed = async (activeConn: ResolvedCliConnection): Promise<void> => {
    if (!wsUnsubscribe) {
      wsUnsubscribe = activeConn.client.subscribeEvents({
        onOpen: () => {
          const wasReconnect = wsEverOpened && !wsConnected;
          wsConnected = true;
          wsEverOpened = true;
          if (disconnectTimer) {
            clearTimeout(disconnectTimer);
            disconnectTimer = undefined;
          }
          const waiters = wsOpenWaiters;
          wsOpenWaiters = [];
          for (const done of waiters) done();
          if (wasReconnect) {
            void catchUpAllActiveTurns(activeConn);
          }
        },
        onClose: () => {
          wsConnected = false;
          if (!disconnectTimer) {
            disconnectTimer = setTimeout(() => {
              disconnectTimer = undefined;
              failAllTurnsOnDisconnect();
            }, disconnectTimeoutMs);
            disconnectTimer.unref?.();
          }
        },
        onEvent: (event) => {
          handleHobEvent(event);
        },
      });
    }
    if (wsConnected) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, wsConnectTimeoutMs);
      timer.unref?.();
      wsOpenWaiters.push(finish);
    });
  };

  const failAllTurnsOnDisconnect = () => {
    const msg = "与 Hob 服务的连接已断开超过 2 分钟，请检查网络或服务状态后重试。";
    for (const session of sessions.values()) {
      const turn = session.activeTurn;
      if (!turn || turn.settled) continue;
      cleanupTurn(session, turn);
      turn.settled = true;
      turn.reject(new RpcError(RPC_INTERNAL_ERROR, msg));
    }
  };

  const catchUpAllActiveTurns = async (activeConn: ResolvedCliConnection) => {
    let bootstrap: Bootstrap | undefined;
    try {
      bootstrap = await activeConn.client.getJson<Bootstrap>("/api/bootstrap");
      ingestBootstrap(bootstrap);
    } catch {
      return;
    }
    for (const session of sessions.values()) {
      const turn = session.activeTurn;
      if (!turn || turn.settled || turn.buffering) continue;
      try {
        const itemsPath = session.topicId
          ? `/api/assistants/${encodeURIComponent(session.assistantId)}/topics/${encodeURIComponent(session.topicId)}/items?limit=50`
          : `/api/assistants/${encodeURIComponent(session.assistantId)}/items?limit=50`;
        const page = await activeConn.client.getJson<ItemsPage>(itemsPath);
        for (const approval of page.approvals ?? []) approvalsCache.set(approval.id, approval);
        for (const job of page.jobs ?? []) jobsCache.set(job.id, job);
        for (const card of page.cards ?? []) cardsCache.set(card.id, card);

        // 只补拉本轮发送之后的条目
        let afterSent = !turn.sentItemId;
        for (const item of page.items ?? []) {
          if (item.id === turn.sentItemId) {
            afterSent = true;
            continue;
          }
          if (!afterSent || turn.existingItemIds.has(item.id)) continue;
          if (item.kind === "user" && !session.topicId && item.id !== turn.sentItemId) {
            // 断线期间别处又发了消息：跳过之后不属于本轮的条目
            break;
          }
          processTurnItem(session, turn, item);
        }

        // 补拉跟踪中任务的最新步骤与终态
        for (const jobId of [...turn.trackedJobs]) {
          const transcript = await activeConn.client
            .getJson<JobTranscript>(`/api/jobs/${encodeURIComponent(jobId)}/transcript`)
            .catch(() => undefined);
          if (!transcript) continue;
          jobsCache.set(jobId, transcript.job);
          for (const step of transcript.steps ?? []) {
            if (step.kind === "tool") handleJobStep(session, turn, jobId, step);
          }
          handleJobUpdate(session, turn, transcript.job);
        }

        // 检查待回答审批
        for (const approval of bootstrap.approvals ?? []) {
          if (approval.status === "pending" && approvalBelongsToTurn(session, turn, approval)) {
            void handlePendingApproval(session, turn, approval);
          }
        }

        // 检查当前忙闲，决定是否已收尾
        const busy = busyByKey.get(convKey(session.assistantId, session.topicId)) ?? false;
        if (!busy && !turn.suppressForeignTurn) {
          closeActiveRouterTool(session, turn);
          if (!turn.initialTurnDone && turn.sawTurnActivity) turn.initialTurnDone = true;
          if (turn.approvalFollowUpStarted) {
            turn.awaitingApprovalFollowUp = false;
            turn.approvalFollowUpStarted = false;
          }
          if (turn.reportTurnStarted && allJobsFinished(turn)) {
            turn.reportTurnStarted = false;
            turn.needsJobReport = false;
          }
          maybeFinishTurn(session, turn);
        }
      } catch (error) {
        writeStderr(`[hob acp] catch-up error: ${redact(error instanceof Error ? error.message : String(error))}\n`);
      }
    }
  };

  // ---------- 回合与事件翻译 ----------

  const allJobsFinished = (turn: ActiveTurn): boolean => turn.finishedJobs.size >= turn.trackedJobs.size;

  const closeActiveRouterTool = (session: AcpSession, turn: ActiveTurn, status: "completed" | "failed" = "completed") => {
    if (!turn.activeRouterToolId) return;
    const id = turn.activeRouterToolId;
    turn.activeRouterToolId = null;
    turn.activeRouterToolKey = "";
    turn.openToolCalls.delete(id);
    sendUpdate(session.id, {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status,
    });
  };

  const cleanupTurn = (session: AcpSession, turn: ActiveTurn) => {
    if (turn.reportWaitTimer) {
      clearTimeout(turn.reportWaitTimer);
      turn.reportWaitTimer = undefined;
    }
    for (const pending of turn.pendingElicitations.values()) {
      pending.superseded = true;
    }
    turn.pendingElicitations.clear();
    if (session.activeTurn === turn) {
      session.activeTurn = undefined;
    }
  };

  const finishTurn = (session: AcpSession, turn: ActiveTurn, stopReason: StopReason) => {
    if (turn.settled) return;
    turn.settled = true;
    if (stopReason === "cancelled") {
      closeActiveRouterTool(session, turn, "failed");
      for (const toolCallId of [...turn.openToolCalls]) {
        turn.openToolCalls.delete(toolCallId);
        sendUpdate(session.id, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "failed",
        });
      }
    } else {
      closeActiveRouterTool(session, turn, "completed");
    }
    cleanupTurn(session, turn);
    turn.resolve({ stopReason });
  };

  const maybeArmReportTimer = (session: AcpSession, turn: ActiveTurn) => {
    if (turn.settled || turn.cancelled) return;
    if (!turn.initialTurnDone || !turn.needsJobReport || !allJobsFinished(turn)) return;
    if (turn.reportTurnStarted || turn.reportWaitTimer || turn.pendingElicitations.size > 0) return;
    turn.reportWaitTimer = setTimeout(() => {
      turn.reportWaitTimer = undefined;
      if (turn.settled || turn.cancelled) return;
      if (!turn.reportTurnStarted && allJobsFinished(turn) && turn.pendingElicitations.size === 0) {
        turn.needsJobReport = false;
        finishTurn(session, turn, "end_turn");
      }
    }, reportWaitMs);
    turn.reportWaitTimer.unref?.();
  };

  const maybeFinishTurn = (session: AcpSession, turn: ActiveTurn) => {
    if (turn.settled || turn.cancelled) return;
    if (!turn.initialTurnDone) return;
    if (turn.pendingElicitations.size > 0) return;
    if (turn.awaitingApprovalFollowUp) return;
    if (!allJobsFinished(turn)) return;
    if (turn.needsJobReport) {
      maybeArmReportTimer(session, turn);
      return;
    }
    finishTurn(session, turn, "end_turn");
  };

  const ensureJobToolCall = (session: AcpSession, turn: ActiveTurn, jobId: string) => {
    if (turn.emittedJobCalls.has(jobId)) return;
    turn.emittedJobCalls.add(jobId);
    const job = jobsCache.get(jobId);
    const title = job?.title || jobId;
    turn.emittedJobTitles.set(jobId, title);
    const isTerminal = Boolean(job && TERMINAL_JOB_STATUSES.has(job.status));
    sendUpdate(session.id, {
      sessionUpdate: "tool_call",
      toolCallId: jobId,
      title,
      kind: "other",
      status: isTerminal ? (job!.status === "done" ? "completed" : "failed") : "in_progress",
      ...(isTerminal ? { content: [{ type: "content", content: { type: "text", text: jobResultSummary(job!) } }] } : {}),
    });
    if (!isTerminal) {
      turn.openToolCalls.add(jobId);
    } else {
      turn.finishedJobs.add(jobId);
      turn.needsJobReport = true;
    }
    // 把可能在 item.kind === "job" 之前就到达的步骤补发出来
    const bufferedSteps = recentJobSteps.get(jobId);
    if (bufferedSteps?.length) {
      for (const step of bufferedSteps) {
        handleJobStep(session, turn, jobId, step);
      }
    }
  };

  const handleJobUpdate = (session: AcpSession, turn: ActiveTurn, job: Job) => {
    if (!turn.trackedJobs.has(job.id)) return;
    const alreadyEmitted = turn.emittedJobCalls.has(job.id);
    ensureJobToolCall(session, turn, job.id);
    if (!TERMINAL_JOB_STATUSES.has(job.status)) {
      if (alreadyEmitted && job.title && turn.emittedJobTitles.get(job.id) !== job.title) {
        turn.emittedJobTitles.set(job.id, job.title);
        sendUpdate(session.id, {
          sessionUpdate: "tool_call_update",
          toolCallId: job.id,
          title: job.title,
        });
      }
      return;
    }
    if (turn.finishedJobs.has(job.id)) return;

    turn.finishedJobs.add(job.id);
    turn.needsJobReport = true;
    turn.openToolCalls.delete(job.id);
    // 收尾该任务下还没结束的步骤 tool_call
    const stepPrefix = `${job.id}:`;
    for (const openId of [...turn.openToolCalls]) {
      if (openId.startsWith(stepPrefix)) {
        turn.openToolCalls.delete(openId);
        sendUpdate(session.id, {
          sessionUpdate: "tool_call_update",
          toolCallId: openId,
          status: job.status === "done" ? "completed" : "failed",
        });
      }
    }
    sendUpdate(session.id, {
      sessionUpdate: "tool_call_update",
      toolCallId: job.id,
      title: job.title,
      status: job.status === "done" ? "completed" : "failed",
      content: [
        {
          type: "content",
          content: { type: "text", text: jobResultSummary(job) },
        },
      ],
    });
    maybeFinishTurn(session, turn);
  };

  const handleJobStep = (session: AcpSession, turn: ActiveTurn, jobId: string, step: JobStep) => {
    if (step.kind !== "tool") return;
    if (!turn.trackedJobs.has(jobId)) return;
    const toolCallId = `${jobId}:${step.id}`;
    const status = step.running ? "in_progress" : step.isError ? "failed" : "completed";
    const content = buildJobStepContent(step);
    const title = step.title || step.name || "工具调用";

    if (!turn.emittedStepCalls.has(toolCallId)) {
      turn.emittedStepCalls.add(toolCallId);
      sendUpdate(session.id, {
        sessionUpdate: "tool_call",
        toolCallId,
        title,
        ...(step.name ? { name: step.name } : {}),
        kind: mapToolKind(step.name),
        status,
        ...(content.length ? { content } : {}),
      });
    } else {
      sendUpdate(session.id, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        title,
        status,
        ...(content.length ? { content } : {}),
      });
    }

    if (step.running) turn.openToolCalls.add(toolCallId);
    else turn.openToolCalls.delete(toolCallId);
  };

  const approvalBelongsToTurn = (session: AcpSession, turn: ActiveTurn, approval: Approval): boolean => {
    if (approval.jobId && turn.trackedJobs.has(approval.jobId)) return true;
    if (approval.groupId) return false;
    if (approval.assistantId !== session.assistantId) return false;
    if ((approval.topicId || undefined) !== (session.topicId || undefined)) return false;
    return !turn.suppressForeignTurn;
  };

  const fetchApprovalById = async (approvalId: string): Promise<Approval | undefined> => {
    const cached = approvalsCache.get(approvalId);
    if (cached) return cached;
    try {
      const { bootstrap } = await fetchBootstrap();
      return bootstrap.approvals.find((a) => a.id === approvalId) ?? approvalsCache.get(approvalId);
    } catch {
      return undefined;
    }
  };

  const handlePendingApproval = async (session: AcpSession, turn: ActiveTurn, approval: Approval): Promise<void> => {
    if (turn.settled || turn.cancelled) return;
    if (approval.status !== "pending") return;
    if (turn.handledApprovals.has(approval.id)) return;
    turn.handledApprovals.add(approval.id);

    const activeConn = resolveConn();
    const convUrl = hobConversationUrl(activeConn.url, session.assistantId, session.topicId);

    // 1. 含附带内容（登录、浏览器交接、应用权限/发布、删屏、浏览器原生界面）：只给 Hob 链接并继续等
    if (hasSpecialApprovalAttachment(approval)) {
      const line = `需要在 Hob 里处理：${approval.title}（[在 Hob 中打开](${convUrl})）`;
      sendAgentChunk(session.id, `${turn.replyTracker.text() ? "\n\n" : ""}${line}\n`);
      return;
    }

    // 2. 对方不支持 elicitation.form：把题目和选项写成文字发出去并结束本轮
    if (!supportsElicitationForm) {
      const formatted = formatApprovalAsText(approval);
      sendAgentChunk(session.id, `${turn.replyTracker.text() ? "\n\n" : ""}${formatted}\n`);
      if (approval.source === "job") {
        session.pendingTextApproval = {
          approval,
          trackedJobs: new Set(turn.trackedJobs),
        };
      }
      finishTurn(session, turn, "end_turn");
      return;
    }

    // 3. 对方支持 elicitation.form：发表单，答案交回 POST /api/approvals/:id
    const { message, requestedSchema } = buildApprovalElicitation(approval);
    const { id: requestId, promise } = transport.sendRequest<CreateElicitationResponse>("elicitation/create", {
      sessionId: session.id,
      ...(approval.jobId ? { toolCallId: approval.jobId } : {}),
      mode: "form",
      message,
      requestedSchema,
    });
    const entry: PendingElicitation = { approvalId: approval.id, requestId, superseded: false };
    turn.pendingElicitations.set(approval.id, entry);

    try {
      const response = await promise;
      turn.pendingElicitations.delete(approval.id);
      if (entry.superseded || turn.settled || turn.cancelled) return;

      if (response && response.action === "accept") {
        const body = parseApprovalElicitationContent(
          approval,
          (response.content ?? undefined) as Record<string, unknown> | undefined,
        );
        if (body) {
          if (approval.source === "router") {
            turn.awaitingApprovalFollowUp = true;
          }
          try {
            await activeConn.client.postJson(`/api/approvals/${encodeURIComponent(approval.id)}`, body);
          } catch (error) {
            const status = (error as { status?: number })?.status;
            if (status !== 409) {
              turn.awaitingApprovalFollowUp = false;
              const msg = error instanceof Error ? error.message : String(error);
              sendAgentChunk(session.id, `\n提交回答失败：${msg}\n`);
            }
          }
          maybeFinishTurn(session, turn);
          return;
        }
      }

      // 用户拒绝、关掉表单或未填写内容：什么都不替用户答
      sendAgentChunk(session.id, `${turn.replyTracker.text() ? "\n\n" : ""}可以直接回复，或在 Hob 里回答。\n`);
      if (approval.source === "job") {
        session.pendingTextApproval = {
          approval,
          trackedJobs: new Set(turn.trackedJobs),
        };
        finishTurn(session, turn, "end_turn");
        return;
      }
      maybeFinishTurn(session, turn);
    } catch (error) {
      turn.pendingElicitations.delete(approval.id);
      if (entry.superseded || turn.settled || turn.cancelled) return;
      writeStderr(`[hob acp] elicitation/create failed: ${redact(error instanceof Error ? error.message : String(error))}\n`);
      sendAgentChunk(session.id, `${turn.replyTracker.text() ? "\n\n" : ""}可以直接回复，或在 Hob 里回答。\n`);
      if (approval.source === "job") {
        session.pendingTextApproval = {
          approval,
          trackedJobs: new Set(turn.trackedJobs),
        };
        finishTurn(session, turn, "end_turn");
        return;
      }
      maybeFinishTurn(session, turn);
    }
  };

  const handleApprovalSettledElsewhere = (session: AcpSession, turn: ActiveTurn, approval: Approval) => {
    const pending = turn.pendingElicitations.get(approval.id);
    if (!pending) return;
    pending.superseded = true;
    turn.pendingElicitations.delete(approval.id);
    transport.cancelRequest(pending.requestId);
    maybeFinishTurn(session, turn);
  };

  const processTurnItem = (session: AcpSession, turn: ActiveTurn, item: Item) => {
    if (turn.existingItemIds.has(item.id) || turn.suppressedItemIds.has(item.id)) return;
    if (item.kind === "assistant") {
      if (item.streaming) {
        turn.sawTurnActivity = true;
        turn.activeStreamingItemId = item.id;
        turn.replyTracker.onStreaming(item.id);
        return;
      }
      if (!turn.replyTracker.hasSeen(item.id) && turn.sentItemAt && item.at < turn.sentItemAt) return;
      turn.sawTurnActivity = true;
      if (turn.activeStreamingItemId === item.id) turn.activeStreamingItemId = null;
      const chunk = turn.replyTracker.onFinal(item.id, item.text);
      if (chunk) sendAgentChunk(session.id, chunk, item.id);
      if (!session.topicId && turn.foreignTurnsQueued > 0) {
        // 本轮自己的助手消息已落盘，紧接着排在后面的都是别处用户消息的回合
        turn.initialTurnDone = true;
        turn.suppressForeignTurn = true;
        turn.sawForeignActivity = false;
      }
      return;
    }

    if (item.kind === "job") {
      turn.sawTurnActivity = true;
      turn.trackedJobs.add(item.jobId);
      if (jobsCache.has(item.jobId)) {
        ensureJobToolCall(session, turn, item.jobId);
      } else {
        const timer = setTimeout(() => {
          if (!turn.settled && !turn.cancelled) ensureJobToolCall(session, turn, item.jobId);
        }, 50);
        timer.unref?.();
      }
      return;
    }

    if (item.kind === "question") {
      turn.sawTurnActivity = true;
      const cached = approvalsCache.get(item.approvalId);
      if (cached) {
        void handlePendingApproval(session, turn, cached);
      } else {
        void fetchApprovalById(item.approvalId).then((found) => {
          if (found) void handlePendingApproval(session, turn, found);
        });
      }
      return;
    }

    if (item.kind === "note") {
      if (item.icon === "info" && item.text && !turn.processedItemIds.has(item.id)) {
        turn.processedItemIds.add(item.id);
        turn.sawTurnActivity = true;
        const prefix = turn.replyTracker.text() ? "\n\n" : "";
        sendAgentChunk(session.id, `${prefix}${item.text}`, item.id);
      }
      return;
    }

    if (item.kind === "file" || item.kind === "image" || item.kind === "app" || item.kind === "card" || item.kind === "topic") {
      if (item.kind === "image" && item.status === "pending") return;
      if (turn.processedItemIds.has(item.id)) return;
      const activeConn = resolveConn();
      const line = formatNonTextItemMarkdown(item, {
        baseUrl: activeConn.url,
        assistantId: session.assistantId,
        topicId: session.topicId,
        cards: cardsCache,
        apps: appsCache,
        topicNames: topicNamesCache,
      });
      if (line) {
        turn.processedItemIds.add(item.id);
        turn.sawTurnActivity = true;
        sendAgentChunk(session.id, `${turn.replyTracker.text() ? "\n\n" : ""}${line}\n`, item.id);
      }
    }
  };

  const matchesSessionConversation = (session: AcpSession, assistantId: string, topicId?: string): boolean => {
    if (assistantId !== session.assistantId) return false;
    return (topicId || undefined) === (session.topicId || undefined);
  };

  const handleTurnEvent = (session: AcpSession, turn: ActiveTurn, event: HobEvent) => {
    if (turn.settled || turn.cancelled) return;
    if (turn.buffering) {
      turn.buffer.push(event);
      return;
    }

    // 任务和审批事件（可能来自后台任务，不带 topicId / conversation 字段）
    if (event.type === "job") {
      handleJobUpdate(session, turn, event.job);
      return;
    }

    if (event.type === "job_step") {
      handleJobStep(session, turn, event.jobId, event.step);
      return;
    }

    if (event.type === "approval") {
      if (event.approval.status !== "pending") {
        handleApprovalSettledElsewhere(session, turn, event.approval);
        return;
      }
      if (approvalBelongsToTurn(session, turn, event.approval)) {
        void handlePendingApproval(session, turn, event.approval);
      }
      return;
    }

    // 下面全是当前会话的对话事件
    if (event.type === "item") {
      if (!matchesSessionConversation(session, event.assistantId, event.topicId)) return;
      if (event.item.kind === "user") {
        if (event.item.id === turn.sentItemId) {
          return;
        }
        if (turn.existingItemIds.has(event.item.id)) return;
        // 别处（手机/网页）发来了新的用户消息
        if (!session.topicId) {
          turn.foreignTurnsQueued += 1;
          if (!turn.activeStreamingItemId && !turn.reportTurnStarted && !turn.approvalFollowUpStarted) {
            turn.suppressForeignTurn = true;
            turn.sawForeignActivity = false;
          }
        }
        return;
      }
      if (turn.suppressForeignTurn) {
        turn.sawForeignActivity = true;
        turn.suppressedItemIds.add(event.item.id);
        return;
      }
      if (turn.initialTurnDone && turn.needsJobReport && allJobsFinished(turn) && !turn.reportTurnStarted) {
        turn.reportTurnStarted = true;
        if (turn.reportWaitTimer) {
          clearTimeout(turn.reportWaitTimer);
          turn.reportWaitTimer = undefined;
        }
      }
      processTurnItem(session, turn, event.item);
      return;
    }

    if (event.type === "delta") {
      if (!matchesSessionConversation(session, event.assistantId, event.topicId)) return;
      if (turn.existingItemIds.has(event.itemId) || turn.suppressedItemIds.has(event.itemId)) return;
      if (turn.suppressForeignTurn) {
        turn.sawForeignActivity = true;
        turn.suppressedItemIds.add(event.itemId);
        return;
      }
      turn.sawTurnActivity = true;
      turn.activeStreamingItemId = event.itemId;
      if (turn.initialTurnDone && turn.needsJobReport && allJobsFinished(turn) && !turn.reportTurnStarted) {
        turn.reportTurnStarted = true;
        if (turn.reportWaitTimer) {
          clearTimeout(turn.reportWaitTimer);
          turn.reportWaitTimer = undefined;
        }
      }
      if (turn.awaitingApprovalFollowUp) turn.approvalFollowUpStarted = true;
      const chunk = turn.replyTracker.onDelta(event.itemId, event.text);
      if (chunk) sendAgentChunk(session.id, chunk, event.itemId);
      return;
    }

    if (event.type === "router-activity") {
      if (!matchesSessionConversation(session, event.assistantId, event.topicId)) return;
      if (turn.suppressForeignTurn) {
        if (event.activity) turn.sawForeignActivity = true;
        return;
      }
      const act = event.activity;
      if (!act) {
        closeActiveRouterTool(session, turn, "completed");
        return;
      }
      turn.sawTurnActivity = true;
      if (act.state === "tool") {
        const key = `${act.step ?? ""}:${act.label}`;
        if (turn.activeRouterToolId && turn.activeRouterToolKey === key) return;
        closeActiveRouterTool(session, turn, "completed");
        const id = `act_${turn.id}_${++turn.routerToolSeq}`;
        turn.activeRouterToolId = id;
        turn.activeRouterToolKey = key;
        turn.openToolCalls.add(id);
        sendUpdate(session.id, {
          sessionUpdate: "tool_call",
          toolCallId: id,
          title: act.label || "执行中",
          kind: "other",
          status: "in_progress",
        });
      } else {
        closeActiveRouterTool(session, turn, "completed");
      }
      return;
    }

    const isBusyEvent =
      (event.type === "assistant" && !session.topicId && event.assistant.id === session.assistantId) ||
      (event.type === "assistant_topic" && Boolean(session.topicId) && event.topic.assistantId === session.assistantId && event.topic.id === session.topicId);

    if (isBusyEvent) {
      const busy = event.type === "assistant" ? event.assistant.busy : event.topic.busy;
      if (busy) {
        if (turn.suppressForeignTurn) {
          turn.sawForeignActivity = true;
          return;
        }
        if (turn.initialTurnDone && turn.foreignTurnsQueued > 0 && !turn.needsJobReport && !turn.awaitingApprovalFollowUp) {
          turn.suppressForeignTurn = true;
          turn.sawForeignActivity = true;
          return;
        }
        turn.sawTurnActivity = true;
        if (turn.initialTurnDone && turn.needsJobReport && allJobsFinished(turn)) {
          turn.reportTurnStarted = true;
          if (turn.reportWaitTimer) {
            clearTimeout(turn.reportWaitTimer);
            turn.reportWaitTimer = undefined;
          }
        }
        if (turn.awaitingApprovalFollowUp) {
          turn.approvalFollowUpStarted = true;
        }
        return;
      }

      // busy === false
      if (turn.suppressForeignTurn) {
        if (!turn.sawForeignActivity) {
          // 可能是本轮刚收尾的 busy: false，真正的外来回合还没开始
          if (!turn.initialTurnDone && turn.sawTurnActivity) turn.initialTurnDone = true;
          return;
        }
        turn.suppressForeignTurn = false;
        turn.sawForeignActivity = false;
        if (turn.foreignTurnsQueued > 0) turn.foreignTurnsQueued -= 1;
        if (!turn.initialTurnDone && turn.sawTurnActivity) turn.initialTurnDone = true;
        maybeArmReportTimer(session, turn);
        return;
      }
      closeActiveRouterTool(session, turn, "completed");
      if (!turn.initialTurnDone) {
        if (!turn.sawTurnActivity) return;
        turn.initialTurnDone = true;
        if (turn.foreignTurnsQueued > 0) {
          turn.suppressForeignTurn = true;
        }
      } else if (turn.approvalFollowUpStarted) {
        turn.awaitingApprovalFollowUp = false;
        turn.approvalFollowUpStarted = false;
      } else if (turn.reportTurnStarted) {
        turn.reportTurnStarted = false;
        if (allJobsFinished(turn)) turn.needsJobReport = false;
      }
      maybeFinishTurn(session, turn);
    }
  };

  const handleHobEvent = (event: HobEvent) => {
    // 维护全局缓存
    if (event.type === "job") {
      jobsCache.set(event.job.id, event.job);
    } else if (event.type === "job_step") {
      const list = recentJobSteps.get(event.jobId) ?? [];
      const idx = list.findIndex((s) => s.id === event.step.id);
      if (idx >= 0) list[idx] = event.step;
      else list.push(event.step);
      if (list.length > 100) list.shift();
      recentJobSteps.set(event.jobId, list);
    } else if (event.type === "approval") {
      approvalsCache.set(event.approval.id, event.approval);
      if (event.approval.status !== "pending") {
        for (const session of sessions.values()) {
          if (session.pendingTextApproval?.approval.id === event.approval.id) {
            session.pendingTextApproval = undefined;
          }
        }
      }
    } else if (event.type === "card") {
      cardsCache.set(event.card.id, event.card);
    } else if (event.type === "app") {
      appsCache.set(event.app.id, event.app);
    } else if (event.type === "assistant") {
      busyByKey.set(convKey(event.assistant.id), Boolean(event.assistant.busy));
      const idx = cachedAssistants.findIndex((a) => a.id === event.assistant.id);
      if (idx >= 0) cachedAssistants[idx] = event.assistant;
      else cachedAssistants.push(event.assistant);
    } else if (event.type === "assistant_topic") {
      topicNamesCache.set(event.topic.id, event.topic.name);
      busyByKey.set(convKey(event.topic.assistantId, event.topic.id), Boolean(event.topic.busy));
      for (const session of sessions.values()) {
        if (session.assistantId === event.topic.assistantId && session.topicId === event.topic.id) {
          if (event.topic.name && event.topic.name !== session.topicName) {
            session.topicName = event.topic.name;
            sendUpdate(session.id, {
              sessionUpdate: "session_info_update",
              title: event.topic.name,
            });
          }
        }
      }
    }

    // 分发给各活跃回合
    for (const session of sessions.values()) {
      if (session.activeTurn) {
        handleTurnEvent(session, session.activeTurn, event);
      }
    }
  };

  // ---------- ACP 请求处理 ----------

  const handleInitialize = async (params: unknown): Promise<InitializeResponse> => {
    const req = (params && typeof params === "object" ? params : {}) as Partial<InitializeRequest>;
    const caps = (req.clientCapabilities && typeof req.clientCapabilities === "object"
      ? req.clientCapabilities
      : {}) as ClientCapabilities;
    clientName = cleanClientName(req.clientInfo);
    supportsElicitationForm = Boolean(caps.elicitation && caps.elicitation.form != null);
    supportsTerminalAuth = caps.auth?.terminal === true;

    const authMethods: AuthMethod[] = supportsTerminalAuth
      ? [
          {
            id: "hob-login",
            name: "登录 Hob",
            description: "在终端运行 hob login 登录 Hob 服务器",
            type: "terminal",
            args: ["--login"],
          },
        ]
      : [];

    return {
      protocolVersion: 1,
      agentInfo: {
        name: "hob",
        title: "Hob",
        version: options.version,
      },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: {
          resume: {},
        },
        promptCapabilities: {
          image: true,
          embeddedContext: true,
        },
      },
      authMethods,
    };
  };

  const logIgnoredMcpServers = (mcpServers: unknown) => {
    if (Array.isArray(mcpServers) && mcpServers.length > 0) {
      writeStderr(`[hob acp] 收到 ${mcpServers.length} 个客户端 mcpServers，Hob 不使用客户端 MCP，已忽略。\n`);
    }
  };

  const handleSessionNew = async (params: unknown): Promise<NewSessionResponse> => {
    const req = (params && typeof params === "object" ? params : {}) as Partial<NewSessionRequest>;
    if (typeof req.cwd !== "string" || !req.cwd.trim()) {
      throw new RpcError(RPC_INVALID_PARAMS, "session/new 缺少有效的 cwd");
    }
    logIgnoredMcpServers(req.mcpServers);

    const { bootstrap } = await fetchBootstrap();
    const assistants = bootstrap.assistants;
    if (!assistants.length) {
      throw new RpcError(RPC_INTERNAL_ERROR, "Hob 中没有可用的助手");
    }

    const assistant = options.assistant
      ? resolveAssistant(assistants, options.assistant)
      : (assistants.find((a) => a.primary) ?? assistants.find((a) => a.id === "hob") ?? assistants[0]);
    if (!assistant) {
      throw new RpcError(RPC_INVALID_PARAMS, `未找到助手「${options.assistant}」`);
    }

    const sessionId = newAcpSessionId();
    const session: AcpSession = {
      id: sessionId,
      cwd: req.cwd.trim(),
      assistantId: assistant.id,
      assistant,
      locked: false,
      persisted: false,
    };
    sessions.set(sessionId, session);

    return {
      sessionId,
      configOptions: buildConfigOptions(session),
    };
  };

  const restoreSession = async (
    params: unknown,
    replay: boolean,
  ): Promise<{ configOptions: SessionConfigOption[] }> => {
    const req = (params && typeof params === "object" ? params : {}) as Partial<LoadSessionRequest & ResumeSessionRequest>;
    if (!isValidAcpSessionId(req.sessionId)) {
      throw new RpcError(RPC_INVALID_PARAMS, "会话编号格式无效");
    }
    logIgnoredMcpServers(req.mcpServers);

    const stored = readAcpSession(req.sessionId, env);
    if (!stored) {
      throw new RpcError(RPC_RESOURCE_NOT_FOUND, `找不到会话：${req.sessionId}`);
    }

    const { conn: activeConn, bootstrap } = await fetchBootstrap();
    if (normalizeUrl(stored.url) !== normalizeUrl(activeConn.url)) {
      throw new RpcError(
        RPC_INVALID_PARAMS,
        `会话 ${req.sessionId} 属于另一个 Hob 服务器（${stored.url}），当前连接的是 ${activeConn.url}`,
      );
    }

    const assistant = bootstrap.assistants.find((a) => a.id === stored.assistantId);
    if (!assistant) {
      throw new RpcError(RPC_RESOURCE_NOT_FOUND, `助手不存在或已归档：${stored.assistantId}`);
    }

    let topicName: string | undefined;
    if (stored.topicId) {
      const topic = bootstrap.assistantTopics?.find((t) => t.assistantId === assistant.id && t.id === stored.topicId);
      if (!topic) {
        throw new RpcError(RPC_RESOURCE_NOT_FOUND, `话题不存在：${stored.topicId}`);
      }
      topicName = topic.name;
    }

    const session: AcpSession = {
      id: req.sessionId,
      cwd: typeof req.cwd === "string" && req.cwd.trim() ? req.cwd.trim() : stored.cwd,
      assistantId: assistant.id,
      assistant,
      ...(stored.topicId ? { topicId: stored.topicId } : {}),
      ...(topicName ? { topicName } : {}),
      locked: true,
      persisted: true,
    };
    sessions.set(session.id, session);

    if (replay) {
      const itemsPath = session.topicId
        ? `/api/assistants/${encodeURIComponent(session.assistantId)}/topics/${encodeURIComponent(session.topicId)}/items?limit=50`
        : `/api/assistants/${encodeURIComponent(session.assistantId)}/items?limit=50`;
      let page: ItemsPage;
      try {
        page = await activeConn.client.getJson<ItemsPage>(itemsPath);
      } catch (error) {
        return throwIfAuthError(error, activeConn);
      }
      for (const item of page.items ?? []) {
        if (item.kind === "user" && item.text) {
          sendUpdate(session.id, {
            sessionUpdate: "user_message_chunk",
            messageId: item.id,
            content: { type: "text", text: item.text },
          });
        } else if (item.kind === "assistant" && item.text) {
          sendUpdate(session.id, {
            sessionUpdate: "agent_message_chunk",
            messageId: item.id,
            content: { type: "text", text: item.text },
          });
        }
      }
    }

    return { configOptions: buildConfigOptions(session) };
  };

  const handleSetConfigOption = async (params: unknown): Promise<SetSessionConfigOptionResponse> => {
    const req = (params && typeof params === "object" ? params : {}) as Partial<SetSessionConfigOptionRequest>;
    if (typeof req.sessionId !== "string" || !sessions.has(req.sessionId)) {
      throw new RpcError(RPC_RESOURCE_NOT_FOUND, "找不到会话");
    }
    const session = sessions.get(req.sessionId)!;
    if (req.configId !== "assistant" || typeof req.value !== "string") {
      throw new RpcError(RPC_INVALID_PARAMS, "不支持的配置项或值无效");
    }
    if (session.locked) {
      if (req.value !== session.assistantId) {
        throw new RpcError(RPC_INVALID_PARAMS, "发送过消息后不能更换助手");
      }
      return { configOptions: buildConfigOptions(session) };
    }
    const target = cachedAssistants.find((a) => a.id === req.value);
    if (!target) {
      throw new RpcError(RPC_INVALID_PARAMS, `助手不存在或不可用：${req.value}`);
    }
    session.assistantId = target.id;
    session.assistant = target;
    return { configOptions: buildConfigOptions(session) };
  };

  const createTurn = (
    session: AcpSession,
    init: {
      existingItemIds: Set<string>;
      initialTurnDone: boolean;
      suppressForeignTurn: boolean;
      trackedJobs?: Set<string>;
      buffering: boolean;
    },
    resolve: (result: PromptResponse) => void,
    reject: (error: Error) => void,
  ): ActiveTurn => {
    const turn: ActiveTurn = {
      id: ++turnSeq,
      sentItemId: "",
      sentItemAt: "",
      existingItemIds: init.existingItemIds,
      processedItemIds: new Set(),
      suppressedItemIds: new Set(),
      replyTracker: createReplyStreamTracker(),
      initialTurnDone: init.initialTurnDone,
      sawTurnActivity: init.initialTurnDone,
      activeStreamingItemId: null,
      suppressForeignTurn: init.suppressForeignTurn,
      sawForeignActivity: init.suppressForeignTurn,
      foreignTurnsQueued: 0,
      awaitingApprovalFollowUp: false,
      approvalFollowUpStarted: false,
      trackedJobs: new Set(init.trackedJobs ?? []),
      finishedJobs: new Set(),
      emittedJobCalls: new Set(init.trackedJobs ?? []),
      emittedJobTitles: new Map(),
      emittedStepCalls: new Set(),
      openToolCalls: new Set(init.trackedJobs ?? []),
      activeRouterToolId: null,
      activeRouterToolKey: "",
      routerToolSeq: 0,
      handledApprovals: new Set(),
      pendingElicitations: new Map(),
      needsJobReport: false,
      reportTurnStarted: false,
      buffering: init.buffering,
      buffer: [],
      cancelled: false,
      settled: false,
      resolve,
      reject,
    };
    session.activeTurn = turn;
    return turn;
  };

  const handleSessionPrompt = async (params: unknown): Promise<PromptResponse> => {
    const req = (params && typeof params === "object" ? params : {}) as Partial<PromptRequest>;
    if (typeof req.sessionId !== "string" || !sessions.has(req.sessionId)) {
      throw new RpcError(RPC_RESOURCE_NOT_FOUND, "找不到会话");
    }
    const session = sessions.get(req.sessionId)!;
    if (session.activeTurn && !session.activeTurn.settled) {
      throw new RpcError(RPC_INVALID_PARAMS, "该会话上一轮尚未结束");
    }

    const parsed = parsePromptBlocks(req.prompt);
    const { conn: activeConn, bootstrap } = await fetchBootstrap();
    await ensureWsSubscribed(activeConn);

    // 1. 非表单模式下，上一轮留有任务提问：这一句直接当成回答提交给审批，接着等任务完成
    // 注意：bootstrap.approvals 不含 source === "job" 的审批，因此按 approvalsCache 与服务端 409 判断是否仍待答。
    const pendingText = session.pendingTextApproval;
    if (pendingText && parsed.images.length === 0) {
      session.pendingTextApproval = undefined;
      const cached = approvalsCache.get(pendingText.approval.id);
      const stillPending = !cached || cached.status === "pending";
      if (stillPending) {
        const answerBody = matchTextReplyToApproval(pendingText.approval, parsed.text);
        let answered = true;
        try {
          await activeConn.client.postJson(`/api/approvals/${encodeURIComponent(pendingText.approval.id)}`, answerBody);
        } catch (error) {
          throwIfAuthError(error, activeConn);
          const status = (error as { status?: number })?.status;
          if (status === 409) {
            // 审批在别处已经答过或过期：把用户这句话当普通消息继续发
            answered = false;
          } else {
            const msg = error instanceof Error ? error.message : String(error);
            sendAgentChunk(session.id, `提交回答失败：${msg}`);
            return { stopReason: "end_turn" };
          }
        }

        if (answered) {
          // 检查这些任务是否已经结束或仍在运行
          const liveJobs = new Set<string>();
          const alreadyDoneJobs = new Set<string>();
          for (const jobId of pendingText.trackedJobs) {
            const job = bootstrap.jobs.find((j) => j.id === jobId) ?? jobsCache.get(jobId);
            liveJobs.add(jobId);
            if (job && TERMINAL_JOB_STATUSES.has(job.status)) alreadyDoneJobs.add(jobId);
          }
          return await new Promise<PromptResponse>((resolve, reject) => {
            const turn = createTurn(
              session,
              {
                existingItemIds: new Set(),
                initialTurnDone: true,
                suppressForeignTurn: false,
                trackedJobs: liveJobs,
                buffering: false,
              },
              resolve,
              reject,
            );
            for (const jobId of alreadyDoneJobs) {
              turn.finishedJobs.add(jobId);
              turn.openToolCalls.delete(jobId);
              turn.needsJobReport = true;
            }
            maybeFinishTurn(session, turn);
          });
        }
      }
    }

    // 2. 上传图片附件（如有）
    const uploadedPaths: string[] = [];
    for (const img of parsed.images) {
      const form = new FormData();
      const blob = new Blob([new Uint8Array(img.data)], { type: img.mimeType });
      form.append("file", blob, img.filename);
      if (!activeConn.client.postForm) {
        throw new RpcError(RPC_INTERNAL_ERROR, "当前客户端不支持上传附件");
      }
      try {
        const res = await activeConn.client.postForm<{ files?: string[]; file?: { path: string } }>(
          `/api/uploads?assistantId=${encodeURIComponent(session.assistantId)}`,
          form,
        );
        const path = res.file?.path ?? res.files?.[0];
        if (path) uploadedPaths.push(path);
      } catch (error) {
        throwIfAuthError(error, activeConn);
        const msg = error instanceof Error ? error.message : String(error);
        sendAgentChunk(session.id, `上传图片失败：${msg}`);
        return { stopReason: "end_turn" };
      }
    }

    // 3. 记录发送前已有条目，避免旧条目混入本轮
    const existingItemIds = new Set<string>();
    const isCreatingTopic = Boolean(session.assistant.topics && !session.topicId);
    if (!isCreatingTopic) {
      const itemsPath = session.topicId
        ? `/api/assistants/${encodeURIComponent(session.assistantId)}/topics/${encodeURIComponent(session.topicId)}/items?limit=50`
        : `/api/assistants/${encodeURIComponent(session.assistantId)}/items?limit=50`;
      try {
        const history = await activeConn.client.getJson<ItemsPage>(itemsPath);
        for (const item of history.items ?? []) existingItemIds.add(item.id);
      } catch {
        // 忽略历史拉取失败，仍可按时间戳和 sentItemId 过滤
      }
    }

    const wasBusyBeforeSend = !isCreatingTopic && Boolean(busyByKey.get(convKey(session.assistantId, session.topicId)));
    const computerId = lookupConnectedComputerId(activeConn.url, env);
    const clientContext: ClientContext = {
      name: clientName,
      ...(session.cwd ? { cwd: session.cwd } : {}),
      ...(computerId ? { computer: computerId } : {}),
    };

    return await new Promise<PromptResponse>((resolve, reject) => {
      const turn = createTurn(
        session,
        {
          existingItemIds,
          initialTurnDone: false,
          suppressForeignTurn: !session.topicId && wasBusyBeforeSend,
          buffering: true,
        },
        resolve,
        reject,
      );

      const postMessage = async () => {
        let sentItem: Item | undefined;
        let createdTopic: AssistantTopicSummary | undefined;
        const payload = {
          text: parsed.text,
          ...(uploadedPaths.length ? { files: uploadedPaths } : {}),
          client: clientContext,
        };

        if (isCreatingTopic) {
          const res = await activeConn.client.postJson<{ topic: AssistantTopicSummary; item?: Item }>(
            `/api/assistants/${encodeURIComponent(session.assistantId)}/topics`,
            payload,
          );
          createdTopic = res.topic;
          sentItem = res.item;
        } else if (session.topicId) {
          const res = await activeConn.client.postJson<{ item: Item }>(
            `/api/assistants/${encodeURIComponent(session.assistantId)}/topics/${encodeURIComponent(session.topicId)}/messages`,
            payload,
          );
          sentItem = res.item;
        } else {
          const res = await activeConn.client.postJson<{ item: Item }>(
            `/api/assistants/${encodeURIComponent(session.assistantId)}/messages`,
            payload,
          );
          sentItem = res.item;
        }

        if (createdTopic) {
          session.topicId = createdTopic.id;
          session.topicName = createdTopic.name;
          topicNamesCache.set(createdTopic.id, createdTopic.name);
        }
        if (!session.persisted || createdTopic) {
          persistSession(session, activeConn.url);
        }
        if (!session.locked) {
          session.locked = true;
          sendUpdate(session.id, {
            sessionUpdate: "config_option_update",
            configOptions: buildConfigOptions(session),
          });
        }
        if (createdTopic) {
          sendUpdate(session.id, {
            sessionUpdate: "session_info_update",
            title: createdTopic.name,
          });
        }

        if (turn.cancelled || turn.settled) return;
        turn.sentItemId = sentItem?.id ?? "";
        turn.sentItemAt = sentItem?.at ?? new Date().toISOString();
        turn.buffering = false;
        const buffered = turn.buffer;
        turn.buffer = [];
        for (const ev of buffered) {
          handleTurnEvent(session, turn, ev);
        }
      };

      void postMessage().catch((error: unknown) => {
        if (turn.settled) return;
        cleanupTurn(session, turn);
        if (isAuthError(error)) {
          turn.settled = true;
          turn.reject(new RpcError(RPC_AUTH_REQUIRED, formatAuthRequired(activeConn.url, activeConn.usedSavedToken)));
          return;
        }
        // 模型没配好、额度用完等给用户看的错误：当助手文字发出去再 end_turn
        const msg = error instanceof Error ? error.message : String(error);
        sendAgentChunk(session.id, redact(msg));
        turn.settled = true;
        turn.resolve({ stopReason: "end_turn" });
      });
    });
  };

  const handleSessionCancel = async (params: unknown): Promise<void> => {
    const req = (params && typeof params === "object" ? params : {}) as { sessionId?: unknown };
    if (typeof req.sessionId !== "string") return;
    const session = sessions.get(req.sessionId);
    const turn = session?.activeTurn;
    if (!session || !turn || turn.settled) return;

    turn.cancelled = true;
    for (const pending of turn.pendingElicitations.values()) {
      pending.superseded = true;
      transport.cancelRequest(pending.requestId);
    }
    turn.pendingElicitations.clear();

    const activeConn = resolveConn();
    const stopCalls: Array<Promise<unknown>> = [];
    const stopPath = session.topicId
      ? `/api/assistants/${encodeURIComponent(session.assistantId)}/topics/${encodeURIComponent(session.topicId)}/stop`
      : `/api/assistants/${encodeURIComponent(session.assistantId)}/stop`;
    stopCalls.push(activeConn.client.postJson(stopPath).catch(() => undefined));
    for (const jobId of turn.trackedJobs) {
      if (!turn.finishedJobs.has(jobId)) {
        stopCalls.push(activeConn.client.postJson(`/api/jobs/${encodeURIComponent(jobId)}/stop`).catch(() => undefined));
      }
    }
    await Promise.allSettled(stopCalls);
    finishTurn(session, turn, "cancelled");
  };

  // ---------- 启动传输并等待 stdin 关闭 ----------

  transport = startRpcTransport({
    input,
    writeLine: writeStdout,
    logError: writeStderr,
    redact,
    handlers: {
      onRequest: async (method, params) => {
        switch (method) {
          case "initialize":
            return await handleInitialize(params);
          case "session/new":
            return await handleSessionNew(params);
          case "session/load":
            return await restoreSession(params, true);
          case "session/resume":
            return await restoreSession(params, false);
          case "session/set_config_option":
            return await handleSetConfigOption(params);
          case "session/prompt":
            return await handleSessionPrompt(params);
          default:
            throw new RpcError(RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
      },
      onNotification: async (method, params) => {
        if (method === "session/cancel") {
          await handleSessionCancel(params);
        }
        // 不认识的通知按协议忽略
      },
      onClose: () => {
        // stdin 关闭：仅断开本地连接与清理定时器，绝不停 Hob 里正在运行的对话和任务
        if (disconnectTimer) {
          clearTimeout(disconnectTimer);
          disconnectTimer = undefined;
        }
        wsUnsubscribe?.();
        wsUnsubscribe = undefined;
        for (const session of sessions.values()) {
          const turn = session.activeTurn;
          if (turn && !turn.settled) {
            cleanupTurn(session, turn);
            turn.settled = true;
          }
        }
      },
    },
  });

  try {
    await transport.closed;
    return 0;
  } finally {
    console.log = origConsole.log;
    console.info = origConsole.info;
    console.debug = origConsole.debug;
    console.warn = origConsole.warn;
  }
}
