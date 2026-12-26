// hob acp：通过 Agent Client Protocol（stdio JSON-RPC 2.0）把 Hob 接入编辑器与外部客户端。
import type { Readable } from "node:stream";
import type {
  AuthMethod, ClientCapabilities, CreateElicitationResponse, InitializeRequest, InitializeResponse,
  LoadSessionRequest, NewSessionRequest, NewSessionResponse, PromptRequest, PromptResponse,
  ResumeSessionRequest, SessionConfigOption, SessionUpdate, SetSessionConfigOptionRequest, SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";
import type {
  AppSummary, Approval, AssistantSummary, AssistantTopicSummary, Bootstrap, CardRecord,
  ClientContext, HobEvent, Item, ItemsPage, Job, JobStep, JobTranscript,
} from "../../shared/types.ts";
import { resolveAssistant } from "./cli-ask.ts";
import {
  formatAuthRequired, isAuthError, readLocalConfigSnapshot, readSavedLogin, resolveCliConnection,
  type CliClient, type CliClientOptions, type ResolvedCliConnection,
} from "./cli-client.ts";
import {
  formatNonTextItemMarkdown, hobConversationUrl, isValidAcpSessionId, lookupConnectedComputerId,
  matchTextReplyToApproval, newAcpSessionId, parsePromptBlocks, readAcpSession, writeAcpSession,
} from "./cli-acp-format.ts";
import {
  RPC_AUTH_REQUIRED, RPC_INTERNAL_ERROR, RPC_INVALID_PARAMS, RPC_METHOD_NOT_FOUND,
  RPC_RESOURCE_NOT_FOUND, RpcError, startRpcTransport, type RpcTransport,
} from "./cli-acp-rpc.ts";
import {
  AcpTurn, DEFAULT_SETTLE_DELAY_MS, DEFAULT_WAIT_TIMEOUT_MS, TERMINAL_JOB_STATUSES, type JobTurnState,
} from "./cli-acp-turn.ts";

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
  settleDelayMs?: number;
  reportWaitMs?: number;
  disconnectTimeoutMs?: number;
  wsConnectTimeoutMs?: number;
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
  active?: { turn: AcpTurn; reject: (error: Error) => void };
  pendingTextApproval?: { approval: Approval; trackedJobs: Set<string> };
}

function cleanClientName(info: unknown): string {
  if (!info || typeof info !== "object") return "编辑器";
  const obj = info as { title?: unknown; name?: unknown };
  const raw = typeof obj.title === "string" && obj.title.trim() ? obj.title : typeof obj.name === "string" ? obj.name : "";
  const cleaned = raw.replace(/[\p{C}]/gu, "").trim();
  return cleaned ? Array.from(cleaned).slice(0, 40).join("") : "编辑器";
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function sessionItemsPath(assistantId: string, topicId?: string): string {
  const a = encodeURIComponent(assistantId);
  return topicId ? `/api/assistants/${a}/topics/${encodeURIComponent(topicId)}/items?limit=50` : `/api/assistants/${a}/items?limit=50`;
}

export async function runAcp(options: RunAcpOptions): Promise<number> {
  const env = options.env ?? process.env;
  const input = options.stdin ?? process.stdin;
  const writeStdout = options.stdout ?? ((text: string) => { process.stdout.write(text); });
  const writeStderr = options.stderr ?? ((text: string) => { process.stderr.write(text); });
  const settleDelayMs = options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
  const waitTimeoutMs = options.reportWaitMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const disconnectTimeoutMs = options.disconnectTimeoutMs ?? DEFAULT_DISCONNECT_TIMEOUT_MS;
  const wsConnectTimeoutMs = options.wsConnectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS;

  // 保护 stdout：ACP 模式下所有 console 输出改走 stderr，stdout 只输出一行一条的 JSON-RPC。
  const origConsole = { log: console.log, info: console.info, debug: console.debug, warn: console.warn };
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
      if (secret.length >= 6 && out.includes(secret)) out = out.split(secret).join("[REDACTED]");
    }
    return out;
  };
  const logToStderr = (...args: unknown[]) => writeStderr(`${redact(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "))}\n`);
  console.log = logToStderr;
  console.info = logToStderr;
  console.debug = logToStderr;
  console.warn = logToStderr;

  let clientName = "编辑器";
  let supportsElicitationForm = false;
  let supportsTerminalAuth = false;
  let turnSeq = 0;

  let conn: ResolvedCliConnection | undefined;
  let wsUnsubscribe: (() => void) | undefined;
  let wsKey: string | undefined;
  let wsConnected = false;
  let wsEverOpened = false;
  let wsOpenWaiters: Array<() => void> = [];
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;

  let cachedAssistants: AssistantSummary[] = [];
  const jobsCache = new Map<string, Job>();
  const approvalsCache = new Map<string, Approval>();
  const cardsCache = new Map<string, CardRecord>();
  const appsCache = new Map<string, AppSummary>();
  const topicNamesCache = new Map<string, string>();
  const busyByKey = new Map<string, boolean>();
  const sessions = new Map<string, AcpSession>();
  const convKey = (assistantId: string, topicId?: string) => (topicId ? `${assistantId}@${topicId}` : assistantId);

  const resetWs = () => {
    wsUnsubscribe?.();
    wsUnsubscribe = undefined;
    wsKey = undefined;
    wsConnected = false;
    wsEverOpened = false;
    if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = undefined; }
    const waiters = wsOpenWaiters;
    wsOpenWaiters = [];
    for (const done of waiters) done();
    conn = undefined;
  };

  const resolveConn = (refresh = false): ResolvedCliConnection => {
    if (!conn || refresh) {
      recordSecrets();
      conn = resolveCliConnection({
        home: options.home, homeExplicit: options.homeExplicit, url: options.url,
        env, fetchImpl: options.fetchImpl, clientFactory: options.clientFactory,
      });
    }
    return conn;
  };

  const throwIfAuthError = (error: unknown, activeConn: ResolvedCliConnection): never => {
    if (isAuthError(error)) {
      resetWs();
      throw new RpcError(RPC_AUTH_REQUIRED, formatAuthRequired(activeConn.url, activeConn.usedSavedToken));
    }
    throw error;
  };

  const ingestBootstrap = (bootstrap: Bootstrap) => {
    cachedAssistants = bootstrap.assistants;
    for (const a of bootstrap.assistants) busyByKey.set(convKey(a.id), Boolean(a.busy));
    for (const t of bootstrap.assistantTopics ?? []) {
      topicNamesCache.set(t.id, t.name);
      busyByKey.set(convKey(t.assistantId, t.id), Boolean(t.busy));
    }
    for (const job of bootstrap.jobs ?? []) jobsCache.set(job.id, job);
    for (const apr of bootstrap.approvals ?? []) approvalsCache.set(apr.id, apr);
  };

  const fetchBootstrap = async (): Promise<{ conn: ResolvedCliConnection; bootstrap: Bootstrap }> => {
    const activeConn = resolveConn(true);
    try {
      const bootstrap = await activeConn.client.getJson<Bootstrap>("/api/bootstrap");
      ingestBootstrap(bootstrap);
      return { conn: activeConn, bootstrap };
    } catch (error) {
      if ((error as { status?: number }).status === undefined) {
        const hint = activeConn.usedSavedToken ? "" : "。Hob 不在这台电脑上时，请先在终端运行 hob login <地址>";
        throw new RpcError(RPC_INTERNAL_ERROR, `无法连接 Hob（${activeConn.url}）：${error instanceof Error ? error.message : String(error)}${hint}`);
      }
      return throwIfAuthError(error, activeConn);
    }
  };

  let transport!: RpcTransport;
  const sendUpdate = (sessionId: string, update: SessionUpdate) => transport.sendNotification("session/update", { sessionId, update });
  const sendAgentText = (sessionId: string, text: string) => {
    if (text) sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  };

  const buildConfigOptions = (session: AcpSession): SessionConfigOption[] => {
    const list = session.locked ? [session.assistant] : (cachedAssistants.length ? cachedAssistants : [session.assistant]);
    return [{
      id: "assistant", name: "助手", category: "model", type: "select", currentValue: session.assistantId,
      options: list.map((a) => ({ value: a.id, name: a.name, ...(a.duty ? { description: a.duty } : {}) })),
    }];
  };

  const persistSession = (session: AcpSession, targetUrl: string) => {
    writeAcpSession(session.id, {
      url: targetUrl, assistantId: session.assistantId, ...(session.topicId ? { topicId: session.topicId } : {}), cwd: session.cwd,
    }, env);
    session.persisted = true;
  };

  // ---------- WS 订阅与重连补拉 ----------

  const failAllTurnsOnDisconnect = () => {
    const msg = "与 Hob 服务的连接已断开超过 2 分钟，请检查网络或服务状态后重试。";
    for (const session of sessions.values()) {
      const active = session.active;
      if (!active || active.turn.settled) continue;
      session.active = undefined;
      active.turn.dispose();
      active.reject(new RpcError(RPC_INTERNAL_ERROR, msg));
    }
  };

  const catchUpAllActiveTurns = async (activeConn: ResolvedCliConnection) => {
    let bootstrap: Bootstrap;
    try {
      bootstrap = await activeConn.client.getJson<Bootstrap>("/api/bootstrap");
      ingestBootstrap(bootstrap);
    } catch (error) {
      if (isAuthError(error)) resetWs();
      return;
    }

    for (const session of sessions.values()) {
      const turn = session.active?.turn;
      if (!turn || turn.settled || turn.isBuffering) continue;
      try {
        const page = await activeConn.client.getJson<ItemsPage>(sessionItemsPath(session.assistantId, session.topicId));
        for (const apr of page.approvals ?? []) approvalsCache.set(apr.id, apr);
        for (const job of page.jobs ?? []) jobsCache.set(job.id, job);
        for (const card of page.cards ?? []) cardsCache.set(card.id, card);

        const jobMap = new Map<string, Job>();
        const jobSteps = new Map<string, JobStep[]>();
        for (const jobId of turn.trackedJobIds()) {
          const tr = await activeConn.client.getJson<JobTranscript>(`/api/jobs/${encodeURIComponent(jobId)}/transcript`).catch(() => undefined);
          if (!tr) continue;
          jobsCache.set(jobId, tr.job);
          jobMap.set(jobId, tr.job);
          jobSteps.set(jobId, tr.steps ?? []);
        }
        turn.catchUp({
          busy: busyByKey.get(convKey(session.assistantId, session.topicId)) ?? false,
          items: page.items ?? [],
          jobs: jobMap,
          jobSteps,
          approvals: [...(bootstrap.approvals ?? []), ...(page.approvals ?? [])],
        });
      } catch (error) {
        if (isAuthError(error)) { resetWs(); return; }
        writeStderr(`[hob acp] catch-up error: ${redact(error instanceof Error ? error.message : String(error))}\n`);
      }
    }
  };

  const ensureWsSubscribed = async (activeConn: ResolvedCliConnection): Promise<void> => {
    const key = `${activeConn.url}\0${activeConn.usedSavedToken ? (readSavedLogin(env)?.token ?? "") : ""}`;
    if (wsUnsubscribe && wsKey !== key) resetWs();
    if (!wsUnsubscribe) {
      wsKey = key;
      wsUnsubscribe = activeConn.client.subscribeEvents({
        onOpen: () => {
          const wasReconnect = wsEverOpened && !wsConnected;
          wsConnected = true;
          wsEverOpened = true;
          if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = undefined; }
          const waiters = wsOpenWaiters;
          wsOpenWaiters = [];
          for (const done of waiters) done();
          if (wasReconnect) void catchUpAllActiveTurns(activeConn);
        },
        onClose: () => {
          wsConnected = false;
          if (!disconnectTimer) {
            disconnectTimer = setTimeout(() => { disconnectTimer = undefined; failAllTurnsOnDisconnect(); }, disconnectTimeoutMs);
            disconnectTimer.unref?.();
          }
        },
        onEvent: handleHobEvent,
      });
    }
    if (wsConnected) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(finish, wsConnectTimeoutMs);
      timer.unref?.();
      wsOpenWaiters.push(finish);
    });
  };

  const handleHobEvent = (event: HobEvent) => {
    if (event.type === "job") jobsCache.set(event.job.id, event.job);
    else if (event.type === "approval") {
      approvalsCache.set(event.approval.id, event.approval);
      if (event.approval.status !== "pending") {
        for (const s of sessions.values()) if (s.pendingTextApproval?.approval.id === event.approval.id) s.pendingTextApproval = undefined;
      }
    } else if (event.type === "card") cardsCache.set(event.card.id, event.card);
    else if (event.type === "app") appsCache.set(event.app.id, event.app);
    else if (event.type === "assistant") {
      busyByKey.set(convKey(event.assistant.id), Boolean(event.assistant.busy));
      const idx = cachedAssistants.findIndex((a) => a.id === event.assistant.id);
      if (idx >= 0) cachedAssistants[idx] = event.assistant;
      else cachedAssistants.push(event.assistant);
    } else if (event.type === "assistant_topic") {
      topicNamesCache.set(event.topic.id, event.topic.name);
      busyByKey.set(convKey(event.topic.assistantId, event.topic.id), Boolean(event.topic.busy));
      for (const s of sessions.values()) {
        if (s.assistantId === event.topic.assistantId && s.topicId === event.topic.id && event.topic.name && event.topic.name !== s.topicName) {
          s.topicName = event.topic.name;
          sendUpdate(s.id, { sessionUpdate: "session_info_update", title: event.topic.name });
        }
      }
    }
    for (const s of sessions.values()) s.active?.turn.handleEvent(event);
  };

  // ---------- ACP 请求处理 ----------

  const handleInitialize = async (params: unknown): Promise<InitializeResponse> => {
    const req = (params && typeof params === "object" ? params : {}) as Partial<InitializeRequest>;
    const caps = (req.clientCapabilities && typeof req.clientCapabilities === "object" ? req.clientCapabilities : {}) as ClientCapabilities;
    clientName = cleanClientName(req.clientInfo);
    supportsElicitationForm = Boolean(caps.elicitation && caps.elicitation.form != null);
    supportsTerminalAuth = caps.auth?.terminal === true;
    const authMethods: AuthMethod[] = supportsTerminalAuth
      ? [{ id: "hob-login", name: "登录 Hob", description: "在终端运行 hob login 登录 Hob 服务器", type: "terminal", args: ["--login"] }]
      : [];
    return {
      protocolVersion: 1,
      agentInfo: { name: "hob", title: "Hob", version: options.version },
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, promptCapabilities: { image: true, embeddedContext: true } },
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
    if (typeof req.cwd !== "string" || !req.cwd.trim()) throw new RpcError(RPC_INVALID_PARAMS, "session/new 缺少有效的 cwd");
    logIgnoredMcpServers(req.mcpServers);
    const { bootstrap } = await fetchBootstrap();
    if (!bootstrap.assistants.length) throw new RpcError(RPC_INTERNAL_ERROR, "Hob 中没有可用的助手");
    const assistant = options.assistant
      ? resolveAssistant(bootstrap.assistants, options.assistant)
      : (bootstrap.assistants.find((a) => a.primary) ?? bootstrap.assistants.find((a) => a.id === "hob") ?? bootstrap.assistants[0]);
    if (!assistant) throw new RpcError(RPC_INVALID_PARAMS, `未找到助手「${options.assistant}」`);
    const session: AcpSession = { id: newAcpSessionId(), cwd: req.cwd.trim(), assistantId: assistant.id, assistant, locked: false, persisted: false };
    sessions.set(session.id, session);
    return { sessionId: session.id, configOptions: buildConfigOptions(session) };
  };

  const restoreSession = async (params: unknown, replay: boolean): Promise<{ configOptions: SessionConfigOption[] }> => {
    const req = (params && typeof params === "object" ? params : {}) as Partial<LoadSessionRequest & ResumeSessionRequest>;
    if (!isValidAcpSessionId(req.sessionId)) throw new RpcError(RPC_INVALID_PARAMS, "会话编号格式无效");
    logIgnoredMcpServers(req.mcpServers);
    const stored = readAcpSession(req.sessionId, env);
    if (!stored) throw new RpcError(RPC_RESOURCE_NOT_FOUND, `找不到会话：${req.sessionId}`);
    const { conn: activeConn, bootstrap } = await fetchBootstrap();
    if (normalizeUrl(stored.url) !== normalizeUrl(activeConn.url)) {
      throw new RpcError(RPC_INVALID_PARAMS, `会话 ${req.sessionId} 属于另一个 Hob 服务器（${stored.url}），当前连接的是 ${activeConn.url}`);
    }
    const assistant = bootstrap.assistants.find((a) => a.id === stored.assistantId);
    if (!assistant) throw new RpcError(RPC_RESOURCE_NOT_FOUND, `助手不存在或已归档：${stored.assistantId}`);
    let topicName: string | undefined;
    if (stored.topicId) {
      const topic = bootstrap.assistantTopics?.find((t) => t.assistantId === assistant.id && t.id === stored.topicId);
      if (!topic) throw new RpcError(RPC_RESOURCE_NOT_FOUND, `话题不存在：${stored.topicId}`);
      topicName = topic.name;
    }
    const session: AcpSession = {
      id: req.sessionId, cwd: typeof req.cwd === "string" && req.cwd.trim() ? req.cwd.trim() : stored.cwd,
      assistantId: assistant.id, assistant, ...(stored.topicId ? { topicId: stored.topicId } : {}),
      ...(topicName ? { topicName } : {}), locked: true, persisted: true,
    };
    sessions.set(session.id, session);
    if (replay) {
      let page: ItemsPage;
      try { page = await activeConn.client.getJson<ItemsPage>(sessionItemsPath(session.assistantId, session.topicId)); }
      catch (error) { return throwIfAuthError(error, activeConn); }
      for (const item of page.items ?? []) {
        if ((item.kind === "user" || item.kind === "assistant") && item.text) {
          sendUpdate(session.id, {
            sessionUpdate: item.kind === "user" ? "user_message_chunk" : "agent_message_chunk",
            messageId: item.id, content: { type: "text", text: item.text },
          });
        }
      }
    }
    return { configOptions: buildConfigOptions(session) };
  };

  const handleSetConfigOption = async (params: unknown): Promise<SetSessionConfigOptionResponse> => {
    const req = (params && typeof params === "object" ? params : {}) as Partial<SetSessionConfigOptionRequest>;
    const session = typeof req.sessionId === "string" ? sessions.get(req.sessionId) : undefined;
    if (!session) throw new RpcError(RPC_RESOURCE_NOT_FOUND, "找不到会话");
    if (req.configId !== "assistant" || typeof req.value !== "string") throw new RpcError(RPC_INVALID_PARAMS, "不支持的配置项或值无效");
    if (session.locked) {
      if (req.value !== session.assistantId) throw new RpcError(RPC_INVALID_PARAMS, "发送过消息后不能更换助手");
      return { configOptions: buildConfigOptions(session) };
    }
    const target = cachedAssistants.find((a) => a.id === req.value);
    if (!target) throw new RpcError(RPC_INVALID_PARAMS, `助手不存在或不可用：${req.value}`);
    session.assistantId = target.id;
    session.assistant = target;
    return { configOptions: buildConfigOptions(session) };
  };

  const fetchApprovalById = async (approvalId: string): Promise<Approval | undefined> => {
    const cached = approvalsCache.get(approvalId);
    if (cached) return cached;
    try { return (await fetchBootstrap()).bootstrap.approvals.find((a) => a.id === approvalId) ?? approvalsCache.get(approvalId); }
    catch { return undefined; }
  };

  const createSessionTurn = (
    session: AcpSession,
    activeConn: ResolvedCliConnection,
    init: { busy: boolean; buffering: boolean; read?: boolean; skipped?: Iterable<string>; jobs?: Iterable<[string, JobTurnState]>; emittedJobs?: Iterable<string> },
    resolve: (result: PromptResponse) => void,
    reject: (error: Error) => void,
  ): AcpTurn => {
    const turn = new AcpTurn({
      id: ++turnSeq, assistantId: session.assistantId, topicId: session.topicId, supportsForm: supportsElicitationForm,
      ...init, settleDelayMs, waitTimeoutMs,
      callbacks: {
        sendUpdate: (update) => sendUpdate(session.id, update),
        sendElicitation: ({ toolCallId, message, requestedSchema }) => {
          const { id, promise } = transport.sendRequest<CreateElicitationResponse>("elicitation/create", {
            sessionId: session.id, ...(toolCallId ? { toolCallId } : {}), mode: "form", message, requestedSchema,
          });
          return { cancel: () => transport.cancelRequest(id), promise };
        },
        submitApproval: async (approvalId, body) => { await activeConn.client.postJson(`/api/approvals/${encodeURIComponent(approvalId)}`, body); },
        onPendingTextApproval: (approval, trackedJobs) => { session.pendingTextApproval = { approval, trackedJobs }; },
        onFinish: (stopReason) => { if (session.active?.turn === turn) session.active = undefined; resolve({ stopReason }); },
        getJob: (jobId) => jobsCache.get(jobId),
        getApproval: (approvalId) => approvalsCache.get(approvalId),
        fetchApproval: fetchApprovalById,
        formatItem: (item) => formatNonTextItemMarkdown(item, {
          baseUrl: activeConn.url, assistantId: session.assistantId, topicId: session.topicId,
          cards: cardsCache, apps: appsCache, topicNames: topicNamesCache,
        }),
        conversationUrl: () => hobConversationUrl(activeConn.url, session.assistantId, session.topicId),
        logError: (msg) => writeStderr(`[hob acp] ${redact(msg)}\n`),
      },
    });
    if (!turn.settled) session.active = { turn, reject };
    return turn;
  };

  const handleSessionPrompt = async (params: unknown): Promise<PromptResponse> => {
    const req = (params && typeof params === "object" ? params : {}) as Partial<PromptRequest>;
    const session = typeof req.sessionId === "string" ? sessions.get(req.sessionId) : undefined;
    if (!session) throw new RpcError(RPC_RESOURCE_NOT_FOUND, "找不到会话");
    if (session.active && !session.active.turn.settled) throw new RpcError(RPC_INVALID_PARAMS, "该会话上一轮尚未结束");

    const parsed = parsePromptBlocks(req.prompt);
    const { conn: activeConn, bootstrap } = await fetchBootstrap();
    await ensureWsSubscribed(activeConn);

    // 1. 非表单模式下，上一轮留有任务提问：这一句直接当答案提交，从 read = true 与上一轮的任务继续
    const pendingText = session.pendingTextApproval;
    if (pendingText && parsed.images.length === 0) {
      session.pendingTextApproval = undefined;
      const cached = approvalsCache.get(pendingText.approval.id);
      if (!cached || cached.status === "pending") {
        let answered = true;
        try {
          await activeConn.client.postJson(`/api/approvals/${encodeURIComponent(pendingText.approval.id)}`, matchTextReplyToApproval(pendingText.approval, parsed.text));
        } catch (error) {
          throwIfAuthError(error, activeConn);
          if ((error as { status?: number })?.status === 409) answered = false;
          else { sendAgentText(session.id, `提交回答失败：${error instanceof Error ? error.message : String(error)}`); return { stopReason: "end_turn" }; }
        }
        if (answered) {
          const jobs = new Map<string, JobTurnState>();
          for (const jobId of pendingText.trackedJobs) {
            const job = bootstrap.jobs.find((j) => j.id === jobId) ?? jobsCache.get(jobId);
            jobs.set(jobId, job && TERMINAL_JOB_STATUSES.has(job.status) ? "finished" : "running");
          }
          const busy = Boolean(busyByKey.get(convKey(session.assistantId, session.topicId)));
          return await new Promise<PromptResponse>((resolve, reject) => {
            createSessionTurn(session, activeConn, { busy, buffering: false, read: true, jobs, emittedJobs: pendingText.trackedJobs }, resolve, reject);
          });
        }
      }
    }

    // 2. 上传图片附件（如有）
    const uploadedPaths: string[] = [];
    for (const img of parsed.images) {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(img.data)], { type: img.mimeType }), img.filename);
      if (!activeConn.client.postForm) throw new RpcError(RPC_INTERNAL_ERROR, "当前客户端不支持上传附件");
      try {
        const res = await activeConn.client.postForm<{ files?: string[]; file?: { path: string } }>(`/api/uploads?assistantId=${encodeURIComponent(session.assistantId)}`, form);
        const path = res.file?.path ?? res.files?.[0];
        if (path) uploadedPaths.push(path);
      } catch (error) {
        throwIfAuthError(error, activeConn);
        sendAgentText(session.id, `上传图片失败：${error instanceof Error ? error.message : String(error)}`);
        return { stopReason: "end_turn" };
      }
    }

    // 3. 记录发送前已有条目
    const existingItemIds = new Set<string>();
    const isCreatingTopic = Boolean(session.assistant.topics && !session.topicId);
    if (!isCreatingTopic) {
      try {
        const history = await activeConn.client.getJson<ItemsPage>(sessionItemsPath(session.assistantId, session.topicId));
        for (const item of history.items ?? []) existingItemIds.add(item.id);
      } catch { /* 忽略历史拉取失败 */ }
    }

    const wasBusy = !isCreatingTopic && Boolean(busyByKey.get(convKey(session.assistantId, session.topicId)));
    const computerId = lookupConnectedComputerId(activeConn.url, env);
    const client: ClientContext = { name: clientName, ...(session.cwd ? { cwd: session.cwd } : {}), ...(computerId ? { computer: computerId } : {}) };

    return await new Promise<PromptResponse>((resolve, reject) => {
      const turn = createSessionTurn(session, activeConn, { busy: wasBusy, buffering: true, skipped: existingItemIds }, resolve, reject);

      const postMessage = async () => {
        const payload = { text: parsed.text, ...(uploadedPaths.length ? { files: uploadedPaths } : {}), client };
        const aid = encodeURIComponent(session.assistantId);
        let sentItem: Item | undefined;
        let createdTopic: AssistantTopicSummary | undefined;
        if (isCreatingTopic) {
          const res = await activeConn.client.postJson<{ topic: AssistantTopicSummary; item?: Item }>(`/api/assistants/${aid}/topics`, payload);
          createdTopic = res.topic;
          sentItem = res.item;
        } else {
          const path = session.topicId ? `/api/assistants/${aid}/topics/${encodeURIComponent(session.topicId)}/messages` : `/api/assistants/${aid}/messages`;
          sentItem = (await activeConn.client.postJson<{ item: Item }>(path, payload)).item;
        }
        if (createdTopic) {
          session.topicId = createdTopic.id;
          session.topicName = createdTopic.name;
          topicNamesCache.set(createdTopic.id, createdTopic.name);
        }
        if (!session.persisted || createdTopic) persistSession(session, activeConn.url);
        if (!session.locked) {
          session.locked = true;
          sendUpdate(session.id, { sessionUpdate: "config_option_update", configOptions: buildConfigOptions(session) });
        }
        if (createdTopic) sendUpdate(session.id, { sessionUpdate: "session_info_update", title: createdTopic.name });
        turn.start(sentItem?.id ?? "", createdTopic?.id);
      };

      void postMessage().catch((error: unknown) => {
        if (turn.settled) return;
        turn.dispose();
        if (session.active?.turn === turn) session.active = undefined;
        if (isAuthError(error)) {
          resetWs();
          reject(new RpcError(RPC_AUTH_REQUIRED, formatAuthRequired(activeConn.url, activeConn.usedSavedToken)));
          return;
        }
        sendAgentText(session.id, redact(error instanceof Error ? error.message : String(error)));
        resolve({ stopReason: "end_turn" });
      });
    });
  };

  const handleSessionCancel = async (params: unknown): Promise<void> => {
    const req = (params && typeof params === "object" ? params : {}) as { sessionId?: unknown };
    const session = typeof req.sessionId === "string" ? sessions.get(req.sessionId) : undefined;
    const turn = session?.active?.turn;
    if (!session || !turn || turn.settled) return;
    turn.cancel();
    const activeConn = resolveConn();
    const aid = encodeURIComponent(session.assistantId);
    const stopPath = session.topicId ? `/api/assistants/${aid}/topics/${encodeURIComponent(session.topicId)}/stop` : `/api/assistants/${aid}/stop`;
    await Promise.allSettled([
      activeConn.client.postJson(stopPath).catch(() => undefined),
      ...turn.runningJobIds().map((jobId) => activeConn.client.postJson(`/api/jobs/${encodeURIComponent(jobId)}/stop`).catch(() => undefined)),
    ]);
    turn.finish("cancelled");
  };

  transport = startRpcTransport({
    input, writeLine: writeStdout, logError: writeStderr, redact,
    handlers: {
      onRequest: async (method, params) => {
        switch (method) {
          case "initialize": return await handleInitialize(params);
          case "session/new": return await handleSessionNew(params);
          case "session/load": return await restoreSession(params, true);
          case "session/resume": return await restoreSession(params, false);
          case "session/set_config_option": return await handleSetConfigOption(params);
          case "session/prompt": return await handleSessionPrompt(params);
          default: throw new RpcError(RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
      },
      onNotification: async (method, params) => {
        if (method === "session/cancel") await handleSessionCancel(params);
      },
      onClose: () => {
        resetWs();
        for (const s of sessions.values()) { s.active?.turn.dispose(); s.active = undefined; }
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
