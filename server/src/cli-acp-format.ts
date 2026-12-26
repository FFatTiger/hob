// ACP 协议转换与本地会话存储：内容块解析、工具映射、审批表单、非表单文本、电脑配对与会话记录。
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ContentBlock,
  ElicitationPropertySchema,
  ElicitationSchema,
  EnumOption,
  ToolCallContent,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type {
  AnswerApprovalBody,
  AppSummary,
  Approval,
  ApprovalAnswer,
  ApprovalQuestion,
  CardRecord,
  Item,
  JobStep,
} from "../../shared/types.ts";
import { MAX_STDIN_CHARS, sliceSafeUtf16 } from "./cli-ask.ts";
import { userHomeDir } from "./cli-client.ts";
import { RPC_INVALID_PARAMS, RpcError } from "./cli-acp-rpc.ts";

const SESSION_ID_RE = /^acp_[0-9a-f]{24}$/;

export interface StoredAcpSession {
  url: string;
  assistantId: string;
  topicId?: string;
  cwd: string;
}

export function newAcpSessionId(): string {
  return `acp_${randomBytes(12).toString("hex")}`;
}

export function isValidAcpSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_RE.test(value);
}

export function acpSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(userHomeDir(env), ".hob-acp");
}

export function readAcpSession(sessionId: string, env: NodeJS.ProcessEnv = process.env): StoredAcpSession | undefined {
  if (!isValidAcpSessionId(sessionId)) return undefined;
  const file = join(acpSessionsDir(env), `${sessionId}.json`);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof raw.url !== "string" || !raw.url.trim()) return undefined;
    if (typeof raw.assistantId !== "string" || !raw.assistantId.trim()) return undefined;
    if (typeof raw.cwd !== "string" || !raw.cwd.trim()) return undefined;
    if (raw.topicId !== undefined && (typeof raw.topicId !== "string" || !raw.topicId.trim())) return undefined;
    return {
      url: raw.url.replace(/\/+$/, ""),
      assistantId: raw.assistantId,
      ...(typeof raw.topicId === "string" ? { topicId: raw.topicId } : {}),
      cwd: raw.cwd,
    };
  } catch {
    return undefined;
  }
}

export function writeAcpSession(sessionId: string, record: StoredAcpSession, env: NodeJS.ProcessEnv = process.env): string {
  if (!isValidAcpSessionId(sessionId)) throw new RpcError(RPC_INVALID_PARAMS, "会话编号无效");
  const dir = acpSessionsDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  const file = join(dir, `${sessionId}.json`);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload: StoredAcpSession = {
    url: record.url.replace(/\/+$/, ""),
    assistantId: record.assistantId,
    ...(record.topicId ? { topicId: record.topicId } : {}),
    cwd: record.cwd,
  };
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return file;
}

/** 从 ~/.hob-connect/ 读取与当前 Hob 地址匹配的电脑编号（只读，不创建目录，不暴露令牌）。 */
export function lookupConnectedComputerId(targetUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = join(userHomeDir(env), ".hob-connect");
  if (!existsSync(dir)) return undefined;
  const normalize = (raw: string): string | undefined => {
    try {
      const u = new URL(raw);
      return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
    } catch {
      return undefined;
    }
  };
  const wanted = normalize(targetUrl);
  if (!wanted) return undefined;
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return undefined;
  }
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown>;
      if (typeof raw.url !== "string" || typeof raw.id !== "string" || !raw.id.trim()) continue;
      if (normalize(raw.url) === wanted) return raw.id.trim();
    } catch {
      // 跳过损坏文件
    }
  }
  return undefined;
}

const IMAGE_MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

export interface ParsedPromptImage {
  data: Buffer;
  mimeType: string;
  filename: string;
}

export interface ParsedPrompt {
  text: string;
  images: ParsedPromptImage[];
}

/** 将 ACP session/prompt 的 ContentBlock[] 转成 Hob 文本与待上传图片；不支持的类型抛 -32602。 */
export function parsePromptBlocks(blocks: unknown): ParsedPrompt {
  if (!Array.isArray(blocks)) {
    throw new RpcError(RPC_INVALID_PARAMS, "prompt 必须是内容块数组");
  }
  const mainParts: string[] = [];
  const embeddedParts: string[] = [];
  const images: ParsedPromptImage[] = [];

  for (const raw of blocks) {
    if (!raw || typeof raw !== "object") {
      throw new RpcError(RPC_INVALID_PARAMS, "prompt 中包含无效的内容块");
    }
    const block = raw as ContentBlock & Record<string, unknown>;
    switch (block.type) {
      case "text": {
        if (typeof block.text !== "string") {
          throw new RpcError(RPC_INVALID_PARAMS, "text 内容块缺少文本");
        }
        if (block.text) mainParts.push(block.text);
        break;
      }
      case "resource_link": {
        if (typeof block.uri !== "string" || typeof block.name !== "string") {
          throw new RpcError(RPC_INVALID_PARAMS, "resource_link 内容块缺少 uri 或 name");
        }
        mainParts.push(`[${block.name}](${block.uri})`);
        break;
      }
      case "resource": {
        const res = block.resource as Record<string, unknown> | undefined;
        if (!res || typeof res !== "object" || typeof res.uri !== "string" || typeof res.text !== "string") {
          throw new RpcError(RPC_INVALID_PARAMS, "仅支持内嵌文本 resource 内容块");
        }
        const body = res.text.replace(/\r\n/g, "\n");
        embeddedParts.push(`${res.uri}\n\`\`\`\n${body}\n\`\`\``);
        break;
      }
      case "image": {
        if (typeof block.data !== "string" || typeof block.mimeType !== "string") {
          throw new RpcError(RPC_INVALID_PARAMS, "image 内容块缺少 data 或 mimeType");
        }
        const mime = block.mimeType.trim().toLowerCase();
        const ext = IMAGE_MIME_EXT[mime] ?? "png";
        const buf = Buffer.from(block.data, "base64");
        if (!buf.length) {
          throw new RpcError(RPC_INVALID_PARAMS, "image 内容块数据为空");
        }
        images.push({
          data: buf,
          mimeType: mime || "image/png",
          filename: `acp-image-${images.length + 1}.${ext}`,
        });
        break;
      }
      default:
        throw new RpcError(RPC_INVALID_PARAMS, `不支持的内容块类型：${String(block.type)}`);
    }
  }

  let embeddedText = embeddedParts.join("\n\n");
  if (embeddedText.length > MAX_STDIN_CHARS) {
    embeddedText = `${sliceSafeUtf16(embeddedText, MAX_STDIN_CHARS)}\n…（内容已截断，原输入超过 ${MAX_STDIN_CHARS} 字符）`;
  }

  const combined = [mainParts.join("\n").trim(), embeddedText].filter(Boolean).join("\n\n");
  if (!combined && images.length === 0) {
    throw new RpcError(RPC_INVALID_PARAMS, "消息内容为空");
  }
  return { text: combined, images };
}

/** Hob 工具名 → ACP ToolKind。 */
export function mapToolKind(name?: string): ToolKind {
  if (!name) return "other";
  switch (name) {
    case "bash":
    case "desktop_exec":
      return "execute";
    case "read":
    case "ls":
      return "read";
    case "grep":
    case "find":
      return "search";
    case "edit":
    case "write":
      return "edit";
    case "web_search":
    case "web_fetch":
    case "browser":
      return "fetch";
    default:
      return /^(web_|fetch|http_)/i.test(name) ? "fetch" : "other";
  }
}

/** 将 Hob 的 JobStep（kind === "tool"）内容转为 ACP ToolCallContent[]（edit 有前后文字时用 diff）。 */
export function buildJobStepContent(step: JobStep): ToolCallContent[] {
  const content: ToolCallContent[] = [];
  if (step.name === "edit" && step.args && typeof step.args === "object") {
    const path = typeof step.args.path === "string" ? step.args.path : "";
    const edits = Array.isArray(step.args.edits) ? step.args.edits : [];
    if (path && edits.length > 0) {
      for (const entry of edits) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as { oldText?: unknown; newText?: unknown };
        if (typeof e.newText === "string") {
          content.push({
            type: "diff",
            path,
            oldText: typeof e.oldText === "string" ? e.oldText : null,
            newText: e.newText,
          });
        }
      }
    } else if (path && typeof step.args.newText === "string") {
      content.push({
        type: "diff",
        path,
        oldText: typeof step.args.oldText === "string" ? step.args.oldText : null,
        newText: step.args.newText,
      });
    }
  }
  if (step.output) {
    content.push({
      type: "content",
      content: { type: "text", text: step.output },
    });
  }
  return content;
}

export function hobConversationUrl(baseUrl: string, assistantId: string, topicId?: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const chat = `${base}/#/chat/${encodeURIComponent(assistantId)}`;
  return topicId ? `${chat}/topic/${encodeURIComponent(topicId)}` : chat;
}

/** 将非正文条目（卡片、文件、应用、图片、话题）格式化为一行带 Hob 链接的 Markdown。 */
export function formatNonTextItemMarkdown(
  item: Item,
  context: {
    baseUrl: string;
    assistantId: string;
    topicId?: string;
    cards?: ReadonlyMap<string, CardRecord>;
    apps?: ReadonlyMap<string, AppSummary>;
    topicNames?: ReadonlyMap<string, string>;
  },
): string | undefined {
  const convUrl = hobConversationUrl(context.baseUrl, context.assistantId, context.topicId);
  const base = context.baseUrl.replace(/\/+$/, "");
  switch (item.kind) {
    case "file": {
      const link = `${convUrl}/file/${encodeURIComponent(item.path)}`;
      const meta = item.meta ? `（${item.meta}）` : "";
      return `文件：[${item.name}](${link})${meta}`;
    }
    case "image": {
      if (item.status === "pending") return undefined;
      if (item.status === "failed") return `图片生成失败：${item.error || item.prompt}`;
      const label = item.prompt || "生成的图片";
      const link = item.path ? `${convUrl}/file/${encodeURIComponent(item.path)}` : convUrl;
      return `图片：[${label}](${link})`;
    }
    case "app": {
      const app = context.apps?.get(item.appId);
      const title = app?.name || item.appId;
      const link = app?.url || `${base}/#/apps/${encodeURIComponent(item.appId)}`;
      return `应用：[${title}](${link})`;
    }
    case "card": {
      const card = context.cards?.get(item.cardId);
      const title = card?.card?.header?.title || "卡片";
      return `卡片：[${title}](${convUrl})`;
    }
    case "topic": {
      const title = context.topicNames?.get(item.topicId) || item.topicId;
      const link = item.topicId.startsWith("g-")
        ? `${base}/#/group/${encodeURIComponent(item.topicId)}`
        : `${base}/#/chat/${encodeURIComponent(context.assistantId)}/topic/${encodeURIComponent(item.topicId)}`;
      return `话题：[${title}](${link})`;
    }
    default:
      return undefined;
  }
}

/** 含有登录、浏览器交接、应用权限/发布、删屏、浏览器原生界面等附带内容的审批，必须在 Hob 网页处理。 */
export function hasSpecialApprovalAttachment(approval: Approval): boolean {
  return Boolean(
    approval.login ||
    approval.browserHandoff ||
    approval.app ||
    approval.appRelease ||
    approval.desktopScreenDelete ||
    approval.browserUi,
  );
}

function optionTitle(label: string, isRecommended: boolean): string {
  return isRecommended ? `${label}（推荐）` : label;
}

function buildChoiceEnumOptions(options: Approval["options"], recommended?: Approval["recommended"]): EnumOption[] {
  return options.map((opt) => ({
    const: opt.key,
    title: optionTitle(opt.label, opt.key === recommended),
  }));
}

function inputPropertySchema(q: ApprovalQuestion): ElicitationPropertySchema {
  const descParts = [q.why, q.placeholder, q.input === "time" ? "格式 HH:MM" : undefined].filter(Boolean);
  const description = descParts.length ? descParts.join(" · ") : undefined;
  if (q.input === "number") {
    return {
      type: "number",
      title: q.title,
      ...(description ? { description } : {}),
    };
  }
  return {
    type: "string",
    title: q.title,
    ...(description ? { description } : {}),
    ...(q.input === "date" ? { format: "date" as const } : {}),
  };
}

/** 为普通审批构造 ACP elicitation/create (mode: "form") 的 message 与 requestedSchema。 */
export function buildApprovalElicitation(approval: Approval): { message: string; requestedSchema: ElicitationSchema } {
  const message = [approval.title, approval.detail].filter(Boolean).join("\n\n");
  const properties: Record<string, ElicitationPropertySchema> = {};
  const required: string[] = [];

  if (approval.questions?.length) {
    for (const [index, q] of approval.questions.entries()) {
      const key = `q${index + 1}`;
      if (q.input) {
        properties[key] = inputPropertySchema(q);
        required.push(key);
      } else if (q.options.length > 0) {
        properties[key] = {
          type: "string",
          title: q.title,
          ...(q.why ? { description: q.why } : {}),
          oneOf: buildChoiceEnumOptions(q.options, q.recommended),
          ...(q.recommended ? { default: q.recommended } : {}),
        };
        properties[`${key}_custom`] = {
          type: "string",
          title: `${q.title}（自己写）`,
          ...(q.placeholder ? { description: q.placeholder } : {}),
        };
      } else {
        properties[key] = {
          type: "string",
          title: q.title,
          ...(q.why ? { description: q.why } : {}),
        };
        required.push(key);
      }
    }
  } else if (approval.options.length > 0) {
    properties.choice = {
      type: "string",
      title: approval.title,
      oneOf: buildChoiceEnumOptions(approval.options, approval.recommended),
      ...(approval.recommended ? { default: approval.recommended } : {}),
    };
    properties.custom = {
      type: "string",
      title: "自己写",
      description: "不想选上面的选项时，可直接填写回复",
    };
  } else {
    properties.text = {
      type: "string",
      title: approval.title,
    };
    required.push("text");
  }

  return {
    message,
    requestedSchema: {
      type: "object",
      title: approval.title,
      properties,
      ...(required.length ? { required } : {}),
    },
  };
}

function matchChoiceValue(
  raw: unknown,
  options: Approval["options"],
  recommended?: Approval["recommended"],
): ApprovalAnswer | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const hit = options.find((opt) =>
    opt.key.toLowerCase() === lower ||
    opt.label === trimmed ||
    optionTitle(opt.label, opt.key === recommended) === trimmed,
  );
  if (hit) return { key: hit.key };
  return { text: trimmed };
}

/** 把 elicitation 表单返回解析成 POST /api/approvals/:id 请求体。 */
export function parseApprovalElicitationContent(
  approval: Approval,
  content: Record<string, unknown> | null | undefined,
): AnswerApprovalBody | undefined {
  if (!content || typeof content !== "object") return undefined;

  if (approval.questions?.length) {
    const answers: ApprovalAnswer[] = [];
    for (const [index, q] of approval.questions.entries()) {
      const field = `q${index + 1}`;
      if (q.input || q.options.length === 0) {
        const val = content[field];
        const text = typeof val === "number" ? String(val) : typeof val === "string" ? val.trim() : "";
        if (!text) return undefined;
        answers.push({ text });
      } else {
        const customRaw = content[`${field}_custom`];
        const customText = typeof customRaw === "string" ? customRaw.trim() : "";
        if (customText) {
          answers.push({ text: customText });
        } else {
          const matched = matchChoiceValue(content[field], q.options, q.recommended);
          if (!matched) return undefined;
          answers.push(matched);
        }
      }
    }
    return { answers };
  }

  if (approval.options.length > 0) {
    const customText = typeof content.custom === "string" ? content.custom.trim() : "";
    if (customText) return { text: customText };
    const matched = matchChoiceValue(content.choice, approval.options, approval.recommended);
    if (!matched) return undefined;
    return matched.key ? { key: matched.key } : { text: matched.text };
  }

  const text = typeof content.text === "string" ? content.text.trim() : "";
  return text ? { text } : undefined;
}

/** 对方不支持表单时，把审批题目和选项格式化成文字发给用户。 */
export function formatApprovalAsText(approval: Approval): string {
  const lines: string[] = [`**${approval.title}**`];
  if (approval.detail) lines.push(approval.detail);

  if (approval.questions?.length) {
    for (const [index, q] of approval.questions.entries()) {
      lines.push("");
      lines.push(`${index + 1}. ${q.title}${q.why ? `（${q.why}）` : ""}`);
      if (q.options.length > 0) {
        for (const opt of q.options) {
          lines.push(`   - **${opt.key}**：${optionTitle(opt.label, opt.key === q.recommended)}`);
        }
      } else if (q.placeholder) {
        lines.push(`   （${q.placeholder}）`);
      }
    }
  } else if (approval.options.length > 0) {
    for (const opt of approval.options) {
      lines.push(`- **${opt.key}**：${optionTitle(opt.label, opt.key === approval.recommended)}`);
    }
  }
  return lines.join("\n");
}

/** 非表单模式下，将用户下一句文字解析成对任务提问的答复：整句匹配选项 key 或 label 按选项答，否则按 text 答。 */
export function matchTextReplyToApproval(approval: Approval, rawText: string): AnswerApprovalBody {
  const trimmed = rawText.trim();
  if (approval.questions?.length) {
    const rawLines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (approval.questions.length === 1) {
      const q = approval.questions[0]!;
      const ans = q.options.length > 0 ? (matchChoiceValue(trimmed, q.options, q.recommended) ?? { text: trimmed }) : { text: trimmed };
      return { answers: [ans] };
    }
    const answers: ApprovalAnswer[] = approval.questions.map((q, idx) => {
      const part = rawLines[idx] ?? trimmed;
      return q.options.length > 0 ? (matchChoiceValue(part, q.options, q.recommended) ?? { text: part }) : { text: part };
    });
    return { answers };
  }

  if (approval.options.length > 0) {
    const matched = matchChoiceValue(trimmed, approval.options, approval.recommended);
    if (matched?.key) return { key: matched.key };
  }
  return { text: trimmed };
}
