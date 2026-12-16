import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CompactionReason } from "./guard.ts";

/** 摘要生成方式闭集（A52）。 */
export type CompactionSummaryKind = "model" | "fallback" | "none";

/** 压缩尝试结果闭集（A52）。 */
export type CompactionRecordOutcome = "committed" | "fallback" | "aborted" | "failed" | "skipped";

/** 失败/跳过原因闭集 + other（A52）。 */
export type CompactionRecordFailureKind =
  | "model_error"
  | "provider_error"
  | "truncated"
  | "empty"
  | "refusal"
  | "timeout"
  | "user_aborted"
  | "session_closed"
  | "anti_growth"
  | "gate_blocked"
  | "structural_no_op"
  | "fallback_failed"
  | "other";

/** 压缩有效性判定状态（由下一次服务商真实输入 token 回填，A36/A52）。 */
export type CompactionEffectiveness = "pending" | "effective" | "ineffective" | "not_applicable";

/**
 * 单次压缩的结构化记录（A52）：
 * 只保存数字、时间戳、模型标识和闭集分类标签，不含任何对话正文或敏感信息；
 * 落盘在会话文件旁的 `.compaction.ndjson`，不进模型上下文，也不显示在对话列表。
 */
export interface CompactionRecord {
  id: string;
  at: string;
  reason: CompactionReason;
  model?: string;
  tokensBefore: number;
  tokensAfter?: number;
  realInputTokensAfter?: number;
  replacedTokens?: number;
  summaryTokens?: number;
  summaryKind: CompactionSummaryKind;
  outcome: CompactionRecordOutcome;
  failureKind?: CompactionRecordFailureKind;
  durationMs: number;
  effective: CompactionEffectiveness;
}

export interface CompactionVerificationUpdate {
  recordId: string;
  at: string;
  effective: "effective" | "ineffective";
  realInputTokensAfter: number;
}

type CompactionLogLine =
  | ({ kind: "attempt" } & CompactionRecord)
  | ({ kind: "verification" } & CompactionVerificationUpdate);

/**
 * 根据会话文件路径推导对应的压缩记录文件路径（与会话同目录，后缀为 `.compaction.ndjson`）。
 * 不用 `.jsonl` 后缀，避免被群成员扫描（`store.ts` / `usage.ts`）误当成成员会话文件。
 */
export function compactionLogPath(sessionFile: string): string {
  if (sessionFile.endsWith(".jsonl")) {
    return `${sessionFile.slice(0, -".jsonl".length)}.compaction.ndjson`;
  }
  return `${sessionFile}.compaction.ndjson`;
}

export function createCompactionRecordId(): string {
  return randomUUID();
}

function appendLogLine(sessionFile: string | undefined, line: CompactionLogLine): void {
  if (!sessionFile) return;
  try {
    const file = compactionLogPath(sessionFile);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(line)}\n`, "utf8");
  } catch {
    // 诊断记录写盘失败绝不影响压缩主流程
  }
}

/** 追加一条压缩尝试记录到会话旁的 `.compaction.ndjson`。 */
export function appendCompactionRecord(
  sessionFile: string | undefined,
  record: CompactionRecord,
): void {
  appendLogLine(sessionFile, { kind: "attempt", ...record });
}

/** 追加一条压缩有效性核验结果（由下一次真实 provider usage 回填）。 */
export function appendCompactionVerification(
  sessionFile: string | undefined,
  update: CompactionVerificationUpdate,
): void {
  appendLogLine(sessionFile, { kind: "verification", ...update });
}

/**
 * 读取会话旁的压缩记录，并将后续的有效性核验行折叠回对应的记录上。
 */
export function readCompactionRecords(sessionFile: string): CompactionRecord[] {
  const file = compactionLogPath(sessionFile);
  if (!existsSync(file)) return [];
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const records: CompactionRecord[] = [];
  const byId = new Map<string, CompactionRecord>();

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const obj = parsed as Record<string, unknown>;
    if (obj.kind === "verification") {
      const recordId = typeof obj.recordId === "string" ? obj.recordId : "";
      const target = recordId ? byId.get(recordId) : undefined;
      if (
        target &&
        (obj.effective === "effective" || obj.effective === "ineffective") &&
        typeof obj.realInputTokensAfter === "number" &&
        Number.isFinite(obj.realInputTokensAfter)
      ) {
        target.effective = obj.effective;
        target.realInputTokensAfter = obj.realInputTokensAfter;
      }
      continue;
    }
    if (obj.kind === "attempt" && typeof obj.id === "string") {
      const { kind: _kind, ...rest } = obj;
      const rec = rest as unknown as CompactionRecord;
      records.push(rec);
      byId.set(rec.id, rec);
    }
  }
  return records;
}
