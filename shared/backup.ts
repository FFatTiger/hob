import type { BackupCategory, BackupRetentionSettings, BackupSettings } from "./types.ts";

export const BACKUP_CATEGORIES: readonly BackupCategory[] = [
  "conversations",
  "knowledge",
  "avatars",
  "skills",
  "apps",
  "settings",
];

export const DEFAULT_BACKUP_RETENTION: BackupRetentionSettings = {
  keepDaily: 7,
  keepWeekly: 4,
  keepMonthly: 6,
};

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  enabled: false,
  time: "04:00",
  encrypt: true,
  categories: [...BACKUP_CATEGORIES],
  includeAssistantWork: false,
  includeJobWork: false,
  targetType: "local",
  local: { path: "" },
  sftp: { host: "", port: 22, user: "", remoteDir: "", auth: "key" },
  s3: { endpoint: "", bucket: "", prefix: "hob-backups/", region: "us-east-1" },
  webdav: { url: "", user: "" },
  retention: { ...DEFAULT_BACKUP_RETENTION },
};

export type BackupMissingField =
  | "password"
  | "localPath"
  | "sftpHost"
  | "sftpUser"
  | "sftpRemoteDir"
  | "sftpKey"
  | "sftpPassword"
  | "s3Endpoint"
  | "s3Bucket"
  | "s3AccessKey"
  | "s3SecretKey"
  | "webdavUrl";

export function missingBackupFields(
  settings: BackupSettings,
  secrets: {
    password?: boolean;
    sshPassword?: boolean;
    sshKey?: boolean;
    s3AccessKey?: boolean;
    s3SecretKey?: boolean;
  },
): BackupMissingField[] {
  const missing: BackupMissingField[] = [];
  if (settings.targetType === "local") {
    if (!settings.local.path.trim()) missing.push("localPath");
  } else if (settings.targetType === "sftp") {
    if (!settings.sftp.host.trim()) missing.push("sftpHost");
    if (!settings.sftp.user.trim()) missing.push("sftpUser");
    if (!settings.sftp.remoteDir.trim()) missing.push("sftpRemoteDir");
    if (settings.sftp.auth === "key" && !secrets.sshKey) missing.push("sftpKey");
    if (settings.sftp.auth === "password" && !secrets.sshPassword) missing.push("sftpPassword");
  } else if (settings.targetType === "s3") {
    if (!settings.s3.endpoint.trim()) missing.push("s3Endpoint");
    if (!settings.s3.bucket.trim()) missing.push("s3Bucket");
    if (!secrets.s3AccessKey) missing.push("s3AccessKey");
    if (!secrets.s3SecretKey) missing.push("s3SecretKey");
  } else if (settings.targetType === "webdav") {
    if (!settings.webdav.url.trim()) missing.push("webdavUrl");
  }
  if (settings.encrypt && !secrets.password) {
    missing.push("password");
  }
  return missing;
}

export function isBackupClockTime(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim());
}

export function isBackupRetentionCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 365;
}

export function normalizeBackupSettings(raw: unknown, base: BackupSettings = DEFAULT_BACKUP_SETTINGS): BackupSettings {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<BackupSettings>;
  const local = (input.local && typeof input.local === "object" ? input.local : {}) as Partial<BackupSettings["local"]>;
  const sftp = (input.sftp && typeof input.sftp === "object" ? input.sftp : {}) as Partial<BackupSettings["sftp"]>;
  const s3 = (input.s3 && typeof input.s3 === "object" ? input.s3 : {}) as Partial<BackupSettings["s3"]>;
  const webdav = (input.webdav && typeof input.webdav === "object" ? input.webdav : {}) as Partial<BackupSettings["webdav"]>;
  const retention = (input.retention && typeof input.retention === "object" ? input.retention : {}) as Partial<BackupRetentionSettings>;
  const targetType =
    input.targetType === "local" ||
    input.targetType === "sftp" ||
    input.targetType === "s3" ||
    input.targetType === "webdav"
      ? input.targetType
      : base.targetType;
  const auth = sftp.auth === "key" || sftp.auth === "password" ? sftp.auth : base.sftp.auth;
  const port = typeof sftp.port === "number" && Number.isInteger(sftp.port) && sftp.port >= 1 && sftp.port <= 65535
    ? sftp.port
    : base.sftp.port;
  const categories = Array.isArray(input.categories)
    ? [...new Set(input.categories.filter((c): c is BackupCategory => BACKUP_CATEGORIES.includes(c)))]
    : [...base.categories];

  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : base.enabled,
    time: isBackupClockTime(input.time) ? input.time.trim() : base.time,
    encrypt: typeof input.encrypt === "boolean" ? input.encrypt : base.encrypt,
    categories,
    includeAssistantWork: typeof input.includeAssistantWork === "boolean" ? input.includeAssistantWork : base.includeAssistantWork,
    includeJobWork: typeof input.includeJobWork === "boolean" ? input.includeJobWork : base.includeJobWork,
    targetType,
    local: {
      path: typeof local.path === "string" ? local.path.trim() : base.local.path,
    },
    sftp: {
      host: typeof sftp.host === "string" ? sftp.host.trim() : base.sftp.host,
      port,
      user: typeof sftp.user === "string" ? sftp.user.trim() : base.sftp.user,
      remoteDir: typeof sftp.remoteDir === "string" ? sftp.remoteDir.trim() : base.sftp.remoteDir,
      auth,
      ...(typeof sftp.hostFingerprint === "string" && sftp.hostFingerprint.trim()
        ? { hostFingerprint: sftp.hostFingerprint.trim() }
        : {}),
      ...(typeof sftp.hostKey === "string" && sftp.hostKey.trim()
        ? { hostKey: sftp.hostKey.trim() }
        : {}),
    },
    s3: {
      endpoint: typeof s3.endpoint === "string" ? s3.endpoint.trim() : base.s3.endpoint,
      bucket: typeof s3.bucket === "string" ? s3.bucket.trim() : base.s3.bucket,
      prefix: typeof s3.prefix === "string" ? s3.prefix.trim() : base.s3.prefix,
      region: typeof s3.region === "string" && s3.region.trim() ? s3.region.trim() : base.s3.region,
    },
    webdav: {
      url: typeof webdav.url === "string" ? webdav.url.trim() : base.webdav.url,
      user: typeof webdav.user === "string" ? webdav.user.trim() : base.webdav.user,
      ...(typeof webdav.certFingerprint === "string" && webdav.certFingerprint.trim()
        ? { certFingerprint: webdav.certFingerprint.trim() }
        : {}),
    },
    retention: {
      keepDaily: isBackupRetentionCount(retention.keepDaily) ? retention.keepDaily : base.retention.keepDaily,
      keepWeekly: isBackupRetentionCount(retention.keepWeekly) ? retention.keepWeekly : base.retention.keepWeekly,
      keepMonthly: isBackupRetentionCount(retention.keepMonthly) ? retention.keepMonthly : base.retention.keepMonthly,
    },
  };
}

export function formatBackupBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return index === 0 ? `${Math.round(value)} B` : `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[index]}`;
}

/** 失败记录只在总开关开着，且比最近一次成功、最近一次改设置、最近一次开开关都更晚时才有效。 */
export function isRecentFailureActive(params: {
  enabled: boolean;
  lastError?: string;
  lastErrorAt?: string;
  lastSuccessAt?: string;
  lastConfigChangedAt?: string;
  lastEnabledAt?: string;
}): boolean {
  if (!params.enabled || !params.lastError) return false;
  const errMs = Date.parse(params.lastErrorAt ?? "");
  if (!Number.isFinite(errMs)) return false;
  for (const boundary of [params.lastSuccessAt, params.lastConfigChangedAt, params.lastEnabledAt]) {
    if (!boundary) continue;
    const ms = Date.parse(boundary);
    if (Number.isFinite(ms) && errMs <= ms) return false;
  }
  return true;
}
