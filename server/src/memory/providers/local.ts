// 本地记忆（local / @tea-agent/pi-agent-memory）适配器：
// 收编 PI_MEMORY_DIR、纯本地环境隔离（中和 PI_MEMORY_BACKEND / PI_MEMORY_EMBEDDING_* / PI_MEMORY_CAPTURE_EXTRACTOR_* / MEM0_* 与 settings.json 覆盖）、
// 插件开关（PI_MEMORY_RECALL_INJECT=user、PI_MEMORY_WATCH=0、PI_MEMORY_AUTO_CAPTURE=0、PI_MEMORY_AUTO_DREAM=0、PI_MEMORY_IMPORT_LEGACY=1）、
// 工具分类以及 MEMORY.md（含新格式 <!-- m:... --> 与 status=superseded 过滤）纯解析。
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { t } from "../../../../shared/i18n.ts";
import { memoryDir } from "../../config.ts";
import { clip, inlineText, isSymlinkPath } from "../http-utils.ts";
import { bundledPluginEntry } from "../plugin-entry.ts";
import type { MemoryExtensionSpec, MemoryProviderAdapter, MemoryToolInfo } from "../types.ts";

export const LOCAL_MEMORY_MAX_BYTES = 2 * 1024 * 1024;
const LOCAL_MEMORY_STAMP_RE =
  /^<!-- (?:(last updated: )?(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})|HANDOFF (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})) \[([^\]\r\n]+)\] -->$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const LEGACY_ENTRY_MARKER_RE = /[ \t]*<!--\s*c:(\d{4}-\d{2}-\d{2})\s*-->[ \t]*$/;
const EXTENDED_ENTRY_MARKER_RE = /[ \t]*<!--\s*m:([^>]+?)\s*-->[ \t]*$/;
const ENTRY_MARKER_GLOBAL_RE = /[ \t]*<!--\s*(?:c:\d{4}-\d{2}-\d{2}|m:[^>]+?)\s*-->/g;
const SECTION_META_COMMENT_RE = /^<!--\s*(?:created:\s*\d{4}-\d{2}-\d{2}|tags:\s*[^>]*?)\s*-->$/;
const TOP_LEVEL_BULLET_RE = /^[-*+]\s+(.*)$/;
const ANY_BULLET_RE = /^\s*(?:[-*+]|\d+\.)\s+(.*)$/;

/** 启动时必须清洗的外部后端/向量/抽取器前缀（避免从终端继承并触发外呼 HTTP）。 */
const LOCAL_MEMORY_SCRUB_ENV_PREFIXES = [
  "PI_MEMORY_EMBEDDING_",
  "PI_MEMORY_CAPTURE_EXTRACTOR_",
  "MEM0_",
] as const;

/**
 * 启动及扩展加载均强制锁定的本地记忆开关：
 * - 纯本地模式、用户消息注入召回、禁用 watch / 自动沉淀 / 自动 Dream、首次幂等导入旧数据；
 * - 关闭 @tea-agent/pi-agent-memory 0.1.3+ 默认开启的 Episode TTL（PI_MEMORY_EPISODE_TTL_DAYS=0、
 *   PI_MEMORY_EPISODE_AUTO_CLEANUP=0）：Hob 本地记忆此前从不自动过期或物理删除会话笔记，
 *   保持关闭可避免升级后 session_start 自动删除或隐藏已有会话笔记，维持行为稳定。
 */
const LOCAL_MEMORY_LOCKED_ENV: Readonly<Record<string, string>> = {
  PI_MEMORY_BACKEND: "local",
  PI_MEMORY_RECALL_INJECT: "user",
  PI_MEMORY_WATCH: "0",
  PI_MEMORY_AUTO_CAPTURE: "0",
  PI_MEMORY_AUTO_DREAM: "0",
  PI_MEMORY_IMPORT_LEGACY: "1",
  PI_MEMORY_EPISODE_TTL_DAYS: "0",
  PI_MEMORY_EPISODE_AUTO_CLEANUP: "0",
};

/**
 * 扩展加载前显式置空的外部端点变量：
 * `@tea-agent/pi-agent-memory` 的 `cfg.ts` 使用 `process.env[k] ?? settings.xxx`，
 * 设为空串 "" 可同时中和环境残留与 `PI_CODING_AGENT_DIR/settings.json` 中的覆盖项，确保绝不触发外呼 HTTP。
 */
const LOCAL_MEMORY_NEUTRALIZE_ENV: Readonly<Record<string, string>> = {
  PI_MEMORY_EMBEDDING_BASE_URL: "",
  PI_MEMORY_EMBEDDING_MODEL: "",
  PI_MEMORY_EMBEDDING_API_KEY: "",
  PI_MEMORY_EMBEDDING_TIMEOUT_MS: "",
  PI_MEMORY_CAPTURE_EXTRACTOR_BASE_URL: "",
  PI_MEMORY_CAPTURE_EXTRACTOR_MODEL: "",
  PI_MEMORY_CAPTURE_EXTRACTOR_API_KEY_ENV: "",
  PI_MEMORY_CAPTURE_EXTRACTOR_TIMEOUT_MS: "",
  MEM0_API_KEY: "",
  MEM0_ORG_ID: "",
  MEM0_PROJECT_ID: "",
  MEM0_OSS_BASE_URL: "",
  MEM0_OSS_API_KEY: "",
};

const LOCAL_SCRUB_ENV_VARS = [
  ...Object.keys(LOCAL_MEMORY_LOCKED_ENV),
  ...Object.keys(LOCAL_MEMORY_NEUTRALIZE_ENV),
];

function scrubLocalMemoryEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (LOCAL_MEMORY_SCRUB_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete env[key];
    }
  }
}

interface EntryMarkerInfo {
  text: string;
  created?: string;
  superseded: boolean;
}

function splitEntryMetadata(raw: string): EntryMarkerInfo {
  const ext = EXTENDED_ENTRY_MARKER_RE.exec(raw);
  if (ext) {
    let created: string | undefined;
    let superseded = false;
    for (const part of ext[1]!.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (key === "c" && /^\d{4}-\d{2}-\d{2}$/.test(value)) created = value;
      else if (key === "status" && value === "superseded") superseded = true;
    }
    const text = raw.slice(0, ext.index).replace(ENTRY_MARKER_GLOBAL_RE, "").trimEnd();
    return { text, ...(created ? { created } : {}), superseded };
  }
  const legacy = LEGACY_ENTRY_MARKER_RE.exec(raw);
  if (legacy) {
    const text = raw.slice(0, legacy.index).replace(ENTRY_MARKER_GLOBAL_RE, "").trimEnd();
    return { text, created: legacy[1], superseded: false };
  }
  return { text: raw.replace(ENTRY_MARKER_GLOBAL_RE, "").trimEnd(), superseded: false };
}

function stripInlineEntryMarkers(text: string): string {
  return text.replace(ENTRY_MARKER_GLOBAL_RE, "");
}

export interface ParsedLocalMemoryEntry {
  title: string;
  content: string;
  hash: string;
  stamp?: string;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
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

function hasTopLevelBullet(lines: readonly string[]): boolean {
  let fence: FenceState | null = null;
  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (!inFence && TOP_LEVEL_BULLET_RE.test(line)) return true;
  }
  return false;
}

interface RawChunk {
  body: string;
  stamp?: string;
}

/**
 * 解析单个无戳 Markdown 片段（整篇无 ## 文档或单个 ## 章节正文）：
 * - 含顶层无序列表条目（`@tea-agent/pi-agent-memory` 的 `- item <!-- m:... -->` 或手工列表）时，
 *   按条拆分为独立记录，剥离 `<!-- m:... -->`/`<!-- c:... -->` 与 `<!-- created/tags -->` 元数据，
 *   并排除 `status=superseded` 条目及其缩进续行；
 * - 无列表条目时按原样保留（有 `##` 标题则保留整节；无 `##` 标题则按代码块外空行分段）。
 */
function parseSectionLines(sectionLines: readonly string[], heading?: string): RawChunk[] {
  if (!hasTopLevelBullet(sectionLines)) {
    const cleanedLines: string[] = [];
    let fence: FenceState | null = null;
    for (const line of sectionLines) {
      const nextFence = updateFenceState(line, fence);
      const inFence = fence !== null || nextFence !== null;
      fence = nextFence;
      if (inFence) {
        cleanedLines.push(line);
        continue;
      }
      if (SECTION_META_COMMENT_RE.test(line.trim())) continue;
      cleanedLines.push(stripInlineEntryMarkers(line).trimEnd());
    }
    if (heading) {
      const body = cleanedLines.join("\n").trim();
      return body ? [{ body: `${heading}\n${body}` }] : [];
    }
    const chunks: RawChunk[] = [];
    let current: string[] = [];
    let paraFence: FenceState | null = null;
    for (const line of cleanedLines) {
      const nextFence = updateFenceState(line, paraFence);
      const inFence = paraFence !== null || nextFence !== null;
      paraFence = nextFence;
      if (!inFence && line.trim() === "") {
        if (current.length > 0) {
          const joined = current.join("\n").trim();
          if (joined) chunks.push({ body: joined });
          current = [];
        }
      } else {
        current.push(line);
      }
    }
    const tail = current.join("\n").trim();
    if (tail) chunks.push({ body: tail });
    return chunks;
  }

  const chunks: RawChunk[] = [];
  let fence: FenceState | null = null;
  let proseLines: string[] = [];
  let currentBullet: { lines: string[]; created?: string; superseded: boolean } | null = null;

  const flushProse = () => {
    const joined = proseLines.join("\n").trim();
    proseLines = [];
    if (!joined) return;
    chunks.push({ body: heading && chunks.length === 0 ? `${heading}\n${joined}` : joined });
  };

  const flushBullet = () => {
    if (!currentBullet) return;
    const bullet = currentBullet;
    currentBullet = null;
    if (bullet.superseded) return;
    while (bullet.lines.length > 0 && bullet.lines[bullet.lines.length - 1]!.trim() === "") {
      bullet.lines.pop();
    }
    const joined = bullet.lines.join("\n").trim();
    if (!joined) return;
    chunks.push({
      body: joined,
      ...(bullet.created ? { stamp: bullet.created } : {}),
    });
  };

  for (const line of sectionLines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (inFence) {
      if (currentBullet) {
        if (!currentBullet.superseded) currentBullet.lines.push(line);
      } else {
        proseLines.push(line);
      }
      continue;
    }
    if (SECTION_META_COMMENT_RE.test(line.trim())) continue;

    const bulletMatch = TOP_LEVEL_BULLET_RE.exec(line);
    if (bulletMatch) {
      flushProse();
      flushBullet();
      const info = splitEntryMetadata(bulletMatch[1]!);
      const firstLine = info.text.trim();
      currentBullet = {
        lines: firstLine ? [firstLine] : [],
        ...(info.created ? { created: info.created } : {}),
        superseded: info.superseded,
      };
      continue;
    }

    if (line.trim() === "") {
      if (currentBullet) {
        if (!currentBullet.superseded) currentBullet.lines.push("");
      } else if (proseLines.length > 0) {
        proseLines.push("");
      }
      continue;
    }

    if (/^[ \t]+/.test(line)) {
      if (currentBullet) {
        if (!currentBullet.superseded) currentBullet.lines.push(stripInlineEntryMarkers(line).trimEnd());
      } else {
        proseLines.push(stripInlineEntryMarkers(line).trimEnd());
      }
      continue;
    }

    flushBullet();
    proseLines.push(stripInlineEntryMarkers(line).trimEnd());
  }

  flushProse();
  flushBullet();
  return chunks;
}

function splitUnstampedMarkdown(text: string): RawChunk[] {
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

  // 若存在围栏代码块外的 ## 标题，先按 ## 分节，再在节内按列表项拆条（不切开围栏代码块）
  if (countTopLevelH2(bodyLines) > 0) {
    const chunks: RawChunk[] = [];
    let currentHeading: string | undefined;
    let currentLines: string[] = [];
    let fence: FenceState | null = null;
    const flushSection = () => {
      if (!currentHeading && currentLines.length === 0) return;
      chunks.push(...parseSectionLines(currentLines, currentHeading));
    };
    for (const line of bodyLines) {
      const nextFence = updateFenceState(line, fence);
      const inFence = fence !== null || nextFence !== null;
      fence = nextFence;
      if (!inFence && /^##\s+/.test(line)) {
        flushSection();
        currentHeading = line.trim();
        currentLines = [];
      } else {
        currentLines.push(line);
      }
    }
    flushSection();
    return chunks;
  }

  return parseSectionLines(bodyLines);
}

/**
 * 清理用于一次性提示词（如首页动态）的本地 MEMORY.md：
 * 剥离 `<!-- m:... -->` / `<!-- c:... -->` / `<!-- created:... -->` / `<!-- tags:... -->` 元数据，
 * 排除 `status=superseded` 条目及其缩进续行，并裁掉被清空的空 `##` 章节。
 */
export function sanitizeLocalPromptMemory(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").trim();
  if (!normalized) return "";

  const cleanLines = (lines: readonly string[]): string[] => {
    const out: string[] = [];
    let fence: FenceState | null = null;
    let skippingSuperseded = false;
    let supersededIndent = 0;

    for (const line of lines) {
      const nextFence = updateFenceState(line, fence);
      const inFence = fence !== null || nextFence !== null;
      fence = nextFence;
      if (inFence) {
        if (!skippingSuperseded) out.push(line);
        continue;
      }

      const trimmed = line.trim();
      if (SECTION_META_COMMENT_RE.test(trimmed)) continue;

      const indent = line.length - line.trimStart().length;
      if (skippingSuperseded) {
        if (trimmed === "" || indent > supersededIndent) continue;
        skippingSuperseded = false;
      }

      if (ANY_BULLET_RE.test(line)) {
        const info = splitEntryMetadata(line);
        if (info.superseded) {
          skippingSuperseded = true;
          supersededIndent = indent;
          continue;
        }
        const cleaned = info.text.trimEnd();
        if (cleaned.replace(/^\s*(?:[-*+]|\d+\.)\s*/, "").trim().length > 0) {
          out.push(cleaned);
        }
        continue;
      }

      out.push(stripInlineEntryMarkers(line).trimEnd());
    }

    // 折叠连续空行并裁掉首尾空行
    const compacted: string[] = [];
    for (const line of out) {
      if (line.trim() === "") {
        if (compacted.length > 0 && compacted[compacted.length - 1] !== "") compacted.push("");
      } else {
        compacted.push(line);
      }
    }
    while (compacted.length > 0 && compacted[compacted.length - 1] === "") compacted.pop();
    return compacted;
  };

  const rawLines = normalized.split("\n");
  const preambleRaw: string[] = [];
  const sectionsRaw: Array<{ heading: string; lines: string[] }> = [];
  let currentSection: { heading: string; lines: string[] } | null = null;
  let fence: FenceState | null = null;

  for (const line of rawLines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (!inFence && /^##\s+/.test(line)) {
      currentSection = { heading: line.trimEnd(), lines: [] };
      sectionsRaw.push(currentSection);
    } else if (currentSection) {
      currentSection.lines.push(line);
    } else {
      preambleRaw.push(line);
    }
  }

  const keptSections: string[] = [];
  for (const section of sectionsRaw) {
    const cleaned = cleanLines(section.lines);
    if (cleaned.length === 0) continue;
    keptSections.push(`${section.heading}\n${cleaned.join("\n")}`);
  }

  const cleanedPreamble = cleanLines(preambleRaw);
  const preambleHasContent = cleanedPreamble.some((line) => line.trim() !== "" && !/^#\s+/.test(line.trim()));

  if (keptSections.length === 0) {
    return preambleHasContent ? cleanedPreamble.join("\n").trim() : "";
  }

  const parts: string[] = [];
  if (cleanedPreamble.length > 0) parts.push(cleanedPreamble.join("\n"));
  parts.push(...keptSections);
  return parts.join("\n\n").trim();
}

/**
 * 仅解析 MEMORY.md：
 * - 兼容旧 pi-memory 时间戳注释拆条及 overwrite 模式（单顶头 last updated + 多 ## 按章节拆条）；
 * - 支持 `@tea-agent/pi-agent-memory` 新格式：剥离 `<!-- m:... -->` / `<!-- c:... -->` 元数据，
 *   排除 `status=superseded` 条目，并按列表项（而非整节 `##`）拆分为独立条目，避免 Kioku 导入触发 50 KB 截断；
 * - 哈希兼容性说明：单行旧条目经 legacy-import 迁入后剥离 `- ` 与元数据得到的正文与原正文一致，
 *   `system/kioku/migrated-local.json` 的 SHA-256 哈希可直接命中；带前导 `- `、多行笔记、清单与 overwrite 章节
 *   则通过 `.legacy-import.json` 指向的原始备份经 `readLegacyConvertedHashMap()` 建立旧哈希 -> 新条目映射，
 *   按 Kioku 目标保留升级前已导入历史。
 */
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
        rawBlocks.push(chunk);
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
  const expanded: RawChunk[] = [];
  if (
    stampCount === 1 &&
    rawBlocks.length === 1 &&
    rawBlocks[0]!.isLastUpdated &&
    rawBlocks[0]!.stamp &&
    countTopLevelH2(rawBlocks[0]!.body.split("\n")) > 1
  ) {
    const stamp = rawBlocks[0]!.stamp;
    for (const chunk of splitUnstampedMarkdown(rawBlocks[0]!.body)) {
      expanded.push({ body: chunk.body, stamp: chunk.stamp ?? stamp });
    }
  } else {
    for (const block of rawBlocks) {
      const cleaned = stripInlineEntryMarkers(block.body).trim();
      if (!cleaned) continue;
      expanded.push({ body: cleaned, ...(block.stamp ? { stamp: block.stamp } : {}) });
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

const LEGACY_IMPORT_MARKER_FILE = ".legacy-import.json";
const LEGACY_BACKUP_NAME_RE = /^MEMORY\.pi-memory\.bak(?:\.\d+)?$/;

function isPathInsideDir(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * 严格校验 `home -> system -> memory -> fileName` 目录边界：
 * 拒绝路径上任何一节（含中间目录、memory 根目录与目标文件）为符号链接，
 * 并要求真实路径严格落在 `realpath(home)` 与 `realpath(memoryDir)` 之内且为普通文件。
 */
function resolveSafeLocalMemoryFile(home: string, fileName: string): string | undefined {
  const dir = memoryDir(home);
  const file = join(dir, fileName);
  const rel = relative(home, file);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;

  let cur = home;
  for (const segment of rel.split(sep)) {
    if (!segment || segment === ".") continue;
    cur = join(cur, segment);
    if (isSymlinkPath(cur)) return undefined;
  }

  try {
    if (!lstatSync(file).isFile()) return undefined;
    const realHome = realpathSync(home);
    const realDir = realpathSync(dir);
    const realFile = realpathSync(file);
    if (!isPathInsideDir(realHome, realDir) || !isPathInsideDir(realDir, realFile)) return undefined;
    return realFile;
  } catch {
    return undefined;
  }
}

type LegacyBaseEntryKind = "stamp" | "overwrite-section" | "last-updated" | "preamble";

interface LegacyBaseEntry {
  content: string;
  hash: string;
  kind: LegacyBaseEntryKind;
}

/** 与旧版 Hob (74ce15f) 完全一致的无戳分段逻辑：不拆顶层列表项，按 ## 或代码块外空行分块。 */
function splitLegacyUnstampedMarkdown(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const lines = trimmed.split("\n");
  let start = 0;
  if (/^#\s+/.test(lines[0]!)) {
    start = 1;
    while (start < lines.length && lines[start]!.trim() === "") start += 1;
  }
  const bodyLines = lines.slice(start);
  const body = bodyLines.join("\n").trim();
  if (!body) return [];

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

/** 复现旧版 Hob (74ce15f) 对历史 pi-memory MEMORY.md 的拆条与 SHA-256 哈希计算。 */
function parseLegacyBaseEntries(markdown: string): LegacyBaseEntry[] {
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
      for (const chunk of splitLegacyUnstampedMarkdown(joined)) {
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

  const entries: LegacyBaseEntry[] = [];
  if (
    stampCount === 1 &&
    rawBlocks.length === 1 &&
    rawBlocks[0]!.isLastUpdated &&
    rawBlocks[0]!.stamp &&
    countTopLevelH2(rawBlocks[0]!.body.split("\n")) > 1
  ) {
    for (const chunk of splitLegacyUnstampedMarkdown(rawBlocks[0]!.body)) {
      const content = chunk.trim();
      if (!content) continue;
      entries.push({ content, hash: sha256(content), kind: "overwrite-section" });
    }
  } else {
    for (const block of rawBlocks) {
      const content = block.body.trim();
      if (!content) continue;
      const kind: LegacyBaseEntryKind = !block.stamp
        ? "preamble"
        : block.isLastUpdated
          ? "last-updated"
          : "stamp";
      entries.push({ content, hash: sha256(content), kind });
    }
  }
  return entries;
}

/** 复现 @tea-agent/pi-agent-memory legacy-import 对单段正文的列表/围栏转换。 */
function renderLegacySectionMarkdown(sectionName: string, content: string): string {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [`## ${sectionName}`];
  let fence: FenceState | null = null;
  let fenceBuf: string[] = [];

  const flushFence = () => {
    if (fenceBuf.length === 0) return;
    for (const line of fenceBuf) {
      out.push(line.length === 0 ? "" : `  ${line}`);
    }
    fenceBuf = [];
  };

  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (inFence) {
      fenceBuf.push(line);
      continue;
    }
    flushFence();
    const trimmed = line.trim();
    if (!trimmed) continue;
    const bulletContent = trimmed.replace(/^[-*]\s+/, "").trim();
    if (!bulletContent) continue;
    out.push(`- ${bulletContent}`);
  }
  flushFence();
  return out.length > 1 ? out.join("\n") : "";
}

/** 复现 legacy-import 的 splitByHeadingsOrParagraphs，用于 overwrite/preamble 块。 */
function splitLegacyHeadingsOrParagraphs(content: string): Array<{ section: string; content: string }> {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let fence: FenceState | null = null;
  let hasH2 = false;
  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (!inFence && /^## .+$/.test(line)) {
      hasH2 = true;
      break;
    }
  }

  const splitParagraphs = (paraLines: readonly string[], section: string): Array<{ section: string; content: string }> => {
    const out: Array<{ section: string; content: string }> = [];
    let pFence: FenceState | null = null;
    let buf: string[] = [];
    const flush = () => {
      let start = 0;
      let end = buf.length;
      while (start < end && buf[start]!.trim() === "") start += 1;
      while (end > start && buf[end - 1]!.trim() === "") end -= 1;
      const trimmed = buf.slice(start, end);
      buf = [];
      if (trimmed.length === 0) return;
      if (trimmed.length === 1 && trimmed[0]!.trim() === "# Memory") return;
      out.push({ section, content: trimmed.join("\n") });
    };
    for (const line of paraLines) {
      const nextFence = updateFenceState(line, pFence);
      const inFence = pFence !== null || nextFence !== null;
      pFence = nextFence;
      if (!inFence && line.trim() === "") {
        flush();
        continue;
      }
      buf.push(line);
    }
    flush();
    return out;
  };

  if (!hasH2) return splitParagraphs(lines, "Imported Insights");

  const leadLines: string[] = [];
  const out: Array<{ section: string; content: string }> = [];
  let currentHeading: string | null = null;
  let currentBody: string[] = [];
  fence = null;

  const flushSection = () => {
    if (currentHeading === null) return;
    let start = 0;
    let end = currentBody.length;
    while (start < end && currentBody[start]!.trim() === "") start += 1;
    while (end > start && currentBody[end - 1]!.trim() === "") end -= 1;
    const trimmed = currentBody.slice(start, end);
    if (trimmed.length > 0) {
      out.push({ section: currentHeading, content: trimmed.join("\n") });
    }
    currentHeading = null;
    currentBody = [];
  };

  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (!inFence) {
      const h2 = /^## (.+)$/.exec(line);
      if (h2) {
        flushSection();
        currentHeading = h2[1]!.trim() || "Imported Insights";
        continue;
      }
    }
    if (currentHeading === null) leadLines.push(line);
    else currentBody.push(line);
  }
  flushSection();

  return [...splitParagraphs(leadLines, "Imported Insights"), ...out];
}

/**
 * 计算旧版 MEMORY.md（`MEMORY.pi-memory.bak`）各条目哈希与转换后新格式条目哈希的映射：
 * 返回 `Map<convertedEntryHash, Set<legacyEntryHash>>`，覆盖纯文本、`- ` 开头单行、多行笔记、清单、
 * 围栏代码块与 overwrite 章节。
 */
export function buildLegacyConvertedHashMap(legacyMarkdown: string): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const addLink = (convertedHash: string, legacyHash: string) => {
    let set = map.get(convertedHash);
    if (!set) {
      set = new Set<string>();
      map.set(convertedHash, set);
    }
    set.add(legacyHash);
  };

  for (const legacy of parseLegacyBaseEntries(legacyMarkdown)) {
    addLink(legacy.hash, legacy.hash);
    const sectionChunks =
      legacy.kind === "stamp"
        ? [renderLegacySectionMarkdown("Imported Insights", legacy.content)]
        : splitLegacyHeadingsOrParagraphs(legacy.content).map((part) =>
            renderLegacySectionMarkdown(part.section, part.content),
          );
    const convertedDoc = sectionChunks.filter(Boolean).join("\n\n");
    if (!convertedDoc) continue;
    for (const converted of parseLocalMemoryEntries(`# Memory\n\n${convertedDoc}\n`)) {
      addLink(converted.hash, legacy.hash);
    }
  }

  return map;
}

/**
 * 读取 `.legacy-import.json` 指向的原始旧版备份（校验目录边界与 `sourceMemorySha256`），
 * 构建转换后条目哈希 -> 旧条目哈希的映射表；缺失、符号链接或校验不匹配时安全返回空映射。
 */
export function readLegacyConvertedHashMap(
  home: string,
  maxBytes = LOCAL_MEMORY_MAX_BYTES,
): Map<string, Set<string>> {
  const markerPath = resolveSafeLocalMemoryFile(home, LEGACY_IMPORT_MARKER_FILE);
  if (!markerPath) return new Map();

  let backupFile = "";
  let expectedSha256 = "";
  try {
    const markerStat = statSync(markerPath);
    if (markerStat.size <= 0 || markerStat.size > 64 * 1024) return new Map();
    const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return new Map();
    if (typeof parsed.backupFile !== "string" || !LEGACY_BACKUP_NAME_RE.test(parsed.backupFile)) return new Map();
    backupFile = parsed.backupFile;
    if (typeof parsed.sourceMemorySha256 === "string") expectedSha256 = parsed.sourceMemorySha256;
  } catch {
    return new Map();
  }

  const backupPath = resolveSafeLocalMemoryFile(home, backupFile);
  if (!backupPath) return new Map();
  try {
    const backupStat = statSync(backupPath);
    if (backupStat.size <= 0 || backupStat.size > maxBytes) return new Map();
    const rawBytes = readFileSync(backupPath);
    if (expectedSha256 && createHash("sha256").update(rawBytes).digest("hex") !== expectedSha256) {
      return new Map();
    }
    return buildLegacyConvertedHashMap(rawBytes.toString("utf8"));
  } catch {
    return new Map();
  }
}

/** 严格只读 HOB_HOME/system/memory/MEMORY.md；显式排除 SCRATCHPAD.md、recovery/*.json、daily/*.md。 */
export function readLocalMemoryEntries(home: string, maxBytes = LOCAL_MEMORY_MAX_BYTES): ParsedLocalMemoryEntry[] {
  const file = resolveSafeLocalMemoryFile(home, "MEMORY.md");
  if (!file) return [];
  const raw = readUtf8BoundedLines(file, maxBytes);
  if (!raw) return [];
  return parseLocalMemoryEntries(raw);
}

const LOCAL_PROMPT_LINES = [
  "## 记忆",
  "你和用户是长期合作。用户过去的偏好、决定和约定，先用 memory_search / memory_list 查，免得让用户再说一遍；新出现的、以后还用得上的事实，用 memory_write 记下来。记忆写短一些，过时的及时改掉或删掉。",
];

export class LocalMemoryAdapter implements MemoryProviderAdapter {
  readonly id = "local" as const;
  readonly meta = {
    scrubEnvVars: LOCAL_SCRUB_ENV_VARS,
    defaultPriority: 0,
  };

  applyBootEnv(home: string, env: NodeJS.ProcessEnv): void {
    scrubLocalMemoryEnv(env);
    env.PI_MEMORY_DIR = memoryDir(home);
    Object.assign(env, LOCAL_MEMORY_LOCKED_ENV);
  }

  scrubShellEnv(env: NodeJS.ProcessEnv): void {
    scrubLocalMemoryEnv(env);
  }

  isConfigured(): boolean {
    return true;
  }

  promptLines(): string[] {
    return [...LOCAL_PROMPT_LINES];
  }

  async readPromptMemory(home: string): Promise<string | undefined> {
    const file = resolveSafeLocalMemoryFile(home, "MEMORY.md");
    if (!file) return undefined;
    const raw = readUtf8BoundedLines(file, 64 * 1024);
    if (!raw) return undefined;
    const text = sanitizeLocalPromptMemory(raw);
    return text ? text.slice(0, 8_000) : undefined;
  }

  allowedToolPatterns(): string[] {
    return ["memory_*"];
  }

  getExtensionSpec(home = ""): MemoryExtensionSpec {
    return {
      path: bundledPluginEntry("@tea-agent/pi-agent-memory"),
      // 强制锁定纯本地模式：关闭 watch / 自动沉淀 / 自动 Dream、每轮动态召回注入到用户消息以保提示词缓存稳定、
      // 首次加载幂等迁移旧 pi-memory 数据，并显式中和环境变量及 settings.json 中的外部后端/向量/抽取器配置。
      env: {
        ...(home ? { PI_MEMORY_DIR: memoryDir(home) } : {}),
        ...LOCAL_MEMORY_LOCKED_ENV,
        ...LOCAL_MEMORY_NEUTRALIZE_ENV,
      },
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
      case "memory_list":
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("列出记忆"),
        };
      case "memory_get":
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("读取记忆"),
        };
      case "memory_history":
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("查看记忆历史"),
        };
      case "memory_write":
      case "memory_store":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("保存记忆"),
        };
      case "memory_log":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("记录记忆"),
        };
      case "memory_update":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("更新记忆"),
        };
      case "memory_forget":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("删除记忆"),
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
