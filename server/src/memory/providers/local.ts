// 本地记忆（local / pi-memory）适配器：
// 收编 PI_MEMORY_DIR、PI_MEMORY_EXIT_SUMMARY=0、memory_search 过滤、快照去抖、工具分类以及 MEMORY.md 纯解析。
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { t } from "../../../../shared/i18n.ts";
import { isAppliedMemoryDir, markAppliedMemoryDir, memoryDir } from "../../config.ts";
import { clip, inlineText, isSymlinkPath } from "../http-utils.ts";
import { bundledPluginEntry } from "../plugin-entry.ts";
import type { MemoryExtensionSpec, MemoryProviderAdapter, MemoryToolInfo } from "../types.ts";

export const LOCAL_MEMORY_MAX_BYTES = 2 * 1024 * 1024;
const LOCAL_MEMORY_STAMP_RE =
  /^<!-- (?:(last updated: )?(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})|HANDOFF (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})) \[([^\]\r\n]+)\] -->$/;
const MEMORY_SNAPSHOT_BOILERPLATE =
  /((?:^|\n\n)## Memory\n)(?:\(Snapshot [^\n]*\)\n)?(?:The following memory files have been loaded[^\n]*\n(?:- [^\n]*\n)*\n?)?/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;

export interface ParsedLocalMemoryEntry {
  title: string;
  content: string;
  hash: string;
  stamp?: string;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 去掉 pi-memory 注入的动态快照头与过时英文说明（含已过滤的 memory_search 提示），只留记忆正文。 */
export function stabilizeMemorySnapshot(text: string): string {
  return text.replace(MEMORY_SNAPSHOT_BOILERPLATE, "$1");
}

function deriveEntryTitle(content: string): string {
  const firstLine = content
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/^<!--.*-->$/.test(line));
  if (!firstLine) return "本地记忆";
  const cleaned = firstLine
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .trim();
  return clip(inlineText(cleaned) || "本地记忆", 60);
}

interface FenceState {
  char: "`" | "~";
  len: number;
}

function updateFenceState(line: string, fence: FenceState | null): FenceState | null {
  if (!fence) {
    const open = FENCE_OPEN_RE.exec(line);
    if (!open) return null;
    const marker = open[1]!;
    const char = marker[0] as "`" | "~";
    // CommonMark：反引号围栏的 info string 不能再包含反引号
    if (char === "`" && line.slice(open[0].length).includes("`")) return null;
    return { char, len: marker.length };
  }
  const trimmed = line.trimStart();
  if (line.length - trimmed.length <= 3) {
    const closeRe = new RegExp(`^${fence.char}{${fence.len},}[ \\t]*$`);
    if (closeRe.test(trimmed)) return null;
  }
  return fence;
}

function countTopLevelH2(lines: readonly string[]): number {
  let count = 0;
  let fence: FenceState | null = null;
  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (!inFence && /^##\s+/.test(line)) count += 1;
  }
  return count;
}

function splitUnstampedMarkdown(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  // 去掉开头的单个一级标题（如 "# Memory" / "# Long-Term Memory"）
  const lines = trimmed.split("\n");
  let start = 0;
  if (/^#\s+/.test(lines[0]!)) {
    start = 1;
    while (start < lines.length && lines[start]!.trim() === "") start += 1;
  }
  const bodyLines = lines.slice(start);
  const body = bodyLines.join("\n").trim();
  if (!body) return [];

  // 若存在围栏代码块外的 ## 标题，优先按 ## 分块（不切开围栏代码块）
  if (countTopLevelH2(bodyLines) > 0) {
    const chunks: string[] = [];
    let current: string[] = [];
    let fence: FenceState | null = null;
    for (const line of bodyLines) {
      const nextFence = updateFenceState(line, fence);
      const inFence = fence !== null || nextFence !== null;
      fence = nextFence;
      if (!inFence && /^##\s+/.test(line) && current.length > 0) {
        const joined = current.join("\n").trim();
        if (joined) chunks.push(joined);
        current = [line];
      } else {
        current.push(line);
      }
    }
    const tail = current.join("\n").trim();
    if (tail) chunks.push(tail);
    return chunks;
  }

  // 无 ## 标题时按代码块外的连续空行分段（不切开围栏代码块内部的空行）
  const chunks: string[] = [];
  let current: string[] = [];
  let fence: FenceState | null = null;
  for (const line of bodyLines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (!inFence && line.trim() === "") {
      if (current.length > 0) {
        const joined = current.join("\n").trim();
        if (joined) chunks.push(joined);
        current = [];
      }
    } else {
      current.push(line);
    }
  }
  const tail = current.join("\n").trim();
  if (tail) chunks.push(tail);
  return chunks;
}

/** 仅解析 MEMORY.md：按 pi-memory 时间戳注释拆条；兼容 overwrite 模式（单顶头 last updated + 多 ## 按章节拆条）；兜底按 ## 或空行分段且不切开围栏代码块。 */
export function parseLocalMemoryEntries(markdown: string): ParsedLocalMemoryEntry[] {
  const normalized = markdown.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").trim();
  if (!normalized) return [];

  const rawBlocks: Array<{ body: string; stamp?: string; isLastUpdated?: boolean }> = [];
  const lines = normalized.split("\n");
  let currentLines: string[] = [];
  let currentStamp: string | undefined;
  let currentIsLastUpdated = false;
  let seenStamp = false;
  let stampCount = 0;
  let fence: FenceState | null = null;

  const flush = () => {
    const joined = currentLines.join("\n").trim();
    if (!joined) return;
    if (seenStamp && currentStamp !== undefined) {
      rawBlocks.push({ body: joined, stamp: currentStamp, isLastUpdated: currentIsLastUpdated });
    } else {
      for (const chunk of splitUnstampedMarkdown(joined)) {
        rawBlocks.push({ body: chunk });
      }
    }
  };

  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    const match = !inFence ? LOCAL_MEMORY_STAMP_RE.exec(line.trim()) : null;
    if (match) {
      flush();
      seenStamp = true;
      stampCount += 1;
      currentIsLastUpdated = Boolean(match[1]);
      currentStamp = `${match[2] ?? match[3] ?? ""} [${match[4] ?? ""}]`.trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  flush();

  // pi-memory overwrite 模式：整份文件仅顶部有一行 `<!-- last updated: ... -->`，下面有多个 `## ` 章节
  const expanded: Array<{ body: string; stamp?: string }> = [];
  if (
    stampCount === 1 &&
    rawBlocks.length === 1 &&
    rawBlocks[0]!.isLastUpdated &&
    rawBlocks[0]!.stamp &&
    countTopLevelH2(rawBlocks[0]!.body.split("\n")) > 1
  ) {
    const stamp = rawBlocks[0]!.stamp;
    for (const chunk of splitUnstampedMarkdown(rawBlocks[0]!.body)) {
      expanded.push({ body: chunk, stamp });
    }
  } else {
    for (const block of rawBlocks) {
      expanded.push({ body: block.body, ...(block.stamp ? { stamp: block.stamp } : {}) });
    }
  }

  const entries: ParsedLocalMemoryEntry[] = [];
  for (const block of expanded) {
    const content = block.body.trim();
    if (!content) continue;
    entries.push({
      title: deriveEntryTitle(content),
      content,
      hash: sha256(content),
      ...(block.stamp ? { stamp: block.stamp } : {}),
    });
  }
  return entries;
}

/** 按真实 UTF-8 字节上限安全裁剪缓冲区，不切开多字节字符。 */
function decodeUtf8Prefix(buf: Buffer, length: number): string {
  let end = Math.min(buf.length, Math.max(0, length));
  if (end === 0) return "";
  // 最多回退 3 字节寻找最后一个完整 UTF-8 字符的起始字节
  let start = end - 1;
  while (start > 0 && start > end - 4 && (buf[start]! & 0xc0) === 0x80) {
    start -= 1;
  }
  const lead = buf[start]!;
  const expectedLen =
    (lead & 0x80) === 0x00
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  if (end - start < expectedLen) {
    end = start;
  }
  return buf.subarray(0, end).toString("utf8");
}

/** 先 statSync 检查大小，超出 maxBytes 时按真实 UTF-8 字节边界读取并回退到完整行边界。 */
export function readUtf8BoundedLines(file: string, maxBytes = LOCAL_MEMORY_MAX_BYTES): string | undefined {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return undefined;
  }
  if (size <= 0) return "";
  if (size <= maxBytes) {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  }
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const decoded = decodeUtf8Prefix(buf, bytesRead);
    const lastNewline = decoded.lastIndexOf("\n");
    return lastNewline > 0 ? decoded.slice(0, lastNewline) : decoded;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭失败
      }
    }
  }
}

/** 严格只读 HOB_HOME/system/memory/MEMORY.md；显式排除 SCRATCHPAD.md、recovery/*.json、daily/*.md。 */
export function readLocalMemoryEntries(home: string, maxBytes = LOCAL_MEMORY_MAX_BYTES): ParsedLocalMemoryEntry[] {
  const dir = memoryDir(home);
  const file = join(dir, "MEMORY.md");
  if (isSymlinkPath(dir) || isSymlinkPath(file) || !existsSync(file)) return [];
  const raw = readUtf8BoundedLines(file, maxBytes);
  if (!raw) return [];
  return parseLocalMemoryEntries(raw);
}

const LOCAL_PROMPT_LINES = [
  "## 记忆",
  "你和用户是长期合作。用户过去的偏好、决定和约定，先用 memory_read 查，免得让用户再说一遍；新出现的、以后还用得上的事实，用 memory_write 记下来。记忆写短一些，过时的及时改掉或删掉。",
];

export class LocalMemoryAdapter implements MemoryProviderAdapter {
  readonly id = "local" as const;
  readonly meta = { defaultPriority: 0 };

  applyBootEnv(home: string, env: NodeJS.ProcessEnv): void {
    // 尊重宿主外部传入的 PI_MEMORY_DIR（共享记忆根）；未设置、或仍是我们上次
    // 写入的默认值（同进程换 home 重启/测试多实例）时，按当前 home 重算。
    const current = env.PI_MEMORY_DIR?.trim();
    if (!current || current === join(home, "system", "memory") || isAppliedMemoryDir(current)) {
      env.PI_MEMORY_DIR = join(home, "system", "memory");
      markAppliedMemoryDir(env.PI_MEMORY_DIR);
    }
  }

  isConfigured(): boolean {
    return true;
  }

  promptLines(): string[] {
    return [...LOCAL_PROMPT_LINES];
  }

  async readPromptMemory(home: string): Promise<string | undefined> {
    const file = join(memoryDir(home), "MEMORY.md");
    if (isSymlinkPath(memoryDir(home)) || isSymlinkPath(file) || !existsSync(file)) return undefined;
    const raw = readUtf8BoundedLines(file, 32 * 1024);
    const text = raw?.trim();
    return text ? text.slice(0, 8_000) : undefined;
  }

  allowedToolPatterns(): string[] {
    return ["memory_*", "scratchpad"];
  }

  getExtensionSpec(): MemoryExtensionSpec {
    return {
      path: bundledPluginEntry("pi-memory"),
      // 会话被频繁回收，退出总结只会白花一次模型调用（和参考产品一致）
      env: { PI_MEMORY_EXIT_SUMMARY: "0" },
      // pi-memory 没带 qmd，memory_search 只会报错，在注册前过滤掉
      filterTool: (toolName) => toolName !== "memory_search",
      stabilizePrompt: stabilizeMemorySnapshot,
      freezePromptInSession: true,
    };
  }

  classifyTool(name: string): MemoryToolInfo | undefined {
    switch (name) {
      case "memory_search":
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("搜索记忆"),
        };
      case "memory_read":
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("读取记忆"),
        };
      case "memory_status":
        return {
          kind: "meta",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("查看记忆状态"),
        };
      case "memory_write":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("保存记忆"),
        };
      case "memory_forget":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("删除记忆"),
        };
      case "memory_restore":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("恢复记忆"),
        };
      case "scratchpad":
        return {
          kind: "meta",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("搜索记忆"),
        };
      default:
        if (!name.startsWith("memory_")) return undefined;
        return {
          kind: "read",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("搜索记忆"),
        };
    }
  }
}

export function createLocalMemoryAdapter(): LocalMemoryAdapter {
  return new LocalMemoryAdapter();
}
