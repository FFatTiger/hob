// 用户电脑上的 pi 会话（pi --mode rpc 客户端）：对外提供与 pi AgentSession 和 ACP 会话相同的 WorkerSession 接口，
// 供 JobManager 复用状态流转、步骤推导、看门狗、停止和续做，同时把过程按 pi 格式写入会话日志。
import { posix } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AgentSessionEvent, ContextUsage } from "@earendil-works/pi-coding-agent";
import { shownPath } from "../../shared/computers.ts";
import { t } from "../../shared/i18n.ts";
import { redactSensitiveText } from "../../shared/redact.ts";
import type { ApprovalOption } from "../../shared/types.ts";
import { pickAgentChoice, type AgentChoice, type AgentPick } from "./agent-options.ts";
import {
  agentFailureDetail,
  diffText,
  fallbackPromptText,
  OPTION_KEYS,
  stripRemoteFileLinks,
  type OpenCodingAgentSessionOptions,
  type WorkerSession,
} from "./agent-session.ts";
import { CODING_AGENTS_DATA_DIR } from "./computers/coding-agents.ts";
import type { SandboxChild } from "./sandbox/index.ts";
import { textOfContent } from "./transcript.ts";

const ABORT_WAIT_MS = 5_000;
const STATS_WAIT_MS = 500;
const STDERR_TAIL_MAX = 2048;
const ALLOWED_ROLES = new Set(["user", "assistant", "toolResult"]);
const APPROVE_COMMAND = "hob-approve";

const HOB_APPROVE_EXTENSION = `const READ_ONLY = new Set(["read", "grep", "find", "ls"]);

export default function (pi) {
  pi.registerCommand("${APPROVE_COMMAND}", { handler: async () => {} });
  pi.on("tool_call", async (event, ctx) => {
    if (READ_ONLY.has(event.toolName)) return;
    const ok = await ctx.ui.confirm("${APPROVE_COMMAND}", JSON.stringify({ toolName: event.toolName, input: event.input }));
    if (!ok) return { block: true, reason: "用户不允许这一步。" };
  });
}
`;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function attachLfLineReader(stream: NodeJS.ReadableStream, onLine: (line: string) => void, onEnd: () => void): () => void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const emit = (line: string) => {
    onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
      emit(buffer + text.slice(start, nl));
      buffer = "";
      start = nl + 1;
    }
    buffer += text.slice(start);
  };
  const onStreamEnd = () => {
    const tail = buffer + decoder.end();
    buffer = "";
    if (tail.length > 0) emit(tail);
    onEnd();
  };
  stream.on("data", onData);
  stream.once("end", onStreamEnd);
  stream.once("error", onStreamEnd);
  return () => {
    stream.off("data", onData);
    stream.off("end", onStreamEnd);
    stream.off("error", onStreamEnd);
  };
}

interface PiProcess {
  child: SandboxChild;
  stderrTail: () => string;
  childExited: () => boolean;
  exitCode: () => number | null;
  exitSignal: () => NodeJS.Signals | null;
  spawnError: () => Error | undefined;
  gotAnyRecord: () => boolean;
  childClosed: Promise<void>;
  waitForChildExitIfClosed: (error: unknown) => Promise<void>;
  sendCommand: <T = unknown>(type: string, params?: Record<string, unknown>) => Promise<T>;
  sendRaw: (payload: Record<string, unknown>) => void;
  closeStdin: () => void;
  killProcess: () => void;
}

function startPiProcess(
  options: OpenCodingAgentSessionOptions,
  args: readonly string[],
  handlers: {
    onEvent: (record: Record<string, unknown>) => void;
    onExtensionUiRequest: (record: Record<string, unknown>) => void;
    onClosed: () => void;
  },
): PiProcess {
  const { link, command, cwd } = options;
  const child = link.spawn(command.file, args, { cwd, env: command.env, stdin: "pipe" });

  let stderrTail = "";
  let childExited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | undefined;
  let gotAnyRecord = false;
  let closed = false;
  let nextId = 1;

  let resolveChildClosed!: () => void;
  const childClosed = new Promise<void>((resolve) => { resolveChildClosed = resolve; });

  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  const finalize = () => {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) entry.reject(new Error("connection closed"));
    pending.clear();
    handlers.onClosed();
  };

  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_MAX);
  });
  child.once("error", (error: Error) => {
    spawnError = error;
    childExited = true;
    resolveChildClosed();
    finalize();
  });
  child.once("close", (code, signal) => {
    exitCode = code;
    exitSignal = signal;
    childExited = true;
    resolveChildClosed();
    finalize();
  });

  const detachReader = child.stdout
    ? attachLfLineReader(
        child.stdout,
        (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            return;
          }
          const rec = asRecord(parsed);
          if (!rec) return;
          gotAnyRecord = true;

          if (rec.type === "response") {
            const id = typeof rec.id === "string" ? rec.id : "";
            const entry = id ? pending.get(id) : undefined;
            if (!entry) return;
            pending.delete(id);
            if (rec.success === true) {
              entry.resolve(rec.data);
            } else {
              const reason = typeof rec.error === "string" && rec.error ? rec.error : "RPC command failed";
              entry.reject(new Error(reason));
            }
            return;
          }

          if (rec.type === "extension_ui_request") {
            handlers.onExtensionUiRequest(rec);
            return;
          }

          handlers.onEvent(rec);
        },
        finalize,
      )
    : () => {};

  const sendRaw = (payload: Record<string, unknown>) => {
    if (closed || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const sendCommand = <T = unknown>(type: string, params?: Record<string, unknown>): Promise<T> => {
    const id = `req-${nextId++}`;
    return new Promise<T>((resolve, reject) => {
      if (closed) {
        reject(new Error("connection closed"));
        return;
      }
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      sendRaw({ id, type, ...params });
    });
  };

  const closeStdin = () => {
    try {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
    } catch { /* 已关闭 */ }
  };

  const killProcess = () => {
    detachReader();
    closeStdin();
    finalize();
    if (!childExited) {
      try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
      const force = setTimeout(() => {
        if (!childExited) {
          try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
        }
      }, 1500);
      force.unref?.();
    }
  };

  const waitForChildExitIfClosed = async (error: unknown) => {
    if (childExited) return;
    if (error instanceof Error && error.message === "connection closed") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        childClosed,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 500); timer.unref?.(); }),
      ]);
      if (timer) clearTimeout(timer);
    }
  };

  return {
    child,
    stderrTail: () => stderrTail,
    childExited: () => childExited,
    exitCode: () => exitCode,
    exitSignal: () => exitSignal,
    spawnError: () => spawnError,
    gotAnyRecord: () => gotAnyRecord,
    childClosed,
    waitForChildExitIfClosed,
    sendCommand,
    sendRaw,
    closeStdin,
    killProcess,
  };
}

function buildApproveCard(
  agentName: string,
  computerName: string,
  cwd: string,
  toolName: string,
  input: Record<string, unknown>,
): { title: string; detail: string; options: ApprovalOption[] } {
  const title = toolName === "bash"
    ? t("允许 {name} 运行这条命令？", { name: agentName })
    : toolName === "edit" || toolName === "write"
      ? t("允许 {name} 修改这个文件？", { name: agentName })
      : t("允许 {name} 执行这一步？", { name: agentName });

  const detailParts: string[] = [];
  if (toolName === "bash") {
    const cmdText = typeof input.command === "string" ? input.command : "";
    if (cmdText) detailParts.push(`\`\`\`sh\n${cmdText}\n\`\`\``);
  } else if (toolName === "edit") {
    const targetPath = typeof input.path === "string" ? input.path : "";
    if (targetPath) detailParts.push(`\`${shownPath(targetPath)}\``);
    const diffs = Array.isArray(input.edits)
      ? input.edits
          .map(asRecord)
          .filter((item): item is Record<string, unknown> => Boolean(item))
          .map((item) => ({
            oldText: typeof item.oldText === "string" ? item.oldText : "",
            newText: typeof item.newText === "string" ? item.newText : "",
          }))
      : (typeof input.oldText === "string" || typeof input.newText === "string")
        ? [{ oldText: typeof input.oldText === "string" ? input.oldText : "", newText: typeof input.newText === "string" ? input.newText : "" }]
        : [];
    const changes = diffText(diffs);
    if (changes) detailParts.push(changes);
  } else if (toolName === "write") {
    const targetPath = typeof input.path === "string" ? input.path : "";
    if (targetPath) detailParts.push(`\`${shownPath(targetPath)}\``);
    const content = typeof input.content === "string" ? input.content : "";
    const changes = diffText([{ oldText: null, newText: content }]);
    if (changes) detailParts.push(changes);
  } else {
    const targetPath = typeof input.path === "string" ? input.path : "";
    if (toolName) detailParts.push(`\`${toolName}\``);
    if (targetPath) detailParts.push(`\`${shownPath(targetPath)}\``);
    else if (Object.keys(input).length > 0) {
      const preview = JSON.stringify(input, null, 2);
      const clipped = preview.length > 500 ? `${preview.slice(0, 500)}…` : preview;
      detailParts.push(`\`\`\`json\n${clipped}\n\`\`\``);
    }
  }
  detailParts.push(t("在电脑「{computer}」的 `{dir}`", { computer: computerName, dir: shownPath(cwd) }));

  return {
    title,
    detail: detailParts.join("\n\n"),
    options: [
      { key: "A", label: t("允许一次") },
      { key: "B", label: t("允许，同类操作不再询问") },
      { key: "C", label: t("不允许") },
    ],
  };
}

/** 打开一个跑在用户电脑上的 pi 会话（直接用 pi --mode rpc）。 */
export async function openPiAgentSession(options: OpenCodingAgentSessionOptions): Promise<WorkerSession> {
  const { link, command, access, cwd, computer, manager, onSessionId, onPermission } = options;
  const agentName = command.agent.name;
  const agentId = command.agent.id;
  const computerDetails = { computer: { id: computer.id, name: computer.name } };

  const listeners = new Set<(event: AgentSessionEvent) => void>();
  let streaming = false;
  let aborted = false;
  let disposed = false;
  let resumedExisting = false;
  let contextUsage: ContextUsage | undefined;
  let pendingStats: Promise<void> | undefined;
  let fallbackDisplay: { sent: string; display: string } | undefined;

  const approvedTools = new Set<string>();
  const pendingPermissionControllers = new Set<AbortController>();
  const activeTools = new Map<string, { toolName: string; startedAt: number }>();
  const toolDurations = new Map<string, number>();

  let settledWaiter: { resolve: (wasAborted: boolean) => void; reject: (error: Error) => void } | undefined;
  let activePromptDone: Promise<void> | undefined;
  let proc!: PiProcess;

  const emit = (event: unknown) => {
    if (aborted || disposed) return;
    for (const listener of [...listeners]) {
      try { listener(event as AgentSessionEvent); } catch { /* 单监听器异常不影响其余 */ }
    }
  };

  const abortPendingPermissions = () => {
    for (const controller of [...pendingPermissionControllers]) controller.abort();
    pendingPermissionControllers.clear();
  };

  const failureDetail = (target: PiProcess = proc, fallback?: string): string =>
    agentFailureDetail(
      {
        agentName,
        computerName: computer.name,
        lost: target.child.lost,
        stderrTail: target.stderrTail(),
        spawnError: target.spawnError(),
        childExited: target.childExited(),
        exitCode: target.exitCode(),
        exitSignal: target.exitSignal(),
      },
      fallback,
    );

  const sanitizeMessage = (raw: unknown, isEnd: boolean): Record<string, unknown> | undefined => {
    const msg = asRecord(raw);
    const role = typeof msg?.role === "string" ? msg.role : "";
    if (!msg || !ALLOWED_ROLES.has(role)) return undefined;

    const copy: Record<string, unknown> = { ...msg };
    delete copy.usage;

    if (role === "assistant") {
      copy.provider = agentId;
      copy.model = agentId;
      if (Array.isArray(copy.content)) {
        copy.content = copy.content.map((block) => {
          const rec = asRecord(block);
          if (rec?.type === "text" && typeof rec.text === "string") {
            return { ...rec, text: stripRemoteFileLinks(rec.text) };
          }
          return block;
        });
      }
    } else if (role === "toolResult") {
      copy.details = computerDetails;
      const callId = typeof copy.toolCallId === "string" ? copy.toolCallId : "";
      if (isEnd && callId && copy.durationMs === undefined) {
        const dur = toolDurations.get(callId);
        if (dur !== undefined) copy.durationMs = dur;
        toolDurations.delete(callId);
      }
    } else if (role === "user" && fallbackDisplay) {
      const text = textOfContent(copy.content);
      if (text.trim() === fallbackDisplay.sent.trim()) {
        copy.content = [{ type: "text", text: fallbackDisplay.display }];
        if (isEnd) fallbackDisplay = undefined;
      }
    }

    return copy;
  };

  const refreshContextUsage = () => {
    if (aborted || disposed) return;
    const task = proc
      .sendCommand<{ contextUsage?: unknown }>("get_session_stats")
      .then((stats) => {
        const cu = asRecord(stats?.contextUsage);
        if (!cu) return;
        const contextWindow = typeof cu.contextWindow === "number" && Number.isFinite(cu.contextWindow) && cu.contextWindow > 0
          ? cu.contextWindow
          : undefined;
        if (contextWindow === undefined) return;
        const tokens = cu.tokens === null ? null : (typeof cu.tokens === "number" && Number.isFinite(cu.tokens) ? cu.tokens : null);
        const percent = cu.percent === null ? null : (typeof cu.percent === "number" && Number.isFinite(cu.percent) ? cu.percent : null);
        contextUsage = { tokens, contextWindow, percent };
      })
      .catch(() => { /* 取不到就算了，不能影响任务 */ });
    pendingStats = task;
  };

  const handleEvent = (record: Record<string, unknown>) => {
    const type = typeof record.type === "string" ? record.type : "";
    if (!type || type === "message_update" || type === "agent_start") return;

    if (type === "agent_settled") {
      const waiter = settledWaiter;
      settledWaiter = undefined;
      waiter?.resolve(record.aborted === true);
      return;
    }

    if (aborted || disposed) return;

    if (type === "turn_end") {
      refreshContextUsage();
      emit(record);
      return;
    }

    if (type === "compaction_start" || type === "compaction_end") {
      emit(record);
      return;
    }

    if (type === "tool_execution_start") {
      const id = typeof record.toolCallId === "string" ? record.toolCallId : "";
      const toolName = typeof record.toolName === "string" ? record.toolName : "";
      if (id) activeTools.set(id, { toolName, startedAt: Date.now() });
      emit(record);
      return;
    }

    if (type === "tool_execution_update") {
      const partial = asRecord(record.partialResult);
      emit({
        ...record,
        partialResult: { ...(partial ?? { content: [] }), details: computerDetails },
      });
      return;
    }

    if (type === "tool_execution_end") {
      const id = typeof record.toolCallId === "string" ? record.toolCallId : "";
      if (id) {
        activeTools.delete(id);
        if (typeof record.durationMs === "number" && Number.isFinite(record.durationMs)) {
          toolDurations.set(id, record.durationMs);
        }
      }
      const result = asRecord(record.result);
      emit({
        ...record,
        result: { ...(result ?? { content: [] }), details: computerDetails },
      });
      return;
    }

    if (type === "message_start") {
      const message = sanitizeMessage(record.message, false);
      if (!message) return;
      emit({ type: "message_start", message });
      return;
    }

    if (type === "message_end") {
      const message = sanitizeMessage(record.message, true);
      if (!message) return;
      manager.appendMessage(message as never);
      emit({ type: "message_end", message });
    }
  };

  const handleExtensionUiRequest = async (record: Record<string, unknown>) => {
    const id = typeof record.id === "string" ? record.id : "";
    const method = typeof record.method === "string" ? record.method : "";
    if (!id) return;

    if (method === "input" || method === "editor") {
      proc.sendRaw({ type: "extension_ui_response", id, cancelled: true });
      return;
    }

    if (method !== "confirm" && method !== "select") {
      return;
    }

    if (aborted || disposed) {
      proc.sendRaw({ type: "extension_ui_response", id, cancelled: true });
      return;
    }

    const reqTitle = typeof record.title === "string" ? record.title : "";

    let responded = false;
    const respond = (payload: Record<string, unknown>) => {
      if (responded) return;
      responded = true;
      proc.sendRaw(payload);
    };

    const askCard = async (
      card: { title: string; detail: string; options: ApprovalOption[] },
      onChosen: (key: string) => void,
    ) => {
      const controller = new AbortController();
      pendingPermissionControllers.add(controller);
      controller.signal.addEventListener("abort", () => {
        respond({ type: "extension_ui_response", id, cancelled: true });
      }, { once: true });
      try {
        const chosenKey = await onPermission(card, controller.signal);
        if (aborted || disposed || controller.signal.aborted) {
          respond({ type: "extension_ui_response", id, cancelled: true });
          return;
        }
        onChosen(chosenKey);
      } catch {
        respond({ type: "extension_ui_response", id, cancelled: true });
      } finally {
        pendingPermissionControllers.delete(controller);
      }
    };

    if (method === "confirm" && reqTitle === APPROVE_COMMAND) {
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = asRecord(JSON.parse(typeof record.message === "string" ? record.message : "{}"));
      } catch {
        parsed = undefined;
      }
      const toolName = typeof parsed?.toolName === "string" ? parsed.toolName : "";
      const input = asRecord(parsed?.input) ?? {};
      if (toolName && approvedTools.has(toolName)) {
        respond({ type: "extension_ui_response", id, confirmed: true });
        return;
      }

      const card = buildApproveCard(agentName, computer.name, cwd, toolName, input);
      await askCard(card, (chosenKey) => {
        if (chosenKey === "A") {
          respond({ type: "extension_ui_response", id, confirmed: true });
        } else if (chosenKey === "B") {
          if (toolName) approvedTools.add(toolName);
          respond({ type: "extension_ui_response", id, confirmed: true });
        } else {
          respond({ type: "extension_ui_response", id, confirmed: false });
        }
      });
      return;
    }

    // 别的扩展发来的 confirm / select
    if (method === "confirm") {
      const card = {
        title: reqTitle || t("允许 {name} 执行这一步？", { name: agentName }),
        detail: typeof record.message === "string" ? record.message : "",
        options: [
          { key: "A" as const, label: t("允许一次") },
          { key: "B" as const, label: t("不允许") },
        ],
      };
      await askCard(card, (chosenKey) => {
        if (chosenKey === "A") respond({ type: "extension_ui_response", id, confirmed: true });
        else if (chosenKey === "B") respond({ type: "extension_ui_response", id, confirmed: false });
        else respond({ type: "extension_ui_response", id, cancelled: true });
      });
      return;
    }

    // select
    const rawOptions = Array.isArray(record.options)
      ? record.options.filter((item): item is string => typeof item === "string")
      : [];
    const cardOptions: ApprovalOption[] = rawOptions
      .slice(0, OPTION_KEYS.length)
      .map((label, index) => ({ key: OPTION_KEYS[index]!, label }));
    if (!cardOptions.length) {
      respond({ type: "extension_ui_response", id, cancelled: true });
      return;
    }
    const card = {
      title: reqTitle || t("允许 {name} 执行这一步？", { name: agentName }),
      detail: typeof record.message === "string" ? record.message : "",
      options: cardOptions,
    };
    await askCard(card, (chosenKey) => {
      const chosen = cardOptions.find((opt) => opt.key === chosenKey);
      if (chosen) respond({ type: "extension_ui_response", id, value: chosen.label });
      else respond({ type: "extension_ui_response", id, cancelled: true });
    });
  };

  const handleClosed = () => {
    abortPendingPermissions();
    const waiter = settledWaiter;
    settledWaiter = undefined;
    waiter?.reject(new Error("connection closed"));
  };

  // 启动与握手
  const picked: AgentPick = {};
  const extraArgs: string[] = [];
  try {
    if (access === "ask") {
      const dataBase = link.info.data ?? posix.join(link.info.home, ".hob-connect", "data");
      const extPath = posix.join(dataBase, CODING_AGENTS_DATA_DIR, "hob-approve.ts");
      await link.writeFile(extPath, Buffer.from(HOB_APPROVE_EXTENSION, "utf8"));
      extraArgs.push("--extension", extPath);
    }

    const spawnAndGetState = async (args: readonly string[]): Promise<Record<string, unknown> | undefined> => {
      proc = startPiProcess(options, args, {
        onEvent: handleEvent,
        onExtensionUiRequest: (rec) => { void handleExtensionUiRequest(rec); },
        onClosed: handleClosed,
      });
      return asRecord(await proc.sendCommand("get_state"));
    };

    let state: Record<string, unknown> | undefined;
    try {
      state = await spawnAndGetState([...command.args, ...extraArgs]);
    } catch (error) {
      await proc.waitForChildExitIfClosed(error);
      // 没有回应就退出的，多半是项目里有要用户信任的配置：加 --no-approve 再启动一次
      if (!proc.gotAnyRecord() && proc.childExited() && !proc.child.lost && !proc.spawnError()) {
        proc.killProcess();
        state = await spawnAndGetState([...command.args, ...extraArgs, "--no-approve"]);
      } else {
        throw error;
      }
    }

    if (access === "ask") {
      const cmdRes = asRecord(await proc.sendCommand("get_commands"));
      const commands = Array.isArray(cmdRes?.commands) ? cmdRes.commands : [];
      const loaded = commands.some((item) => {
        const name = asRecord(item)?.name;
        return name === APPROVE_COMMAND || (typeof name === "string" && name.startsWith(`${APPROVE_COMMAND}:`));
      });
      if (!loaded) {
        throw new Error(t("{name} 无法切换到需要批准的模式，任务没有开始。可以在「设置 → 电脑」将它的权限改为完全访问。", { name: agentName }));
      }
    }

    const modelsRes = asRecord(await proc.sendCommand("get_available_models"));
    const rawModels = Array.isArray(modelsRes?.models) ? modelsRes.models : [];
    const modelChoices: AgentChoice[] = [];
    const modelByValue = new Map<string, { provider: string; modelId: string }>();
    for (const item of rawModels) {
      const m = asRecord(item);
      const provider = typeof m?.provider === "string" ? m.provider : "";
      const modelId = typeof m?.id === "string" ? m.id : "";
      if (!provider || !modelId) continue;
      const value = `${provider}/${modelId}`;
      const name = typeof m?.name === "string" && m.name ? m.name : value;
      modelChoices.push({ value, name });
      modelByValue.set(value, { provider, modelId });
    }
    if (!modelChoices.length) {
      throw new Error(t("{name} 在电脑「{computer}」上没有可用的模型，请在那台电脑上配置后重试", { name: agentName, computer: computer.name }));
    }

    if (options.resumeSessionId) {
      try {
        const switched = asRecord(await proc.sendCommand("switch_session", { sessionPath: options.resumeSessionId }));
        if (switched?.cancelled === true) {
          resumedExisting = false;
        } else {
          resumedExisting = true;
          state = asRecord(await proc.sendCommand("get_state"));
        }
      } catch (error) {
        if (proc.child.lost || proc.childExited() || proc.spawnError()) throw error;
        resumedExisting = false;
      }
    }

    const sessionId =
      (typeof state?.sessionFile === "string" && state.sessionFile) ||
      (typeof state?.sessionId === "string" && state.sessionId) ||
      "";
    if (!sessionId) {
      throw new Error(t("{name} 没有返回有效的会话编号", { name: agentName }));
    }

    if (options.model) {
      const choice = pickAgentChoice(options.model, modelChoices, "模型", agentName);
      const target = modelByValue.get(choice.value)!;
      await proc.sendCommand("set_model", { provider: target.provider, modelId: target.modelId });
      picked.model = choice;
    }

    if (options.thinking) {
      const levelsRes = asRecord(await proc.sendCommand("get_available_thinking_levels"));
      const rawLevels = Array.isArray(levelsRes?.levels) ? levelsRes.levels : [];
      const levelChoices: AgentChoice[] = rawLevels
        .filter((item): item is string => typeof item === "string" && item.length > 0)
        .map((level) => ({ value: level, name: level }));
      const choice = pickAgentChoice(options.thinking, levelChoices, "思考强度", agentName);
      await proc.sendCommand("set_thinking_level", { level: choice.value });
      picked.thinking = choice;
    }

    onSessionId(sessionId);
  } catch (error) {
    if (proc) {
      await proc.waitForChildExitIfClosed(error);
      const died = proc.child.lost || Boolean(proc.spawnError()) || proc.childExited();
      const detail = died ? failureDetail(proc) : undefined;
      proc.killProcess();
      if (detail) throw new Error(detail);
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(msg.includes(agentName) ? msg : t("{name} 启动失败：{reason}", { name: agentName, reason: redactSensitiveText(msg, undefined, true) }));
  }

  let firstTurn = true;
  const session: WorkerSession = {
    model: undefined,
    picked,
    get isStreaming() {
      return streaming;
    },
    getContextUsage() {
      return contextUsage ? { ...contextUsage } : undefined;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async prompt(text: string, promptOptions?: { images?: unknown[] }) {
      if (aborted || disposed) return;
      streaming = true;
      emit({ type: "agent_start" });

      let resolveDone!: () => void;
      activePromptDone = new Promise<void>((resolve) => { resolveDone = resolve; });

      let settledAborted = false;
      try {
        let piText = text;
        if (firstTurn && !resumedExisting && options.fallbackContext) {
          piText = fallbackPromptText(text, options.fallbackContext);
          fallbackDisplay = { sent: piText, display: text };
        }
        firstTurn = false;

        const waitSettled = new Promise<boolean>((resolve, reject) => {
          settledWaiter = { resolve, reject };
        });
        // 避免未捕获拒绝（例如 disposition === "handled" 之后连接关闭）
        waitSettled.catch(() => {});

        const res = asRecord(await proc.sendCommand("prompt", {
          message: piText,
          ...(promptOptions?.images?.length ? { images: promptOptions.images } : {}),
        }));

        if (res?.disposition === "handled") {
          settledWaiter = undefined;
        } else {
          settledAborted = await waitSettled;
        }

        if (pendingStats && !aborted && !disposed) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            pendingStats,
            new Promise<void>((resolve) => { timer = setTimeout(resolve, STATS_WAIT_MS); timer.unref?.(); }),
          ]);
          if (timer) clearTimeout(timer);
        }
      } catch (error) {
        settledWaiter = undefined;
        await proc.waitForChildExitIfClosed(error);
        for (const [toolCallId, info] of activeTools) {
          const durationMs = Math.max(0, Date.now() - info.startedAt);
          const result = {
            content: aborted ? [{ type: "text" as const, text: "已取消" }] : [],
            details: computerDetails,
          };
          if (!aborted && !disposed) {
            manager.appendMessage({
              role: "toolResult",
              toolCallId,
              toolName: info.toolName,
              content: result.content,
              details: computerDetails,
              isError: true,
              durationMs,
              timestamp: Date.now(),
            } as never);
            emit({ type: "tool_execution_end", toolCallId, toolName: info.toolName, result, isError: true, durationMs });
          }
        }
        activeTools.clear();
        if (!aborted && !disposed) {
          const reason = proc.child.lost || proc.childExited() || proc.spawnError()
            ? failureDetail(proc)
            : t("{name} 执行出错：{reason}", {
                name: agentName,
                reason: redactSensitiveText(error instanceof Error ? error.message : String(error), undefined, true),
              });
          const errMsg = {
            role: "assistant" as const,
            content: [],
            api: "pi-rpc",
            provider: agentId,
            model: agentId,
            stopReason: "error",
            errorMessage: reason,
            timestamp: Date.now(),
          };
          manager.appendMessage(errMsg as never);
          emit({ type: "message_start", message: errMsg });
          emit({ type: "message_end", message: errMsg });
        }
      } finally {
        settledWaiter = undefined;
        fallbackDisplay = undefined;
        streaming = false;
        resolveDone();
        activePromptDone = undefined;
        emit({ type: "agent_settled", aborted: settledAborted });
      }
    },
    async steer(text: string) {
      if (aborted || disposed) throw new Error("会话已结束");
      if (streaming) {
        await proc.sendCommand("steer", { message: text });
        return;
      }
      await session.prompt(text);
    },
    async abort() {
      if (aborted) return;
      aborted = true;
      abortPendingPermissions();
      if (!proc.childExited()) {
        const abortReq = proc.sendCommand("abort").catch(() => {});
        const doneWait = activePromptDone ? Promise.all([activePromptDone, abortReq]) : abortReq;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          proc.childClosed,
          doneWait,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ABORT_WAIT_MS);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      proc.closeStdin();
      proc.killProcess();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      aborted = true;
      abortPendingPermissions();
      proc.killProcess();
    },
  };

  return session;
}
