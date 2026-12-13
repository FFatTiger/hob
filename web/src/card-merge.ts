import type { CardRecord } from "../../shared/types.ts";

/**
 * 卡片统一合并入口（WS、SSE、分页、PATCH 和 POST 响应全部走这里）：
 * - 助手卡的「已提交（done）」只能往前走，绝不退回 open；
 * - 旧版本号一律丢弃；没有版本号的旧记录按更新时间兜底。
 */
export function mergeCardRecord(existing: CardRecord | undefined, incoming: CardRecord): CardRecord {
  if (!existing) return incoming;
  if (existing.owner.type === "assistant" && existing.status === "done" && incoming.status !== "done") {
    return existing;
  }
  const ev = typeof existing.version === "number" ? existing.version : 0;
  const iv = typeof incoming.version === "number" ? incoming.version : 0;
  if (ev > 0 || iv > 0) {
    if (iv < ev) return existing;
    if (iv > ev) return incoming;
    if (existing.status === "open" && incoming.status === "done") return incoming;
    const eAt = existing.updatedAt ?? existing.createdAt ?? "";
    const iAt = incoming.updatedAt ?? incoming.createdAt ?? "";
    return iAt > eAt ? incoming : existing;
  }
  if (existing.status === "open" && incoming.status === "done") return incoming;
  const eAt = existing.updatedAt ?? existing.createdAt ?? "";
  const iAt = incoming.updatedAt ?? incoming.createdAt ?? "";
  if (iAt < eAt) return existing;
  return incoming;
}

export function mergeCardList(base: Record<string, CardRecord>, list: CardRecord[] | undefined): Record<string, CardRecord> {
  if (!list || !list.length) return base;
  let next: Record<string, CardRecord> | null = null;
  for (const incoming of list) {
    const prev = (next ?? base)[incoming.id];
    const merged = mergeCardRecord(prev, incoming);
    if (merged !== prev) {
      if (!next) next = { ...base };
      next[incoming.id] = merged;
    }
  }
  return next ?? base;
}
