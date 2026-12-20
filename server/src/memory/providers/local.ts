// 本地记忆（local / @tea-agent/pi-agent-memory）适配器：
// 收编 PI_MEMORY_DIR、纯本地环境隔离（中和 PI_MEMORY_BACKEND / PI_MEMORY_EMBEDDING_* / PI_MEMORY_CAPTURE_EXTRACTOR_* / MEM0_* 与 settings.json 覆盖）、
// 插件开关（PI_MEMORY_RECALL_INJECT=user、PI_MEMORY_WATCH=0、PI_MEMORY_AUTO_CAPTURE=0、PI_MEMORY_AUTO_DREAM=0、PI_MEMORY_IMPORT_LEGACY=1）、
// 工具分类以及 MEMORY.md（含新格式 <!-- m:... --> 与 status=superseded 过滤）纯解析。
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { t } from "../../../../shared/i18n.ts";
import { LOCAL_MEMORY_STREAM_MAX_BYTES, localMemoryIssueText, type LocalMemoryIssue, type LocalMemoryIssueInfo } from "../../../../shared/local-memory.ts";
import { memoryDir } from "../../config.ts";
import { clip, inlineText, isSymlinkPath } from "../http-utils.ts";
import { bundledPluginEntry } from "../plugin-entry.ts";
import { extractLocalPreCompactNotes } from "../pre-compact.ts";
import type { MemoryExtensionSpec, MemoryPreCompactionPayload, MemoryProviderAdapter, MemoryToolInfo, MemoryTurnContext } from "../types.ts";

export const LOCAL_MEMORY_MAX_BYTES = 2 * 1024 * 1024;
export const LOCAL_MEMORY_STREAM_CHUNK_BYTES = 64 * 1024;
export { LOCAL_MEMORY_STREAM_MAX_BYTES };
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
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
 *   PI_MEMORY_EPISODE_AUTO_CLEANUP=0）与 0.1.5+ 长期记忆分类过期（PI_MEMORY_LONG_TERM_EXPIRY=0）：
 *   Hob 本地记忆此前从不自动过期或物理删除会话笔记与长期记忆，保持关闭可覆盖用户 settings.json 残留配置，
 *   避免升级后隐藏或清理已有长期记忆与会话笔记，维持行为稳定。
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
  PI_MEMORY_LONG_TERM_EXPIRY: "0",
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
  id?: string;
  created?: string;
  basis?: string;
  source?: string;
  superseded: boolean;
}

function splitEntryMetadata(raw: string): EntryMarkerInfo {
  const ext = EXTENDED_ENTRY_MARKER_RE.exec(raw);
  if (ext) {
    let id: string | undefined;
    let created: string | undefined;
    let basis: string | undefined;
    let source: string | undefined;
    let superseded = false;
    for (const part of ext[1]!.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (!value) continue;
      if (key === "id") id = value;
      else if (key === "c" && /^\d{4}-\d{2}-\d{2}$/.test(value)) created = value;
      else if (key === "basis") basis = value;
      else if (key === "source") source = value;
      else if (key === "status" && value === "superseded") superseded = true;
    }
    const text = raw.slice(0, ext.index).replace(ENTRY_MARKER_GLOBAL_RE, "").trimEnd();
    return {
      text,
      ...(id ? { id } : {}),
      ...(created ? { created } : {}),
      ...(basis ? { basis } : {}),
      ...(source ? { source } : {}),
      superseded,
    };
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
  entryId?: string;
  section?: string;
  source?: string;
  basis?: string;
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

interface RawChunk {
  body: string;
  stamp?: string;
  entryId?: string;
  section?: string;
  source?: string;
  basis?: string;
}

function sectionNameFromHeading(heading?: string): string | undefined {
  if (!heading) return undefined;
  const cleaned = heading.replace(/^##\s+/, "").trim();
  return cleaned || undefined;
}

function makeParsedEntry(chunk: RawChunk): ParsedLocalMemoryEntry | undefined {
  const content = chunk.body.trim();
  if (!content) return undefined;
  return {
    title: deriveEntryTitle(content),
    content,
    hash: sha256(content),
    ...(chunk.stamp ? { stamp: chunk.stamp } : {}),
    ...(chunk.entryId ? { entryId: chunk.entryId } : {}),
    ...(chunk.section ? { section: chunk.section } : {}),
    ...(chunk.source ? { source: chunk.source } : {}),
    ...(chunk.basis ? { basis: chunk.basis } : {}),
  };
}

/**
 * 流式解析单个无戳 Markdown 章节（整篇无 ## 文档或单个 ## 章节正文）：
 * - 含顶层无序列表条目（`@tea-agent/pi-agent-memory` 的 `- item <!-- m:... -->` 或手工列表）时，
 *   逐条即时产出，剥离 `<!-- m:... -->`/`<!-- c:... -->` 与 `<!-- created/tags -->` 元数据，
 *   并排除 `status=superseded` 条目及其缩进续行；
 * - 无列表条目时按原样保留（有 `##` 标题则保留整节；无 `##` 标题则按代码块外空行逐段产出）。
 */
class SectionChunkStreamer {
  private readonly sectionName?: string;
  private fence: FenceState | null = null;
  private emittedCount = 0;
  private proseLines: string[] = [];
  private currentBullet: {
    lines: string[];
    id?: string;
    created?: string;
    basis?: string;
    source?: string;
    superseded: boolean;
  } | null = null;

  constructor(
    private readonly hasBullet: boolean,
    private readonly onChunk: (chunk: RawChunk) => void,
    private readonly heading?: string,
  ) {
    this.sectionName = sectionNameFromHeading(heading);
  }

  private emit(chunk: RawChunk): void {
    this.emittedCount += 1;
    this.onChunk(this.sectionName && !chunk.section ? { ...chunk, section: this.sectionName } : chunk);
  }

  private flushProse(): void {
    const joined = this.proseLines.join("\n").trim();
    this.proseLines = [];
    if (!joined) return;
    this.emit({ body: this.heading && this.emittedCount === 0 ? `${this.heading}\n${joined}` : joined });
  }

  private flushBullet(): void {
    if (!this.currentBullet) return;
    const bullet = this.currentBullet;
    this.currentBullet = null;
    if (bullet.superseded) return;
    while (bullet.lines.length > 0 && bullet.lines[bullet.lines.length - 1]!.trim() === "") {
      bullet.lines.pop();
    }
    const joined = bullet.lines.join("\n").trim();
    if (!joined) return;
    this.emit({
      body: joined,
      ...(bullet.created ? { stamp: bullet.created } : {}),
      ...(bullet.id ? { entryId: bullet.id } : {}),
      ...(bullet.source ? { source: bullet.source } : {}),
      ...(bullet.basis ? { basis: bullet.basis } : {}),
    });
  }

  feed(line: string): void {
    const nextFence = updateFenceState(line, this.fence);
    const inFence = this.fence !== null || nextFence !== null;
    this.fence = nextFence;

    if (!this.hasBullet) {
      if (inFence) {
        this.proseLines.push(line);
        return;
      }
      if (SECTION_META_COMMENT_RE.test(line.trim())) return;
      const cleaned = stripInlineEntryMarkers(line).trimEnd();
      if (!this.heading && cleaned.trim() === "") {
        if (this.proseLines.length > 0) {
          const joined = this.proseLines.join("\n").trim();
          this.proseLines = [];
          if (joined) this.emit({ body: joined });
        }
        return;
      }
      this.proseLines.push(cleaned);
      return;
    }

    if (inFence) {
      if (this.currentBullet) {
        if (!this.currentBullet.superseded) this.currentBullet.lines.push(line);
      } else {
        this.proseLines.push(line);
      }
      return;
    }
    if (SECTION_META_COMMENT_RE.test(line.trim())) return;

    const bulletMatch = TOP_LEVEL_BULLET_RE.exec(line);
    if (bulletMatch) {
      this.flushProse();
      this.flushBullet();
      const info = splitEntryMetadata(bulletMatch[1]!);
      const firstLine = info.text.trim();
      this.currentBullet = {
        lines: firstLine ? [firstLine] : [],
        ...(info.id ? { id: info.id } : {}),
        ...(info.created ? { created: info.created } : {}),
        ...(info.basis ? { basis: info.basis } : {}),
        ...(info.source ? { source: info.source } : {}),
        superseded: info.superseded,
      };
      return;
    }

    if (line.trim() === "") {
      if (this.currentBullet) {
        if (!this.currentBullet.superseded) this.currentBullet.lines.push("");
      } else if (this.proseLines.length > 0) {
        this.proseLines.push("");
      }
      return;
    }

    if (/^[ \t]+/.test(line)) {
      if (this.currentBullet) {
        if (!this.currentBullet.superseded) this.currentBullet.lines.push(stripInlineEntryMarkers(line).trimEnd());
      } else {
        this.proseLines.push(stripInlineEntryMarkers(line).trimEnd());
      }
      return;
    }

    this.flushBullet();
    this.proseLines.push(stripInlineEntryMarkers(line).trimEnd());
  }

  finish(): void {
    if (!this.hasBullet) {
      const body = this.proseLines.join("\n").trim();
      this.proseLines = [];
      if (!body) return;
      this.emit({ body: this.heading ? `${this.heading}\n${body}` : body });
      return;
    }
    this.flushProse();
    this.flushBullet();
  }
}

interface DocumentStructure {
  stampCount: number;
  firstStampIsLastUpdated: boolean;
  isOverwriteMode: boolean;
  h2CountTotal: number;
  sectionHasBullet: boolean[];
}

/** Pass 1：以 O(章节数) 常数级内存扫描文档结构（区分旧版时间戳/overwrite 与新版结构化 Markdown）。 */
class DocumentStructureScanner {
  private fence: FenceState | null = null;
  private stampCount = 0;
  private firstStampIsLastUpdated = false;
  private preambleNonEmptyCount = 0;
  private preambleFirstWasH1 = false;
  private bodyAfterFirstStampNonEmpty = false;
  private h2CountAfterFirstStamp = 0;
  private h2CountTotal = 0;
  private unstampedStarted = false;
  private unstampedSectionIndex = 0;
  private readonly sectionHasBullet: boolean[] = [false];

  feed(line: string): void {
    const nextFence = updateFenceState(line, this.fence);
    const inFence = this.fence !== null || nextFence !== null;
    this.fence = nextFence;

    const trimmed = line.trim();
    const stampMatch = !inFence ? LOCAL_MEMORY_STAMP_RE.exec(trimmed) : null;
    if (stampMatch) {
      this.stampCount += 1;
      if (this.stampCount === 1) {
        this.firstStampIsLastUpdated = Boolean(stampMatch[1]);
      }
      return;
    }

    if (this.stampCount === 0) {
      if (trimmed.length > 0) {
        if (this.preambleNonEmptyCount === 0 && !inFence && /^#\s+/.test(line)) {
          this.preambleFirstWasH1 = true;
          this.preambleNonEmptyCount += 1;
          this.unstampedStarted = true;
          return;
        }
        this.preambleNonEmptyCount += 1;
        this.unstampedStarted = true;
      }
      if (!this.unstampedStarted) return;
      if (!inFence && /^##\s+/.test(line)) {
        this.h2CountTotal += 1;
        this.unstampedSectionIndex += 1;
        this.sectionHasBullet.push(false);
      } else if (!inFence && TOP_LEVEL_BULLET_RE.test(line)) {
        this.sectionHasBullet[this.unstampedSectionIndex] = true;
      }
      return;
    }

    if (trimmed.length > 0) {
      this.bodyAfterFirstStampNonEmpty = true;
    }
    if (!inFence && /^##\s+/.test(line)) {
      this.h2CountAfterFirstStamp += 1;
    }
  }

  result(): DocumentStructure {
    const preambleHasContent = this.preambleNonEmptyCount > (this.preambleFirstWasH1 ? 1 : 0);
    const isOverwriteMode =
      this.stampCount === 1 &&
      this.firstStampIsLastUpdated &&
      !preambleHasContent &&
      this.bodyAfterFirstStampNonEmpty &&
      this.h2CountAfterFirstStamp > 1;
    return {
      stampCount: this.stampCount,
      firstStampIsLastUpdated: this.firstStampIsLastUpdated,
      isOverwriteMode,
      h2CountTotal: this.h2CountTotal,
      sectionHasBullet: this.sectionHasBullet,
    };
  }
}

/** Pass 2：按 Pass 1 扫描到的结构逐条流式产出 ParsedLocalMemoryEntry（旧版保留整节/原块哈希，新版按列表项拆条）。 */
class LocalMemoryEntryEmitter {
  private fence: FenceState | null = null;
  // Legacy stamp / overwrite state
  private seenStamp = false;
  private currentStamp: string | undefined;
  private currentLines: string[] = [];
  private overwriteStartedBody = false;
  private overwriteSkippedH1 = false;
  // Unstamped / structured format state
  private unstampedStarted = false;
  private unstampedSkippedH1 = false;
  private sectionIndex = 0;
  private sectionStreamer: SectionChunkStreamer | null = null;

  constructor(
    private readonly structure: DocumentStructure,
    private readonly onEntry: (entry: ParsedLocalMemoryEntry) => void,
  ) {}

  private emitChunk(chunk: RawChunk): void {
    const entry = makeParsedEntry(chunk);
    if (entry) this.onEntry(entry);
  }

  private flushLegacyBlock(): void {
    const joined = this.currentLines.join("\n").trim();
    this.currentLines = [];
    if (!joined) return;
    if (this.seenStamp && this.currentStamp !== undefined) {
      // 保留转换前旧版 pi-memory 原始正文，确保与升级前 migrated-local.json 哈希完全一致
      this.emitChunk({ body: joined, stamp: this.currentStamp });
    } else {
      for (const chunk of splitLegacyUnstampedMarkdown(joined)) {
        this.emitChunk({ body: chunk });
      }
    }
  }

  feed(line: string): void {
    if (this.structure.stampCount > 0) {
      if (this.structure.isOverwriteMode) {
        this.feedOverwrite(line);
      } else {
        this.feedLegacyStamped(line);
      }
      return;
    }
    this.feedUnstamped(line);
  }

  private feedOverwrite(line: string): void {
    const nextFence = updateFenceState(line, this.fence);
    const inFence = this.fence !== null || nextFence !== null;
    this.fence = nextFence;

    if (!this.seenStamp) {
      const match = !inFence ? LOCAL_MEMORY_STAMP_RE.exec(line.trim()) : null;
      if (match) {
        this.seenStamp = true;
        this.currentStamp = `${match[2] ?? match[3] ?? ""} [${match[4] ?? ""}]`.trim();
      }
      return;
    }

    if (!this.overwriteStartedBody) {
      if (line.trim() === "") return;
      if (!this.overwriteSkippedH1 && !inFence && /^#\s+/.test(line)) {
        this.overwriteSkippedH1 = true;
        return;
      }
      this.overwriteStartedBody = true;
    }

    if (!inFence && /^##\s+/.test(line) && this.currentLines.length > 0) {
      const joined = this.currentLines.join("\n").trim();
      if (joined) this.emitChunk({ body: joined, ...(this.currentStamp ? { stamp: this.currentStamp } : {}) });
      this.currentLines = [line];
    } else {
      this.currentLines.push(line);
    }
  }

  private feedLegacyStamped(line: string): void {
    const nextFence = updateFenceState(line, this.fence);
    const inFence = this.fence !== null || nextFence !== null;
    this.fence = nextFence;

    const match = !inFence ? LOCAL_MEMORY_STAMP_RE.exec(line.trim()) : null;
    if (match) {
      this.flushLegacyBlock();
      this.seenStamp = true;
      this.currentStamp = `${match[2] ?? match[3] ?? ""} [${match[4] ?? ""}]`.trim();
      this.currentLines = [];
    } else {
      this.currentLines.push(line);
    }
  }

  private feedUnstamped(line: string): void {
    const nextFence = updateFenceState(line, this.fence);
    const inFence = this.fence !== null || nextFence !== null;
    this.fence = nextFence;

    if (!this.unstampedStarted) {
      if (line.trim() === "") return;
      if (!this.unstampedSkippedH1 && !inFence && /^#\s+/.test(line)) {
        this.unstampedSkippedH1 = true;
        return;
      }
      this.unstampedStarted = true;
      this.sectionStreamer = new SectionChunkStreamer(
        Boolean(this.structure.sectionHasBullet[0]),
        (chunk) => this.emitChunk(chunk),
      );
    }

    if (this.structure.h2CountTotal > 0 && !inFence && /^##\s+/.test(line)) {
      this.sectionStreamer?.finish();
      this.sectionIndex += 1;
      this.sectionStreamer = new SectionChunkStreamer(
        Boolean(this.structure.sectionHasBullet[this.sectionIndex]),
        (chunk) => this.emitChunk(chunk),
        line.trim(),
      );
      return;
    }

    this.sectionStreamer?.feed(line);
  }

  finish(): void {
    if (this.structure.stampCount > 0) {
      if (this.structure.isOverwriteMode) {
        const joined = this.currentLines.join("\n").trim();
        this.currentLines = [];
        if (joined) this.emitChunk({ body: joined, ...(this.currentStamp ? { stamp: this.currentStamp } : {}) });
      } else {
        this.flushLegacyBlock();
      }
      return;
    }
    this.sectionStreamer?.finish();
    this.sectionStreamer = null;
  }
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
 * - 转换前旧版 `pi-memory` 文件（含时间戳/HANDOFF/overwrite 注释）：与旧版 Hob (74ce15f) 完全一致，
 *   overwrite 模式下按 `##` 整节拆条（不拆节内列表项），确保升级前仍在 Kioku 上时导入历史与哈希零漂移；
 * - 转换后 `@tea-agent/pi-agent-memory` 新格式：剥离 `<!-- m:... -->` / `<!-- c:... -->` 元数据，
 *   保留 `entryId`/`section`/`source`/`basis` 元信息，排除 `status=superseded` 条目，并按列表项逐条拆分。
 */
export function parseLocalMemoryEntries(markdown: string): ParsedLocalMemoryEntry[] {
  const normalized = markdown.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
  if (!normalized.trim()) return [];
  const lines = normalized.split("\n");

  const scanner = new DocumentStructureScanner();
  for (const line of lines) scanner.feed(line);
  const structure = scanner.result();

  const entries: ParsedLocalMemoryEntry[] = [];
  const emitter = new LocalMemoryEntryEmitter(structure, (entry) => entries.push(entry));
  for (const line of lines) emitter.feed(line);
  emitter.finish();
  return entries;
}

interface ChunkedLineReadResult {
  complete: boolean;
  bytesRead: number;
  sha256?: string;
  truncated?: boolean;
}

function readIssue(incompleteCode: LocalMemoryIssue) {
  return { incompleteCode, incompleteReason: localMemoryIssueText(incompleteCode) };
}

/**
 * 以固定 64 KB 有界缓冲区按行流式读取文件（`O_NOFOLLOW` 防符号链接替换、完整处理跨块 UTF-8 与 CRLF/BOM），
 * 可同步计算原始字节 SHA-256；若超出 `maxBytes` 或读取失败则明确返回 `complete: false`。
 */
function forEachFileLineChunked(
  file: string,
  onLine: (line: string) => void,
  options: { maxBytes?: number; computeSha256?: boolean } = {},
): ChunkedLineReadResult {
  let fd: number | undefined;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { complete: false, bytesRead: 0 };
    }
    if (options.maxBytes !== undefined && st.size > options.maxBytes) {
      return {
        complete: false,
        bytesRead: 0,
        truncated: true,
      };
    }
    if (st.size <= 0) {
      return {
        complete: true,
        bytesRead: 0,
        ...(options.computeSha256 ? { sha256: createHash("sha256").digest("hex") } : {}),
      };
    }

    const buf = Buffer.allocUnsafe(LOCAL_MEMORY_STREAM_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    const hasher = options.computeSha256 ? createHash("sha256") : undefined;
    let totalBytes = 0;
    let pending = "";
    let prevEndedWithCR = false;
    let firstTextChunk = true;

    const pushDecoded = (rawText: string) => {
      if (!rawText) return;
      let text = rawText;
      if (firstTextChunk) {
        firstTextChunk = false;
        if (text.startsWith("\uFEFF")) text = text.slice(1);
      }
      if (prevEndedWithCR && text.startsWith("\n")) {
        text = text.slice(1);
      }
      prevEndedWithCR = text.endsWith("\r");
      const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const parts = normalized.split("\n");
      if (parts.length === 1) {
        pending += parts[0]!;
        return;
      }
      onLine(pending + parts[0]!);
      for (let i = 1; i < parts.length - 1; i += 1) {
        onLine(parts[i]!);
      }
      pending = parts[parts.length - 1]!;
    };

    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      totalBytes += n;
      if (options.maxBytes !== undefined && totalBytes > options.maxBytes) {
        return {
          complete: false,
          bytesRead: totalBytes,
          truncated: true,
        };
      }
      const slice = buf.subarray(0, n);
      hasher?.update(slice);
      pushDecoded(decoder.write(slice));
    }

    // EOF 提前到达或读取期间文件增长，不能把这次扫描当作完整快照。
    if (totalBytes !== st.size) return { complete: false, bytesRead: totalBytes };
    pushDecoded(decoder.end());
    if (pending.length > 0) {
      onLine(pending);
    }

    return {
      complete: true,
      bytesRead: totalBytes,
      ...(hasher ? { sha256: hasher.digest("hex") } : {}),
    };
  } catch {
    return { complete: false, bytesRead: 0 };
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
 * 严格校验 `home -> system -> memory -> fileName` 目录边界（与 `@tea-agent/pi-agent-memory@0.1.5`
 * 的 `assertNoSymlinkInPath` 对齐）：
 * 拒绝 memory 根目录的直接父目录（如 `HOB_HOME/system`）、路径上任何中间目录、memory 根目录与目标文件为符号链接，
 * 并要求 `dirname(realpath(memoryDir)) === realpath(dirname(memoryDir))`、真实路径严格落在
 * `realpath(home)` 与 `realpath(memoryDir)` 之内且目标为普通文件。
 */
export function resolveSafeLocalMemoryFile(home: string, fileName: string): string | undefined {
  const resolvedHome = resolve(home);
  const dir = resolve(memoryDir(resolvedHome));
  const parentOfRoot = dirname(dir);
  const file = resolve(join(dir, fileName));

  const relFromDir = relative(dir, file);
  if (!relFromDir || relFromDir.startsWith("..") || isAbsolute(relFromDir)) return undefined;
  const relFromHome = relative(resolvedHome, file);
  if (!relFromHome || relFromHome.startsWith("..") || isAbsolute(relFromHome)) return undefined;

  if (parentOfRoot !== dir && isSymlinkPath(parentOfRoot)) return undefined;

  let cur = resolvedHome;
  for (const segment of relFromHome.split(sep)) {
    if (!segment || segment === ".") continue;
    cur = join(cur, segment);
    if (isSymlinkPath(cur)) return undefined;
  }

  try {
    if (parentOfRoot !== dir && !lstatSync(parentOfRoot).isDirectory()) return undefined;
    if (!lstatSync(dir).isDirectory()) return undefined;
    if (!lstatSync(file).isFile()) return undefined;
    const realHome = realpathSync(resolvedHome);
    const realParent = parentOfRoot !== dir ? realpathSync(parentOfRoot) : realHome;
    const realDir = realpathSync(dir);
    const realFile = realpathSync(file);
    if (parentOfRoot !== dir && dirname(realDir) !== realParent) return undefined;
    if (!isPathInsideDir(realHome, realDir) || !isPathInsideDir(realDir, realFile)) return undefined;
    return realFile;
  } catch {
    return undefined;
  }
}

type LegacyBaseEntryKind = "stamp" | "handoff" | "overwrite-section" | "last-updated" | "preamble";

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

/** 流式复现旧版 Hob (74ce15f) 对历史 pi-memory MEMORY.md 的拆条与 SHA-256 哈希计算。 */
class LegacyBaseEntryEmitter {
  private fence: FenceState | null = null;
  private seenStamp = false;
  private currentKind: "stamp" | "handoff" | "last-updated" = "stamp";
  private currentLines: string[] = [];
  private overwriteStartedBody = false;
  private overwriteSkippedH1 = false;

  constructor(
    private readonly structure: DocumentStructure,
    private readonly onEntry: (entry: LegacyBaseEntry) => void,
  ) {}

  private emitEntry(contentRaw: string, kind: LegacyBaseEntryKind): void {
    const content = contentRaw.trim();
    if (!content) return;
    this.onEntry({ content, hash: sha256(content), kind });
  }

  private flushBlock(): void {
    const joined = this.currentLines.join("\n").trim();
    this.currentLines = [];
    if (!joined) return;
    if (this.seenStamp) {
      this.emitEntry(joined, this.currentKind);
    } else {
      for (const chunk of splitLegacyUnstampedMarkdown(joined)) {
        this.emitEntry(chunk, "preamble");
      }
    }
  }

  feed(line: string): void {
    const nextFence = updateFenceState(line, this.fence);
    const inFence = this.fence !== null || nextFence !== null;
    this.fence = nextFence;

    if (this.structure.isOverwriteMode) {
      if (!this.seenStamp) {
        const match = !inFence ? LOCAL_MEMORY_STAMP_RE.exec(line.trim()) : null;
        if (match) this.seenStamp = true;
        return;
      }
      if (!this.overwriteStartedBody) {
        if (line.trim() === "") return;
        if (!this.overwriteSkippedH1 && !inFence && /^#\s+/.test(line)) {
          this.overwriteSkippedH1 = true;
          return;
        }
        this.overwriteStartedBody = true;
      }
      if (!inFence && /^##\s+/.test(line) && this.currentLines.length > 0) {
        this.emitEntry(this.currentLines.join("\n"), "overwrite-section");
        this.currentLines = [line];
      } else {
        this.currentLines.push(line);
      }
      return;
    }

    const match = !inFence ? LOCAL_MEMORY_STAMP_RE.exec(line.trim()) : null;
    if (match) {
      this.flushBlock();
      this.seenStamp = true;
      this.currentKind = match[1] ? "last-updated" : match[3] ? "handoff" : "stamp";
      this.currentLines = [];
    } else {
      this.currentLines.push(line);
    }
  }

  finish(): void {
    if (this.structure.isOverwriteMode) {
      this.emitEntry(this.currentLines.join("\n"), "overwrite-section");
      this.currentLines = [];
      return;
    }
    this.flushBlock();
  }
}

function parseLegacyBaseEntries(markdown: string): LegacyBaseEntry[] {
  const normalized = markdown.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
  if (!normalized.trim()) return [];
  const lines = normalized.split("\n");
  const scanner = new DocumentStructureScanner();
  for (const line of lines) scanner.feed(line);
  const entries: LegacyBaseEntry[] = [];
  const emitter = new LegacyBaseEntryEmitter(scanner.result(), (entry) => entries.push(entry));
  for (const line of lines) emitter.feed(line);
  emitter.finish();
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

export interface LegacyConvertedMapping extends LocalMemoryIssueInfo {
  /**
   * 按 `${section}\0${convertedHash}` 组织的有序旧条目哈希队列：
   * 保留重复片段的多重性与顺序，确保分属不同旧笔记的相同片段一一对应各自来源旧笔记，不被折叠去重。
   */
  bySectionAndHash: Map<string, string[]>;
  /** 仅按 `convertedHash` 组织的旧条目哈希集合（供兼容旧调用方使用）。 */
  byHash: Map<string, Set<string>>;
  /** `.legacy-import.json` 存在且解析有效。 */
  hasMarker: boolean;
  /** 标记指向的旧版原文已丢失，需结合目标账本判断能否安全导入。 */
  missingLegacyBackup?: boolean;
}

function appendConvertedLinksForLegacyEntry(
  legacy: LegacyBaseEntry,
  bySectionAndHash: Map<string, string[]>,
  byHash: Map<string, Set<string>>,
): void {
  const addHashSet = (convertedHash: string, legacyHash: string) => {
    let set = byHash.get(convertedHash);
    if (!set) {
      set = new Set<string>();
      byHash.set(convertedHash, set);
    }
    set.add(legacyHash);
  };
  const addSectionQueue = (section: string, convertedHash: string, legacyHash: string) => {
    const key = `${section}\0${convertedHash}`;
    let list = bySectionAndHash.get(key);
    if (!list) {
      list = [];
      bySectionAndHash.set(key, list);
    }
    list.push(legacyHash);
    addHashSet(convertedHash, legacyHash);
  };

  addHashSet(legacy.hash, legacy.hash);
  const sectionChunks =
    legacy.kind === "stamp"
      ? [renderLegacySectionMarkdown("Imported Insights", legacy.content)]
      : legacy.kind === "handoff"
        ? [renderLegacySectionMarkdown("Handoff", legacy.content)]
        : splitLegacyHeadingsOrParagraphs(legacy.content).map((part) =>
            renderLegacySectionMarkdown(part.section, part.content),
          );
  const convertedDoc = sectionChunks.filter(Boolean).join("\n\n");
  if (!convertedDoc) return;
  for (const converted of parseLocalMemoryEntries(`# Memory\n\n${convertedDoc}\n`)) {
    addSectionQueue(converted.section ?? "", converted.hash, legacy.hash);
  }
}

/**
 * 计算旧版 MEMORY.md（`MEMORY.pi-memory.bak`）各条目哈希与转换后新格式条目哈希的有序映射：
 * 覆盖纯文本、`- ` 开头单行、多行笔记、清单、围栏代码块、HANDOFF 与 overwrite 章节，
 * 并保留分属不同笔记的相同片段顺序与来源映射。
 */
export function buildLegacyConvertedMapping(legacyMarkdown: string): LegacyConvertedMapping {
  const bySectionAndHash = new Map<string, string[]>();
  const byHash = new Map<string, Set<string>>();
  for (const legacy of parseLegacyBaseEntries(legacyMarkdown)) {
    appendConvertedLinksForLegacyEntry(legacy, bySectionAndHash, byHash);
  }
  return { bySectionAndHash, byHash, hasMarker: true };
}

/**
 * 计算旧版 MEMORY.md（`MEMORY.pi-memory.bak`）各条目哈希与转换后新格式条目哈希的映射：
 * 返回 `Map<convertedEntryHash, Set<legacyEntryHash>>`。
 */
export function buildLegacyConvertedHashMap(legacyMarkdown: string): Map<string, Set<string>> {
  return buildLegacyConvertedMapping(legacyMarkdown).byHash;
}

/**
 * 以 64 KB 有界分块流式读取 `.legacy-import.json` 指向的原始旧版备份（校验目录边界与 `sourceMemorySha256`），
 * 构建转换后片段 -> 来源旧条目哈希的有序映射。标记或备份不可用时显式报告错误，
 * 已清理的旧版备份单独标记，由迁移计划按目标和来源账本判断。
 */
export function readLegacyConvertedMapping(
  home: string,
  maxBytes = LOCAL_MEMORY_STREAM_MAX_BYTES,
): LegacyConvertedMapping {
  const empty = (hasMarker = false, code?: LocalMemoryIssue): LegacyConvertedMapping => ({
    bySectionAndHash: new Map(),
    byHash: new Map(),
    hasMarker,
    ...(code ? readIssue(code) : {}),
  });

  let backupFile: string;
  let expectedSha256: string;
  let auxiliary: boolean;
  try {
    // 只有确实不存在才沿用无升级历史的路径。链接、权限不足或损坏都不能当作空历史。
    if (!lstatSync(join(memoryDir(home), LEGACY_IMPORT_MARKER_FILE), { throwIfNoEntry: false })) return empty();
    const markerPath = resolveSafeLocalMemoryFile(home, LEGACY_IMPORT_MARKER_FILE);
    if (!markerPath) return empty(false, "marker_read_failed");
    const lines: string[] = [];
    const marker = forEachFileLineChunked(markerPath, (line) => lines.push(line), { maxBytes: 64 * 1024 });
    if (!marker.complete) return empty(false, "marker_read_failed");
    const parsed = JSON.parse(lines.join("\n")) as Record<string, unknown>;
    if (!parsed || parsed.version !== 1) return empty(false, "marker_read_failed");
    auxiliary = parsed.sourceFormat === "auxiliary";
    if (auxiliary && parsed.backupFile === "") return empty(true);
    if (typeof parsed.backupFile !== "string" || !LEGACY_BACKUP_NAME_RE.test(parsed.backupFile)) {
      return empty(false, "marker_read_failed");
    }
    backupFile = parsed.backupFile;
    expectedSha256 = typeof parsed.sourceMemorySha256 === "string" ? parsed.sourceMemorySha256 : "";
  } catch {
    return empty(false, "marker_read_failed");
  }

  const backupPath = resolveSafeLocalMemoryFile(home, backupFile);
  if (!backupPath) {
    // 允许已清理备份的用户沿用既有记账。存在但不是安全普通文件时不能按缺失处理。
    try {
      if (!lstatSync(join(memoryDir(home), backupFile), { throwIfNoEntry: false })) {
        return { ...empty(true), missingLegacyBackup: !auxiliary };
      }
    } catch {
      // 无法确认是否存在，也不能丢弃迁移历史。
    }
    return empty(true, "backup_read_failed");
  }

  const scanner = new DocumentStructureScanner();
  const pass1 = forEachFileLineChunked(backupPath, (line) => scanner.feed(line), {
    maxBytes,
    computeSha256: true,
  });
  if (!pass1.complete) {
    return empty(true, pass1.truncated ? "backup_too_large" : "backup_read_failed");
  }
  if (pass1.sha256 !== expectedSha256) return empty(true, "backup_checksum_failed");

  const bySectionAndHash = new Map<string, string[]>();
  const byHash = new Map<string, Set<string>>();
  const emitter = new LegacyBaseEntryEmitter(scanner.result(), (legacy) => {
    appendConvertedLinksForLegacyEntry(legacy, bySectionAndHash, byHash);
  });
  // 两次独立打开文件，实际用于构建映射的内容也必须与标记一致。
  const pass2 = forEachFileLineChunked(backupPath, (line) => emitter.feed(line), { maxBytes, computeSha256: true });
  if (!pass2.complete) {
    return empty(true, pass2.truncated ? "backup_too_large" : "backup_read_failed");
  }
  if (pass2.sha256 !== expectedSha256) return empty(true, "backup_checksum_failed");
  emitter.finish();
  return { bySectionAndHash, byHash, hasMarker: true };
}

/**
 * 读取 `.legacy-import.json` 指向的原始旧版备份（校验目录边界与 `sourceMemorySha256`），
 * 构建转换后条目哈希 -> 旧条目哈希的映射表；缺失、符号链接或校验不匹配时安全返回空映射。
 */
export function readLegacyConvertedHashMap(
  home: string,
  maxBytes = LOCAL_MEMORY_STREAM_MAX_BYTES,
): Map<string, Set<string>> {
  return readLegacyConvertedMapping(home, maxBytes).byHash;
}

export interface LocalMemoryEntriesReadResult extends LocalMemoryIssueInfo {
  entries: ParsedLocalMemoryEntry[];
  incomplete: boolean;
}

/**
 * 以 64 KB 有界分块流式读取整份 `HOB_HOME/system/memory/MEMORY.md`（不因 2 MB 阈值静默截断尾部记录）；
 * 若文件超出安全上限或读取失败，明确返回 `incomplete: true` 与原因。
 */
export function readLocalMemoryEntriesForMigration(
  home: string,
  maxBytes = LOCAL_MEMORY_STREAM_MAX_BYTES,
): LocalMemoryEntriesReadResult {
  const file = resolveSafeLocalMemoryFile(home, "MEMORY.md");
  if (!file) return { entries: [], incomplete: false };

  // 两遍分别打开文件，只有字节一致时才能用首遍扫描的结构解释第二遍的条目。
  const options = { maxBytes, computeSha256: true };
  const scanner = new DocumentStructureScanner();
  const pass1 = forEachFileLineChunked(file, (line) => scanner.feed(line), options);
  if (!pass1.complete) {
    return {
      entries: [],
      incomplete: true,
      ...readIssue(pass1.truncated ? "memory_too_large" : "memory_read_failed"),
    };
  }

  const entries: ParsedLocalMemoryEntry[] = [];
  const emitter = new LocalMemoryEntryEmitter(scanner.result(), (entry) => entries.push(entry));
  const pass2 = forEachFileLineChunked(file, (line) => emitter.feed(line), options);
  if (!pass2.complete || pass2.sha256 !== pass1.sha256) {
    return {
      entries: [],
      incomplete: true,
      ...readIssue(pass2.truncated ? "memory_too_large" : "memory_read_failed"),
    };
  }
  emitter.finish();
  return { entries, incomplete: false };
}

/** 严格只读 HOB_HOME/system/memory/MEMORY.md；显式排除 SCRATCHPAD.md、recovery/*.json、daily/*.md。 */
export function readLocalMemoryEntries(home: string, maxBytes?: number): ParsedLocalMemoryEntry[] {
  if (maxBytes !== undefined) {
    const file = resolveSafeLocalMemoryFile(home, "MEMORY.md");
    if (!file) return [];
    const raw = readUtf8BoundedLines(file, maxBytes);
    if (!raw) return [];
    return parseLocalMemoryEntries(raw);
  }
  return readLocalMemoryEntriesForMigration(home).entries;
}

const LOCAL_PROMPT_LINES = [
  "## 记忆",
  "你和用户是长期合作。用户过去的偏好、决定和约定，先用 memory_search / memory_list 查，免得让用户再说一遍；新出现的、以后还用得上的事实，用 memory_write 记下来。记忆写短一些，过时的及时改掉或删掉。",
];

export interface LocalMemoryAdapterOptions {
  home?: string;
  now?: () => number;
}

function formatLocalDateStamp(ms: number): { date: string; time: string } {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

export class LocalMemoryAdapter implements MemoryProviderAdapter {
  readonly id = "local" as const;
  readonly meta = {
    scrubEnvVars: LOCAL_SCRUB_ENV_VARS,
    defaultPriority: 0,
  };

  private readonly home?: string;
  private readonly now: () => number;

  constructor(options: LocalMemoryAdapterOptions = {}) {
    this.home = options.home;
    this.now = options.now ?? (() => Date.now());
  }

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

  onBeforeCompact(ctx: MemoryTurnContext, payload: MemoryPreCompactionPayload): void {
    if (!this.home) return;
    if (ctx.role === "worker" || ctx.chatType === "subagent" || ctx.chatType === "cron") return;
    if (payload.signal?.aborted || payload.messagesToCompact.length === 0) return;

    const notes = extractLocalPreCompactNotes(payload.messagesToCompact, {
      knownSecrets: payload.knownSecrets,
      chatType: ctx.chatType,
    });
    if (notes.length === 0) return;

    try {
      const resolvedHome = realpathSync(resolve(this.home));
      const dir = resolve(memoryDir(resolvedHome));
      // 拒绝符号链接，沿用本地记忆目录的安全边界
      if (isSymlinkPath(dir)) return;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const realDir = realpathSync(dir);
      const relDir = relative(resolvedHome, realDir);
      if (!relDir || relDir.startsWith("..") || isAbsolute(relDir)) return;

      const { date, time } = formatLocalDateStamp(this.now());
      const file = join(realDir, `${date}.md`);
      const existingStat = lstatSync(file, { throwIfNoEntry: false });
      if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) return;

      const existing = existingStat ? readUtf8BoundedLines(file, 256 * 1024) ?? "" : "";
      const fresh = notes.filter((note) => !existing.includes(note));
      if (fresh.length === 0) return;

      const header = existing.trim().length > 0 ? `\n\n## Pre-compaction Notes (${time})\n` : `# ${date}\n\n## Pre-compaction Notes (${time})\n`;
      const block = `${header}${fresh.map((note) => `- ${note}`).join("\n")}\n`;
      appendFileSync(file, block, { encoding: "utf8", mode: 0o600 });
    } catch {
      // 落盘失败静默跳过，绝不阻塞压缩
    }
  }
}

export function createLocalMemoryAdapter(options?: LocalMemoryAdapterOptions): LocalMemoryAdapter {
  return new LocalMemoryAdapter(options);
}
