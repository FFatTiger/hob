// 定期清理：设置默认值与范围校验，前后端共用。
import type { CleanupSettings, Settings } from "./types.ts";

export const CLEANUP_JOB_DAYS_MIN = 1;
export const CLEANUP_JOB_DAYS_MAX = 90;
export const CLEANUP_JOB_MAX_GB_MAX = 10_000;
export const CLEANUP_DISK_FREE_MIN = 1;
export const CLEANUP_DISK_FREE_MAX = 90;
export const CLEANUP_CACHE_DAYS = 30;
export const CLEANUP_CACHE_MAX_BYTES = 5 * 1024 * 1024 * 1024;
export const CLEANUP_BACKUP_DAYS = 30;

export const DEFAULT_CLEANUP: CleanupSettings = {
  enabled: false,
  jobWorkDays: 7,
  jobWorkMaxGb: 20,
  diskFreeMinPercent: 10,
  jobWork: true,
  cache: true,
  migrationBackups: true,
};

/** 旧设置没有 cleanup 时补上默认值；有的话只补缺的项，认不出的值退回默认。 */
export function cleanupSettings(settings?: Pick<Settings, "cleanup">): CleanupSettings {
  const saved = settings?.cleanup as Partial<CleanupSettings> | undefined;
  if (!saved) return { ...DEFAULT_CLEANUP };
  return {
    enabled: typeof saved.enabled === "boolean" ? saved.enabled : DEFAULT_CLEANUP.enabled,
    jobWorkDays: isJobWorkDays(saved.jobWorkDays) ? saved.jobWorkDays : DEFAULT_CLEANUP.jobWorkDays,
    jobWorkMaxGb: isJobWorkMaxGb(saved.jobWorkMaxGb) ? saved.jobWorkMaxGb : DEFAULT_CLEANUP.jobWorkMaxGb,
    diskFreeMinPercent: isDiskFreeMinPercent(saved.diskFreeMinPercent)
      ? saved.diskFreeMinPercent
      : DEFAULT_CLEANUP.diskFreeMinPercent,
    jobWork: typeof saved.jobWork === "boolean" ? saved.jobWork : DEFAULT_CLEANUP.jobWork,
    cache: typeof saved.cache === "boolean" ? saved.cache : DEFAULT_CLEANUP.cache,
    migrationBackups: typeof saved.migrationBackups === "boolean"
      ? saved.migrationBackups
      : DEFAULT_CLEANUP.migrationBackups,
  };
}

export function isJobWorkDays(value: unknown): value is number {
  return (
    typeof value === "number"
    && Number.isInteger(value)
    && value >= CLEANUP_JOB_DAYS_MIN
    && value <= CLEANUP_JOB_DAYS_MAX
  );
}

export function isJobWorkMaxGb(value: unknown): value is number {
  return (
    typeof value === "number"
    && Number.isFinite(value)
    && value > 0
    && value <= CLEANUP_JOB_MAX_GB_MAX
  );
}

export function isDiskFreeMinPercent(value: unknown): value is number {
  return (
    typeof value === "number"
    && Number.isInteger(value)
    && value >= CLEANUP_DISK_FREE_MIN
    && value <= CLEANUP_DISK_FREE_MAX
  );
}
