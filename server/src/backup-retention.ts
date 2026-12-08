import type { BackupRetentionSettings } from "../../shared/types.ts";

const REGULAR_RE = /^hob-backup-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?(Z)?\.tar\.gz(\.enc)?$/;
const PRE_RESTORE_RE = /^hob-backup-pre-restore-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?(Z)?\.tar\.gz(\.enc)?$/;

export const PRE_RESTORE_KEEP_COUNT = 3;

export interface ParsedBackupName {
  name: string;
  date: Date;
  encrypted: boolean;
  preRestore: boolean;
}

export function formatBackupFilename(date: Date, encrypted: boolean, preRestore = false): string {
  const iso = date.toISOString(); // 2026-12-07T04:00:00.123Z
  const stamp = iso.replace(/[:.]/g, "-"); // 2026-12-07T04-00-00-123Z
  const prefix = preRestore ? "hob-backup-pre-restore-" : "hob-backup-";
  const ext = encrypted ? ".tar.gz.enc" : ".tar.gz";
  return `${prefix}${stamp}${ext}`;
}

export function parseBackupFilename(name: string): ParsedBackupName | null {
  const regular = REGULAR_RE.exec(name);
  const match = regular ?? PRE_RESTORE_RE.exec(name);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, ms, _z, enc] = match;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.${ms ?? "000"}Z`;
  const msTime = Date.parse(iso);
  if (!Number.isFinite(msTime)) return null;
  return {
    name,
    date: new Date(msTime),
    encrypted: Boolean(enc),
    preRestore: !regular,
  };
}

function zonedParts(date: Date, timezone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day") };
}

function dayKey(date: Date, timezone: string): string {
  const { year, month, day } = zonedParts(date, timezone);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function monthKey(date: Date, timezone: string): string {
  const { year, month } = zonedParts(date, timezone);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

/** ISO 8601 week key (YYYY-Www) calculated from local calendar date in timezone. */
function weekKey(date: Date, timezone: string): string {
  const { year, month, day } = zonedParts(date, timezone);
  const utc = new Date(Date.UTC(year, month - 1, day));
  const weekday = utc.getUTCDay() || 7; // 1 (Mon) .. 7 (Sun)
  utc.setUTCDate(utc.getUTCDate() + 4 - weekday);
  const isoYear = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil((((utc.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
}

export interface RetentionPlan {
  keep: string[];
  remove: string[];
}

/**
 * Borg 风格的保留轮换：
 * - 定期备份（`hob-backup-<时间>.tar.gz(.enc)`）：最近 keepDaily 天各留最新一份，再加 keepWeekly 周、keepMonthly 月各最新一份；
 * - 恢复前备份（`hob-backup-pre-restore-*`）：单独保留最近 keepPreRestore 份（默认 3 份）；
 * - 其他文件一律不删。
 */
export function planBackupRetention(
  names: string[],
  retention: BackupRetentionSettings,
  timezone = "UTC",
  keepPreRestore = PRE_RESTORE_KEEP_COUNT,
): RetentionPlan {
  const regular: ParsedBackupName[] = [];
  const preRestores: ParsedBackupName[] = [];
  for (const name of names) {
    const parsed = parseBackupFilename(name);
    if (!parsed) continue;
    if (parsed.preRestore) preRestores.push(parsed);
    else regular.push(parsed);
  }
  regular.sort((a, b) => b.date.getTime() - a.date.getTime() || b.name.localeCompare(a.name));
  preRestores.sort((a, b) => b.date.getTime() - a.date.getTime() || b.name.localeCompare(a.name));

  const keepSet = new Set<string>();
  const keptDays = new Set<string>();
  const keptWeeks = new Set<string>();
  const keptMonths = new Set<string>();

  if (retention.keepDaily > 0) {
    for (const item of regular) {
      const key = dayKey(item.date, timezone);
      if (keptDays.has(key)) continue;
      if (keptDays.size >= retention.keepDaily) break;
      keptDays.add(key);
      keepSet.add(item.name);
    }
  }

  if (retention.keepWeekly > 0) {
    for (const item of regular) {
      const key = weekKey(item.date, timezone);
      if (keptWeeks.has(key)) continue;
      if (keptWeeks.size >= retention.keepWeekly) break;
      keptWeeks.add(key);
      keepSet.add(item.name);
    }
  }

  if (retention.keepMonthly > 0) {
    for (const item of regular) {
      const key = monthKey(item.date, timezone);
      if (keptMonths.has(key)) continue;
      if (keptMonths.size >= retention.keepMonthly) break;
      keptMonths.add(key);
      keepSet.add(item.name);
    }
  }

  const keepRegular = regular.filter((item) => keepSet.has(item.name)).map((item) => item.name);
  const removeRegular = regular.filter((item) => !keepSet.has(item.name)).map((item) => item.name);

  const keepPre = preRestores.slice(0, Math.max(0, keepPreRestore)).map((item) => item.name);
  const removePre = preRestores.slice(Math.max(0, keepPreRestore)).map((item) => item.name);

  return {
    keep: [...keepRegular, ...keepPre],
    remove: [...removeRegular, ...removePre],
  };
}

/** 仅计算恢复前备份（hob-backup-pre-restore-*）需要删除的旧文件，保留最近 keepCount 份。 */
export function planPreRestoreRetention(names: string[], keepCount = PRE_RESTORE_KEEP_COUNT): RetentionPlan {
  const preRestores: ParsedBackupName[] = [];
  for (const name of names) {
    const parsed = parseBackupFilename(name);
    if (parsed && parsed.preRestore) preRestores.push(parsed);
  }
  preRestores.sort((a, b) => b.date.getTime() - a.date.getTime() || b.name.localeCompare(a.name));
  return {
    keep: preRestores.slice(0, Math.max(0, keepCount)).map((i) => i.name),
    remove: preRestores.slice(Math.max(0, keepCount)).map((i) => i.name),
  };
}
