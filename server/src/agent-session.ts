// 外部编程助手会话（ACP v1 客户端）：对外提供与 pi AgentSession 相同的最小接口，
// 供 JobManager 复用状态流转、步骤推导、看门狗、停止和续做，同时把过程按 pi 格式写入会话日志。
import { readFileSync } from "node:fs";
import type { AgentSession, AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { shownPath, type CodingAgentAccess } from "../../shared/computers.ts";
import { t } from "../../shared/i18n.ts";
import { redactSensitiveText } from "../../shared/redact.ts";
import type { ApprovalOption, JobStep } from "../../shared/types.ts";
import { pickAgentChoice, type AgentChoice, type AgentPick } from "./agent-options.ts";
import { RPC_AUTH_REQUIRED, RpcError, startRpcTransport, type RpcTransport } from "./cli-acp-rpc.ts";
import type { CodingAgentCommand } from "./computers/coding-agents.ts";
import type { ComputerLink } from "./computers/hub.ts";
import type { SandboxChild } from "./sandbox/index.ts";
import { JOB_NOTE_TYPE } from "./transcript.ts";

/** JobManager.workers 使用的会话最小接口，pi AgentSession 和外部 ACP 会话共同满足。 */
export type WorkerSession = Pick<
  AgentSession,
  "prompt" | "abort" | "subscribe" | "isStreaming" | "getContextUsage" | "dispose" | "model"
> & {
  steer(text: string): Promise<unknown>;
  /** 编程助手的会话：按用户的要求换成了哪个模型、哪一档 */
  picked?: AgentPick;
};

/** 交给外部编程助手的第一句话末尾附带的说明（原文照抄）。 */
export const AGENT_BACKGROUND_NOTE =
  "你在后台做这件事，用户不在旁边，看不到你的过程，只会看到你最后写的那段话。做完后写清楚：做了什么、改了哪些文件、怎么确认是对的。没有做成，或者有要用户决定的事，也写在最后那段话里。";

const CANCEL_WAIT_MS = 5_000;
const STDERR_TAIL_MAX = 2048;
export const OPTION_KEYS: readonly ApprovalOption["key"][] = ["A", "B", "C", "D"];

/** 指向那台电脑上文件的链接在 Hob 里打不开，只留文件名 */
export function stripRemoteFileLinks(text: string): string {
  return text.replace(/!?\[([^\]\n]+)\]\((?:file:\/\/)?\/[^)\n]*\)/g, "$1");
}

/** 续做找不到旧会话、改开新会话时，给第一句话补带的说明 */
export function fallbackPromptText(
  text: string,
  fallbackContext: NonNullable<OpenCodingAgentSessionOptions["fallbackContext"]>,
): string {
  return [
    `原始任务说明：\n${fallbackContext.instruction}`,
    fallbackContext.previousSummary ? `上一轮的结果：\n${fallbackContext.previousSummary}` : "",
    `新的补充：\n${text}`,
    AGENT_BACKGROUND_NOTE,
  ].filter(Boolean).join("\n\n");
}

export function agentFailureDetail(
  state: {
    agentName: string;
    computerName: string;
    lost?: boolean;
    stderrTail: string;
    spawnError?: Error;
    childExited: boolean;
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
  },
  fallback?: string,
): string {
  if (state.lost) return t("电脑「{computer}」断开了连接", { computer: state.computerName });
  const cleanStderr = redactSensitiveText(state.stderrTail.trim(), undefined, true);
  if (state.spawnError) {
    const base = t("{name} 启动失败：{reason}", { name: state.agentName, reason: redactSensitiveText(state.spawnError.message, undefined, true) });
    return cleanStderr ? `${base}\n${cleanStderr}` : base;
  }
  if (state.childExited) {
    const why = state.exitCode ?? state.exitSignal ?? "?";
    const base = t("{name} 意外退出（{code}）", { name: state.agentName, code: String(why) });
    return cleanStderr ? `${base}\n${cleanStderr}` : base;
  }
  return fallback ?? t("{name} 出错", { name: state.agentName });
}

let cachedVersion: string | undefined;
function hobVersion(): string {
  if (!cachedVersion) {
    try {
      const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
      cachedVersion = typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0";
    } catch {
      cachedVersion = "0.0.0";
    }
  }
  return cachedVersion;
}

export interface AgentPermissionCardInput {
  title: string;
  detail: string;
  options: ApprovalOption[];
}

export interface OpenCodingAgentSessionOptions {
  link: ComputerLink;
  command: CodingAgentCommand;
  /** 该编程助手在这台电脑上配置的权限（决定开会话后设哪个 ACP 模式） */
  access: CodingAgentAccess;
  /** 那台电脑上的项目目录（不含「电脑 id:」前缀） */
  cwd: string;
  computer: { id: string; name: string };
  manager: SessionManager;
  /** 用户指定的模型和思考强度，写成他说的或它认的都行；没有就用它自己的设置 */
  model?: string;
  thinking?: string;
  /** 续做时传入上一轮保存的会话编号 */
  resumeSessionId?: string;
  /** session/resume 找不到会话时，开新会话补带的上下文 */
  fallbackContext?: { instruction: string; previousSummary?: string };
  onSessionId: (sessionId: string) => void;
  /** 过程里记下系统说明时推给前端（例如不允许完全访问时退回询问模式） */
  onNote?: (step: JobStep) => void;
  /** 收到 session/request_permission 时交给用户确认，返回用户点的选项 key；空串或非选项视为取消 */
  onPermission: (card: AgentPermissionCardInput, signal: AbortSignal) => Promise<string>;
}

interface AcpDiffItem {
  path?: string;
  oldText?: string | null;
  newText?: string;
}

interface AcpLocation {
  path?: string;
  line?: number | null;
}

interface ToolCallState {
  id: string;
  name?: string;
  title: string;
  kind: string;
  status: string;
  rawInput: unknown;
  rawOutput: unknown;
  locations: AcpLocation[];
  content: unknown[];
  diffs: AcpDiffItem[];
  started: boolean;
  ended: boolean;
  startedAt: number;
  mappedName: string;
  mappedArgs: Record<string, unknown>;
  /** 命令的输出，一段段接上 */
  terminal: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function hasNonEmptyRawInput(rawInput: unknown): boolean {
  if (rawInput === undefined || rawInput === null) return false;
  if (typeof rawInput === "string") return rawInput.trim().length > 0;
  if (Array.isArray(rawInput)) return rawInput.length > 0;
  if (typeof rawInput === "object") return Object.keys(rawInput as Record<string, unknown>).length > 0;
  return true;
}

function extractDiffs(content: unknown[]): AcpDiffItem[] {
  const diffs: AcpDiffItem[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (rec?.type === "diff") {
      diffs.push({
        ...(typeof rec.path === "string" ? { path: rec.path } : {}),
        ...(typeof rec.oldText === "string" || rec.oldText === null ? { oldText: rec.oldText } : {}),
        ...(typeof rec.newText === "string" ? { newText: rec.newText } : {}),
      });
    }
  }
  return diffs;
}

function extractPath(tc: ToolCallState): string {
  const locPath = tc.locations.find((loc) => typeof loc.path === "string" && loc.path)?.path;
  if (locPath) return locPath;
  const diffPath = tc.diffs.find((diff) => typeof diff.path === "string" && diff.path)?.path;
  if (diffPath) return diffPath;
  const raw = asRecord(tc.rawInput);
  // 后面几个是 Antigravity CLI 的写法，下面取命令、内容时也认
  for (const key of ["path", "file_path", "filePath", "target_file", "filename", "Path", "AbsolutePath", "TargetFile"]) {
    if (typeof raw?.[key] === "string" && raw[key]) return raw[key] as string;
  }
  return "";
}

function extractCommand(rawInput: unknown, fallback: string): string {
  const raw = asRecord(rawInput);
  // Codex 的命令外面包着一层 /bin/bash -lc '…'，标题里是去掉这一层的原文
  if (typeof raw?.command === "string" && fallback && /^\S*\b(?:ba|z)?sh -l?c /.test(raw.command)) return fallback;
  if (typeof raw?.command === "string" && raw.command.trim()) return raw.command;
  if (Array.isArray(raw?.command) && raw.command.length) return raw.command.map(String).join(" ");
  for (const other of [raw?.cmd, raw?.CommandLine]) if (typeof other === "string" && other.trim()) return other;
  if (typeof rawInput === "string" && rawInput.trim()) return rawInput;
  return fallback;
}

function mapTool(tc: ToolCallState): { name: string; args: Record<string, unknown> } {
  const raw = asRecord(tc.rawInput);
  const path = extractPath(tc);
  switch (tc.kind) {
    case "execute":
      return { name: "bash", args: { command: extractCommand(tc.rawInput, tc.title) } };
    case "read":
      return {
        name: "read",
        args: {
          path: path || tc.title,
          ...(typeof raw?.offset === "number" ? { offset: raw.offset } : {}),
          ...(typeof raw?.limit === "number" ? { limit: raw.limit } : {}),
        },
      };
    case "edit": {
      if (tc.diffs.length) {
        const allNew = tc.diffs.every((d) => !d.oldText);
        if (allNew) {
          return {
            name: "write",
            args: { path: path || tc.title, content: tc.diffs.map((d) => d.newText ?? "").join("\n") },
          };
        }
        return {
          name: "edit",
          args: {
            path: path || tc.title,
            edits: tc.diffs.map((d) => ({ oldText: d.oldText ?? "", newText: d.newText ?? "" })),
          },
        };
      }
      if (raw && (typeof raw.old_string === "string" || typeof raw.new_string === "string")) {
        const oldText = typeof raw.old_string === "string" ? raw.old_string : "";
        const newText = typeof raw.new_string === "string" ? raw.new_string : "";
        if (!oldText) return { name: "write", args: { path: path || tc.title, content: newText } };
        return { name: "edit", args: { path: path || tc.title, edits: [{ oldText, newText }] } };
      }
      if (raw && typeof raw.content === "string") {
        return { name: "write", args: { path: path || tc.title, content: raw.content } };
      }
      if (raw && Array.isArray(raw.edits)) {
        return { name: "edit", args: { path: path || tc.title, edits: raw.edits } };
      }
      return { name: "edit", args: { path: path || tc.title, edits: [] } };
    }
    case "search": {
      const pattern =
        (typeof raw?.pattern === "string" && raw.pattern) ||
        (typeof raw?.query === "string" && raw.query) ||
        (typeof raw?.glob === "string" && raw.glob) ||
        (typeof raw?.Query === "string" && raw.Query) ||
        (typeof raw?.Pattern === "string" && raw.Pattern) ||
        tc.title;
      return { name: "grep", args: { pattern, ...(path ? { path } : {}) } };
    }
    case "fetch": {
      const url =
        (typeof raw?.url === "string" && raw.url) ||
        (typeof raw?.uri === "string" && raw.uri) ||
        (typeof raw?.Url === "string" && raw.Url) ||
        tc.title;
      return { name: "web_fetch", args: { url } };
    }
    default: {
      const name = tc.name || tc.title || tc.kind || "tool";
      const args = raw ? { ...raw } : tc.rawInput !== undefined && tc.rawInput !== null ? { input: tc.rawInput } : {};
      return { name, args };
    }
  }
}

function terminalChunk(raw: Record<string, unknown>): string {
  const data = asRecord(asRecord(raw._meta)?.terminal_output)?.data;
  return typeof data === "string" ? data : "";
}

function extractToolOutput(tc: ToolCallState): string {
  if (tc.terminal) return tc.terminal;
  const parts: string[] = [];
  for (const item of tc.content) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (rec.type === "content") {
      const inner = asRecord(rec.content);
      if (inner?.type === "text" && typeof inner.text === "string" && inner.text) {
        parts.push(inner.text);
      }
    } else if (rec.type === "text" && typeof rec.text === "string" && rec.text) {
      parts.push(rec.text);
    }
  }
  // 适配器给文件内容包了一层 ```，那是给渲染 Markdown 的客户端看的
  if (parts.length) return parts.map((part) => /^(`{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/.exec(part)?.[2] ?? part).join("\n");
  if (typeof tc.rawOutput === "string") return tc.rawOutput;
  const out = asRecord(tc.rawOutput);
  if (out) {
    const lines = [out.stdout, out.output, out.text, out.combinedOutput ?? out.combined_output, out.stderr]
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    if (lines.length) return lines.join("\n");
  }
  return "";
}

/** 会话选项里某一类（model、thought_level、mode）的那一项，选项可能分了组 */
function configOption(options: unknown, category: string): { id: string; choices: AgentChoice[] } | undefined {
  const found = (Array.isArray(options) ? options : []).map(asRecord).find((item) => item?.type === "select" && item.category === category);
  if (typeof found?.id !== "string" || !Array.isArray(found.options)) return undefined;
  const choices = found.options.flatMap((item) => { const group = asRecord(item)?.options; return Array.isArray(group) ? group : [item]; }).map(asRecord)
    .flatMap((item) => (typeof item?.value === "string" ? [{ value: item.value, name: typeof item.name === "string" && item.name ? item.name : item.value }] : []));
  return { id: found.id, choices };
}

const DIFF_LINES = 60;

/** 批准卡上给用户看的改动：两头没变的行只当上下文；太长只给开头 */
export function diffText(diffs: readonly AcpDiffItem[]): string {
  const split = (text?: string | null) => (text ? text.replace(/\n$/, "").split("\n") : []);
  const lines = diffs.flatMap((diff) => {
    const before = split(diff.oldText), after = split(diff.newText);
    let head = 0, tail = 0;
    while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
    while (tail < Math.min(before.length, after.length) - head && before.at(-1 - tail) === after.at(-1 - tail)) tail += 1;
    return [
      ...before.slice(Math.max(0, head - 3), head).map((line) => `  ${line}`),
      ...before.slice(head, before.length - tail).map((line) => `- ${line}`),
      ...after.slice(head, after.length - tail).map((line) => `+ ${line}`),
      ...after.slice(after.length - tail).slice(0, 3).map((line) => `  ${line}`),
    ];
  });
  if (!lines.length) return "";
  const shown = lines.length > DIFF_LINES ? [...lines.slice(0, DIFF_LINES), `… (+${lines.length - DIFF_LINES})`] : lines;
  const fence = "`".repeat(Math.max(3, ...[...shown.join("\n").matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}diff\n${shown.join("\n")}\n${fence}`;
}

function permissionOptionLabel(kind: string, fallbackName: string): string {
  switch (kind) {
    case "allow_once": return t("允许一次");
    case "allow_always": return t("允许，同类操作不再询问");
    case "reject_once": return t("不允许");
    case "reject_always": return t("不允许，同类操作不再询问");
    default: return fallbackName || kind;
  }
}

function isAuthError(error: unknown): boolean {
  if (error instanceof RpcError && error.code === RPC_AUTH_REQUIRED) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /\bauth_required\b/i.test(msg);
}

/** 打开一个讲 ACP 的编程助手会话，它跑在用户的电脑上。 */
export async function openCodingAgentSession(options: OpenCodingAgentSessionOptions): Promise<WorkerSession> {
  const { link, command, access, cwd, computer, manager, onSessionId, onNote, onPermission } = options;
  const agentName = command.agent.name;
  const agentId = command.agent.id;

  const child: SandboxChild = link.spawn(command.file, [...command.args, ...(access === "full" ? command.agent.fullArgs ?? [] : [])], {
    cwd,
    env: command.env,
    stdin: "pipe",
  });

  let stderrTail = "";
  let childExited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | undefined;
  let resolveChildClosed!: () => void;
  const childClosed = new Promise<void>((resolve) => { resolveChildClosed = resolve; });

  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_MAX);
  });
  child.once("error", (error: Error) => {
    spawnError = error;
    childExited = true;
    resolveChildClosed();
  });
  child.once("close", (code, signal) => {
    exitCode = code;
    exitSignal = signal;
    childExited = true;
    resolveChildClosed();
  });

  const waitForChildExitIfClosed = async (error: unknown) => {
    if (childExited || aborted) return;
    if (error instanceof Error && error.message === "connection closed") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        childClosed,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 500); timer.unref?.(); }),
      ]);
      if (timer) clearTimeout(timer);
    }
  };

  const authMessage = () => t("{name} 在电脑「{computer}」上没有登录，请在那台电脑上登录后重试", { name: agentName, computer: computer.name });

  const failureDetail = (fallback?: string): string =>
    agentFailureDetail({ agentName, computerName: computer.name, lost: child.lost, stderrTail, spawnError, childExited, exitCode, exitSignal }, fallback);

  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const emit = (event: unknown) => {
    for (const listener of [...listeners]) {
      try { listener(event as AgentSessionEvent); } catch { /* 单监听器异常不影响其余 */ }
    }
  };

  let sessionId = "";
  let resumedExisting = false;
  let streaming = false;
  let aborted = false;
  let disposed = false;
  const pendingSteers: string[] = [];
  let contextUsage: { tokens: number; contextWindow: number; percent: number } | undefined;

  // 当前轮次缓冲
  let thoughtBuf = "";
  let textBuf = "";
  const toolCalls = new Map<string, ToolCallState>();
  const pendingPermissionControllers = new Set<AbortController>();
  let activePromptDone: Promise<void> | undefined;

  const appendAndEmitAssistant = (
    blocks: Record<string, unknown>[],
    stopReason: string,
    errorMessage?: string,
  ) => {
    if (!blocks.length && !errorMessage) return;
    const message = {
      role: "assistant" as const,
      content: blocks,
      api: "acp",
      provider: agentId,
      model: agentId,
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      timestamp: Date.now(),
    };
    manager.appendMessage(message as never);
    emit({ type: "message_start", message });
    emit({ type: "message_end", message });
  };

  const takeBufferedBlocks = (): Record<string, unknown>[] => {
    const blocks: Record<string, unknown>[] = [];
    if (thoughtBuf.trim()) blocks.push({ type: "thinking", thinking: thoughtBuf });
    // 指向那台电脑上文件的链接在 Hob 里打不开，只留文件名
    if (textBuf.trim()) blocks.push({ type: "text", text: stripRemoteFileLinks(textBuf) });
    thoughtBuf = "";
    textBuf = "";
    return blocks;
  };

  const ensureToolStarted = (tc: ToolCallState) => {
    if (tc.started) return;
    tc.started = true;
    tc.startedAt = Date.now();
    const mapped = mapTool(tc);
    tc.mappedName = mapped.name;
    tc.mappedArgs = mapped.args;

    const blocks = takeBufferedBlocks();
    blocks.push({
      type: "toolCall",
      id: tc.id,
      name: tc.mappedName,
      arguments: tc.mappedArgs,
    });
    appendAndEmitAssistant(blocks, "toolUse");
    emit({
      type: "tool_execution_start",
      toolCallId: tc.id,
      toolName: tc.mappedName,
      args: tc.mappedArgs,
    });
  };

  const finishTool = (tc: ToolCallState, isError: boolean, overrideOutput?: string) => {
    if (tc.ended) return;
    ensureToolStarted(tc);
    tc.ended = true;
    const output = overrideOutput ?? extractToolOutput(tc);
    const durationMs = Math.max(0, Date.now() - tc.startedAt);
    const details = { computer: { id: computer.id, name: computer.name } };
    const result = {
      content: output ? [{ type: "text" as const, text: output }] : [],
      details,
    };
    const toolResultMessage = {
      role: "toolResult" as const,
      toolCallId: tc.id,
      toolName: tc.mappedName,
      content: result.content,
      details,
      isError,
      durationMs,
      timestamp: Date.now(),
    };
    manager.appendMessage(toolResultMessage as never);
    emit({
      type: "tool_execution_end",
      toolCallId: tc.id,
      toolName: tc.mappedName,
      result,
      isError,
      durationMs,
    });
  };

  const upsertToolCall = (raw: Record<string, unknown>): ToolCallState | undefined => {
    const id = typeof raw.toolCallId === "string" ? raw.toolCallId : "";
    if (!id) return undefined;
    let tc = toolCalls.get(id);
    if (!tc) {
      tc = {
        id,
        title: typeof raw.title === "string" ? raw.title : "",
        kind: typeof raw.kind === "string" ? raw.kind : "other",
        status: typeof raw.status === "string" ? raw.status : "pending",
        rawInput: undefined,
        rawOutput: undefined,
        locations: [],
        content: [],
        diffs: [],
        terminal: "",
        started: false,
        ended: false,
        startedAt: Date.now(),
        mappedName: "",
        mappedArgs: {},
      };
      toolCalls.set(id, tc);
    }
    if (typeof raw.name === "string" && raw.name) tc.name = raw.name;
    if (typeof raw.title === "string" && raw.title) tc.title = raw.title;
    if (typeof raw.kind === "string" && raw.kind) tc.kind = raw.kind;
    if (typeof raw.status === "string" && raw.status) tc.status = raw.status;
    if (raw.rawInput !== undefined && raw.rawInput !== null) tc.rawInput = raw.rawInput;
    if (raw.rawOutput !== undefined && raw.rawOutput !== null) tc.rawOutput = raw.rawOutput;
    tc.terminal += terminalChunk(raw);
    if (Array.isArray(raw.locations)) {
      tc.locations = raw.locations
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => Boolean(item))
        .map((item) => ({
          ...(typeof item.path === "string" ? { path: item.path } : {}),
          ...(typeof item.line === "number" ? { line: item.line } : {}),
        }));
    }
    if (Array.isArray(raw.content)) {
      tc.content = raw.content;
      const diffs = extractDiffs(raw.content);
      if (diffs.length) tc.diffs = diffs;
    }
    return tc;
  };

  const handleSessionUpdate = (params: unknown) => {
    const rec = asRecord(params);
    const update = asRecord(rec?.update);
    if (!update) return;
    const kind = update.sessionUpdate;

    if (kind === "agent_message_chunk") {
      const content = asRecord(update.content);
      if (content?.type === "text" && typeof content.text === "string") {
        textBuf += content.text;
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const content = asRecord(update.content);
      if (content?.type === "text" && typeof content.text === "string") {
        thoughtBuf += content.text;
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const tc = upsertToolCall(update);
      if (!tc) return;
      const terminal = tc.status === "completed" || tc.status === "failed";
      const readyToStart =
        hasNonEmptyRawInput(tc.rawInput) ||
        tc.diffs.length > 0 ||
        tc.status === "in_progress" ||
        terminal;

      if (terminal) {
        finishTool(tc, tc.status === "failed");
        return;
      }
      if (readyToStart) {
        ensureToolStarted(tc);
        if (terminalChunk(update)) {
          emit({
            type: "tool_execution_update",
            toolCallId: tc.id,
            toolName: tc.mappedName,
            args: tc.mappedArgs,
            partialResult: {
              content: [{ type: "text" as const, text: tc.terminal }],
              details: { computer: { id: computer.id, name: computer.name } },
            },
          });
        }
      }
      return;
    }

    if (kind === "usage_update") {
      const used = typeof update.used === "number" && Number.isFinite(update.used) ? update.used : undefined;
      const size = typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0 ? update.size : undefined;
      if (used !== undefined && size !== undefined) {
        contextUsage = {
          tokens: used,
          contextWindow: size,
          percent: Math.max(0, Math.min(100, (used / size) * 100)),
        };
      }
    }
  };

  const handlePermissionRequest = async (params: unknown): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }> => {
    if (aborted || disposed) return { outcome: { outcome: "cancelled" } };
    const rec = asRecord(params);
    const toolRaw = asRecord(rec?.toolCall);
    const tc = toolRaw ? upsertToolCall(toolRaw) : undefined;
    if (tc) ensureToolStarted(tc);

    const rawOptions = Array.isArray(rec?.options) ? rec.options : [];
    const optionsList: ApprovalOption[] = [];
    const keyToOptionId = new Map<string, string>();
    for (const item of rawOptions) {
      if (optionsList.length >= OPTION_KEYS.length) break;
      const opt = asRecord(item);
      const optionId = typeof opt?.optionId === "string" ? opt.optionId : "";
      if (!optionId) continue;
      const optKind = typeof opt?.kind === "string" ? opt.kind : "";
      const optName = typeof opt?.name === "string" ? opt.name : optionId;
      const key = OPTION_KEYS[optionsList.length]!;
      optionsList.push({ key, label: permissionOptionLabel(optKind, optName) });
      keyToOptionId.set(key, optionId);
    }

    if (!optionsList.length) return { outcome: { outcome: "cancelled" } };

    const kind = tc?.kind ?? "other";
    const title = kind === "execute"
      ? t("允许 {name} 运行这条命令？", { name: agentName })
      : kind === "edit"
        ? t("允许 {name} 修改这个文件？", { name: agentName })
        : t("允许 {name} 执行这一步？", { name: agentName });

    const detailParts: string[] = [];
    if (kind === "execute") {
      const cmdText = tc ? extractCommand(tc.rawInput, tc.title) : "";
      if (cmdText) detailParts.push(`\`\`\`sh\n${cmdText}\n\`\`\``);
    } else {
      const targetPath = tc ? extractPath(tc) : "";
      if (targetPath) detailParts.push(`\`${shownPath(targetPath)}\``);
      const changes = tc ? diffText(tc.diffs) : "";
      if (changes) detailParts.push(changes);
      else if (tc?.title && tc.title !== targetPath) detailParts.push(tc.title);
    }
    detailParts.push(t("在电脑「{computer}」的 `{dir}`", { computer: computer.name, dir: shownPath(cwd) }));

    const controller = new AbortController();
    pendingPermissionControllers.add(controller);
    try {
      const chosenKey = await onPermission({ title, detail: detailParts.join("\n\n"), options: optionsList }, controller.signal);
      if (aborted || disposed || controller.signal.aborted) {
        return { outcome: { outcome: "cancelled" } };
      }
      const optionId = keyToOptionId.get(chosenKey);
      if (!optionId) return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "selected", optionId } };
    } catch {
      return { outcome: { outcome: "cancelled" } };
    } finally {
      pendingPermissionControllers.delete(controller);
    }
  };

  let transport: RpcTransport;
  const abortPendingPermissions = () => {
    for (const controller of [...pendingPermissionControllers]) controller.abort();
    pendingPermissionControllers.clear();
  };

  transport = startRpcTransport({
    input: child.stdout!,
    writeLine: (line) => {
      if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
      child.stdin.write(line);
    },
    logError: () => {},
    redact: (text) => redactSensitiveText(text, undefined, true),
    handlers: {
      onNotification: (method, params) => {
        if (method === "session/update") handleSessionUpdate(params);
      },
      onRequest: async (method, params) => {
        if (method === "session/request_permission") {
          return await handlePermissionRequest(params);
        }
        throw new RpcError(-32601, `Method not supported: ${method}`);
      },
      onClose: () => {
        abortPendingPermissions();
      },
    },
  });

  const killProcess = () => {
    abortPendingPermissions();
    transport.close();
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

  // 握手：initialize + session/new 或 session/resume，再按权限和用户的要求设模式、模型、思考强度
  const picked: AgentPick = {};
  try {
    const initResult = await transport.sendRequest<Record<string, unknown>>("initialize", {
      protocolVersion: 1,
      // 两个适配器都认的扩展：命令的输出原样从 _meta 发来。不声明的话 Codex 的输出收不到，Claude 会拿说明文字占输出的位置
      clientCapabilities: { _meta: { terminal_output: true } },
      clientInfo: { name: "hob", title: "Hob", version: hobVersion() },
    }).promise;

    const caps = asRecord(initResult?.agentCapabilities);
    const sessionCaps = asRecord(caps?.sessionCapabilities);
    const canResume = Boolean(sessionCaps?.resume && options.resumeSessionId);
    let sessionSetupResult: Record<string, unknown> | undefined;

    if (canResume && options.resumeSessionId) {
      try {
        const resumed = await transport.sendRequest<Record<string, unknown>>("session/resume", {
          sessionId: options.resumeSessionId,
          cwd,
          mcpServers: [],
        }).promise;
        sessionId = options.resumeSessionId;
        resumedExisting = true;
        sessionSetupResult = asRecord(resumed);
      } catch (error) {
        if (isAuthError(error)) {
          throw new Error(authMessage());
        }
        // 对方找不到旧会话（或不支持恢复）：改开新会话，第一条补带上下文
        resumedExisting = false;
      }
    }

    if (!sessionId) {
      const created = await transport.sendRequest<Record<string, unknown>>("session/new", {
        cwd,
        mcpServers: [],
      }).promise;
      if (typeof created?.sessionId !== "string" || !created.sessionId) {
        throw new Error(t("{name} 没有返回有效的会话编号", { name: agentName }));
      }
      sessionId = created.sessionId;
      sessionSetupResult = asRecord(created);
      onSessionId(sessionId);
    }

    // 按权限设一次模式；完全访问用不了时不自动同意，退回询问模式并在任务过程里留一行说明
    const modesState = asRecord(sessionSetupResult?.modes);
    const availableModes = Array.isArray(modesState?.availableModes)
      ? new Set(
          modesState.availableModes
            .map((item) => asRecord(item)?.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        )
      : undefined;
    let configOptions: unknown = sessionSetupResult?.configOptions;
    // 对方回的是改完以后的全部选项：换了模型，能选的思考强度可能跟着变
    const setOption = async (configId: string, value: string) => {
      const result = asRecord(await transport.sendRequest("session/set_config_option", { sessionId, configId, value }).promise);
      if (Array.isArray(result?.configOptions)) configOptions = result.configOptions;
    };
    // 规范让先用会话选项，session/set_mode 以后会去掉；只报了 modes 的照旧用它
    const setMode = async (modeId: string): Promise<boolean> => {
      const option = configOption(configOptions, "mode");
      const listed = option?.choices.some(({ value }) => value === modeId);
      if (!listed && !availableModes?.has(modeId)) return false;
      try {
        if (listed) await setOption(option!.id, modeId);
        else await transport.sendRequest("session/set_mode", { sessionId, modeId }).promise;
        return true;
      } catch (error) {
        if (isAuthError(error) || child.lost || childExited || spawnError) throw error;
        return false;
      }
    };
    const { full, ask } = command.agent.modes ?? {};
    if (access === "full" && full && !(await setMode(full))) {
      if (ask) await setMode(ask);
      const text = t("这台电脑上的 {name} 不允许完全访问，需要批准的步骤会询问你。", { name: agentName });
      const entryId = manager.appendCustomEntry(JOB_NOTE_TYPE, { text });
      const at = manager.getEntry(entryId)?.timestamp ?? new Date().toISOString();
      onNote?.({ id: `n${entryId}`, kind: "text", at, from: "hob", text });
    } else if (access === "ask" && !(ask && await setMode(ask))) {
      // 切不过去就按那台电脑自己的设置跑，可能根本不问：宁可不开始
      throw new Error(t("{name} 无法切换到需要批准的模式，任务没有开始。可以在「设置 → 电脑」将它的权限改为完全访问。", { name: agentName }));
    }
    const pick = async (category: string, what: "模型" | "思考强度", wanted: string | undefined): Promise<AgentChoice | undefined> => {
      if (!wanted) return undefined;
      const option = configOption(configOptions, category);
      const choice = pickAgentChoice(wanted, option?.choices ?? [], what, agentName);
      await setOption(option!.id, choice.value);
      return choice;
    };
    picked.model = await pick("model", "模型", options.model);
    picked.thinking = await pick("thought_level", "思考强度", options.thinking);
  } catch (error) {
    await waitForChildExitIfClosed(error);
    killProcess();
    if (isAuthError(error)) throw new Error(authMessage());
    if (child.lost || spawnError || childExited) throw new Error(failureDetail());
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(msg.includes(agentName) ? msg : t("{name} 启动失败：{reason}", { name: agentName, reason: redactSensitiveText(msg, undefined, true) }));
  }

  const formatStopError = (stopReason: string): string => {
    switch (stopReason) {
      case "auth_required": return authMessage();
      case "refusal": return t("{name} 拒绝继续执行该请求", { name: agentName });
      case "max_tokens": return t("{name} 达到单轮最大输出长度上限", { name: agentName });
      case "max_turn_requests": return t("{name} 达到单轮最大请求次数上限", { name: agentName });
      default: return t("{name} 异常结束（{reason}）", { name: agentName, reason: stopReason });
    }
  };

  const runTurn = async (displayText: string, acpText: string): Promise<boolean> => {
    thoughtBuf = "";
    textBuf = "";
    toolCalls.clear();

    const userMessage = {
      role: "user" as const,
      content: [{ type: "text" as const, text: displayText }],
      timestamp: Date.now(),
    };
    manager.appendMessage(userMessage as never);
    emit({ type: "message_start", message: userMessage });
    emit({ type: "message_end", message: userMessage });

    let errored = false;
    try {
      const res = await transport.sendRequest<{ stopReason?: unknown }>("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: acpText }],
      }).promise;

      const stopReason = typeof res?.stopReason === "string" ? res.stopReason : "end_turn";
      // 未收尾的工具调用补上结束，免得过程里一直转圈
      for (const tc of toolCalls.values()) {
        if (tc.started && !tc.ended) {
          finishTool(tc, true, aborted ? "已取消" : "");
        }
      }

      const tailBlocks = takeBufferedBlocks();
      if (stopReason === "end_turn") {
        if (tailBlocks.length) appendAndEmitAssistant(tailBlocks, "stop");
      } else if (stopReason === "cancelled" && aborted) {
        if (tailBlocks.length) appendAndEmitAssistant(tailBlocks, "aborted");
      } else {
        errored = true;
        appendAndEmitAssistant(tailBlocks, "error", formatStopError(stopReason));
      }
    } catch (error) {
      await waitForChildExitIfClosed(error);
      for (const tc of toolCalls.values()) {
        if (tc.started && !tc.ended) {
          finishTool(tc, true, aborted ? "已取消" : "");
        }
      }
      const tailBlocks = takeBufferedBlocks();
      if (!aborted) {
        errored = true;
        let reason: string;
        if (isAuthError(error)) {
          reason = authMessage();
        } else if (child.lost || childExited || spawnError) {
          reason = failureDetail();
        } else {
          const msg = error instanceof Error ? error.message : String(error);
          reason = t("{name} 执行出错：{reason}", { name: agentName, reason: redactSensitiveText(msg, undefined, true) });
        }
        appendAndEmitAssistant(tailBlocks, "error", reason);
      } else if (tailBlocks.length) {
        appendAndEmitAssistant(tailBlocks, "aborted");
      }
    }
    return !errored;
  };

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
    async prompt(text: string) {
      if (aborted || disposed) return;
      streaming = true;
      emit({ type: "agent_start" });

      let resolveDone!: () => void;
      activePromptDone = new Promise<void>((resolve) => { resolveDone = resolve; });

      try {
        let acpText = text;
        if (firstTurn && !resumedExisting && options.fallbackContext) {
          acpText = fallbackPromptText(text, options.fallbackContext);
        }
        firstTurn = false;

        let ok = await runTurn(text, acpText);
        while (ok && !aborted && !disposed && pendingSteers.length > 0) {
          const next = pendingSteers.shift()!;
          ok = await runTurn(next, next);
        }
      } finally {
        streaming = false;
        resolveDone();
        activePromptDone = undefined;
        emit({ type: "agent_end", messages: [] });
        emit({ type: "agent_settled" });
      }
    },
    async steer(text: string) {
      if (aborted || disposed) throw new Error("会话已结束");
      if (streaming) {
        pendingSteers.push(text);
        return;
      }
      await session.prompt(text);
    },
    async abort() {
      if (aborted) return;
      aborted = true;
      abortPendingPermissions();
      if (sessionId && streaming) {
        try {
          transport.sendNotification("session/cancel", { sessionId });
        } catch { /* 通道可能已关 */ }
        if (activePromptDone) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            activePromptDone,
            transport.closed,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, CANCEL_WAIT_MS);
              timer.unref?.();
            }),
          ]);
          if (timer) clearTimeout(timer);
        }
      }
      killProcess();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      aborted = true;
      killProcess();
    },
  };

  return session;
}
