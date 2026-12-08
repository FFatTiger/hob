// 设置 → 存储与备份（票 369）：磁盘统计、按类别勾选备份与自动清理、定时备份配置与恢复、定时清理配置。
import { useEffect, useRef, useState } from "react";
import {
  BACKUP_CATEGORIES,
  DEFAULT_BACKUP_SETTINGS,
  formatBackupBytes,
  missingBackupFields,
  type BackupMissingField,
} from "../../../shared/backup.ts";
import {
  CLEANUP_DISK_FREE_MAX,
  CLEANUP_DISK_FREE_MIN,
  CLEANUP_JOB_DAYS_MAX,
  CLEANUP_JOB_DAYS_MIN,
  CLEANUP_JOB_MAX_GB_MAX,
  cleanupSettings,
} from "../../../shared/cleanup.ts";
import { t } from "../../../shared/i18n.ts";
import type {
  BackupArchiveInfo,
  BackupCategory,
  BackupInspectResult,
  BackupSettings,
  BackupTargetType,
  BackupTestResult,
  BackupView,
  CleanupRunResult,
  CleanupSettings,
  StorageCategoryKey,
} from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import {
  cancelBackupRestore,
  downloadBackupRecoveryKit,
  getState,
  inspectBackupArchive,
  loadBackup,
  loadBackupArchives,
  loadStorage,
  refreshStorage,
  runBackup,
  runStorageCleanup,
  saveBackup,
  saveSettings,
  setNotice,
  stageBackupRestore,
  testBackup,
  useApp,
} from "../store.ts";
import { fmtBytes, fmtWhen } from "../util.ts";
import { Disclosure } from "./Disclosure.tsx";
import { SaveMessage, useSaveMessage } from "./SaveMessage.tsx";
import { Group, PageHead, SaveRow, Seg } from "./SettingsParts.tsx";

const TABLE_ROWS: readonly StorageCategoryKey[] = [
  "conversations",
  "knowledge",
  "avatars",
  "skills",
  "apps",
  "settings",
  "assistantWork",
  "jobWork",
  "cache",
  "backups",
  "other",
];

const BACKUP_CATEGORY_SET = new Set<string>(BACKUP_CATEGORIES);

function isBackupCategory(key: StorageCategoryKey): key is BackupCategory {
  return BACKUP_CATEGORY_SET.has(key);
}

function categoryLabel(key: StorageCategoryKey): string {
  switch (key) {
    case "conversations": return t("对话和任务记录");
    case "knowledge": return t("知识库");
    case "avatars": return t("头像和形象");
    case "skills": return t("技能");
    case "apps": return t("应用");
    case "settings": return t("设置和密钥");
    case "assistantWork": return t("助手工作目录");
    case "jobWork": return t("任务工作目录");
    case "cache": return t("缓存");
    case "backups": return t("迁移留下的旧备份");
    case "other": return t("其他");
  }
}

function computedAgoText(iso: string): string {
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
  if (mins < 1) return t("刚刚统计");
  return t("{n} 分钟前统计", { n: mins });
}

function cleanupSummaryText(result: CleanupRunResult): string {
  return t("清理了 {jobs} 个任务目录，共释放 {bytes}", {
    jobs: result.jobsCleaned,
    bytes: fmtBytes(result.totalBytesFreed),
  });
}

function formatTestMessage(result: Extract<BackupTestResult, { ok: true }>): string | undefined {
  if (result.uploadMode === "chunked") return t("支持流式上传");
  if (result.uploadMode === "buffered") return t("需要先写临时文件，备份时会临时占用一份包大小的磁盘");
  return result.message;
}

function NumberSettingInput({
  value,
  min,
  max,
  ariaLabel,
  disabled,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  ariaLabel: string;
  disabled?: boolean;
  onCommit: (next: number) => Promise<boolean>;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);

  const commit = async () => {
    const parsed = Number(text.trim());
    if (!Number.isFinite(parsed) || parsed === value) {
      if (!Number.isFinite(parsed)) setText(String(value));
      return;
    }
    const ok = await onCommit(parsed);
    if (!ok) setText(String(value));
  };

  return (
    <div className="field storage-num">
      <input
        type="number"
        min={min}
        max={max}
        aria-label={ariaLabel}
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
    </div>
  );
}

export function StorageBackupSettingsSection() {
  const s = useApp();
  const { stats, refreshing, cleaning, lastResult, error: storageError } = s.storage;
  const cleanup = cleanupSettings(s.settings.settings);
  const [cleanupSaveMessage, setCleanupSaveMessage] = useSaveMessage();
  const [cleanupSaving, setCleanupSaving] = useState(false);

  const [view, setView] = useState<BackupView | null>(null);
  const [draft, setDraft] = useState<BackupSettings>(DEFAULT_BACKUP_SETTINGS);
  const [password, setPassword] = useState("");
  const [sshPassword, setSshPassword] = useState("");
  const [sshKey, setSshKey] = useState("");
  const [s3AccessKey, setS3AccessKey] = useState("");
  const [s3SecretKey, setS3SecretKey] = useState("");
  const [webdavPassword, setWebdavPassword] = useState("");

  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<BackupTestResult | null>(null);
  const [runFeedback, setRunFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [backupDetailsOpen, setBackupDetailsOpen] = useState(false);
  const [pendingEnable, setPendingEnable] = useState(false);
  const [enablePrompt, setEnablePrompt] = useState<string | null>(null);
  const [missingFields, setMissingFields] = useState<BackupMissingField[]>([]);
  const backupConfigRef = useRef<HTMLDivElement>(null);

  // 恢复面板状态
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [archives, setArchives] = useState<BackupArchiveInfo[] | null>(null);
  const [archivesError, setArchivesError] = useState<string | null>(null);
  const [archivesBusy, setArchivesBusy] = useState(false);
  const [selectedArchive, setSelectedArchive] = useState<string | null>(null);
  const [restorePassword, setRestorePassword] = useState("");
  const [inspected, setInspected] = useState<BackupInspectResult | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [selectedCats, setSelectedCats] = useState<BackupCategory[]>([...BACKUP_CATEGORIES]);
  const [confirmNewer, setConfirmNewer] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const applyView = (next: BackupView, syncDraft: boolean) => {
    setView(next);
    if (syncDraft) {
      setDraft(next.settings);
    } else {
      setDraft((prev) => ({
        ...prev,
        enabled: next.settings.enabled,
        categories: next.settings.categories,
        includeAssistantWork: next.settings.includeAssistantWork,
        includeJobWork: next.settings.includeJobWork,
      }));
    }
    setRunning(next.status.running);
  };

  useEffect(() => {
    void loadStorage();
  }, []);

  useEffect(() => {
    let live = true;
    void loadBackup()
      .then((v) => {
        if (!live) return;
        const firstLoad = view === null;
        applyView(v, firstLoad);
        if (firstLoad && v.settings.enabled) setBackupDetailsOpen(true);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (live) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      live = false;
    };
  }, [s.backupTick, s.settings.revision]);

  const effectiveRevision = view ? Math.max(view.revision, s.settings.revision) : s.settings.revision;

  const envTarget = view?.envOverrides.target ?? false;
  const envPath = view?.envOverrides.path ?? false;
  const envPassword = view?.envOverrides.password ?? false;
  const backupEnabled = Boolean(view?.settings.enabled);

  const secretInputs = () => ({
    ...(password ? { password } : {}),
    ...(sshPassword ? { sshPassword } : {}),
    ...(sshKey ? { sshKey } : {}),
    ...(s3AccessKey ? { s3AccessKey } : {}),
    ...(s3SecretKey ? { s3SecretKey } : {}),
    ...(webdavPassword ? { webdavPassword } : {}),
  });

  const currentMissingFields = (candidate: BackupSettings): BackupMissingField[] => {
    const effective = envTarget
      ? { ...candidate, targetType: view?.settings.targetType ?? candidate.targetType, local: view?.settings.local ?? candidate.local }
      : candidate;
    return missingBackupFields(effective, {
      password: envPassword || Boolean(password) || Boolean(view?.secretsConfigured.password),
      sshPassword: Boolean(sshPassword) || Boolean(view?.secretsConfigured.sshPassword),
      sshKey: Boolean(sshKey) || Boolean(view?.secretsConfigured.sshKey),
      s3AccessKey: Boolean(s3AccessKey) || Boolean(view?.secretsConfigured.s3AccessKey),
      s3SecretKey: Boolean(s3SecretKey) || Boolean(view?.secretsConfigured.s3SecretKey),
    });
  };

  const clearFieldMissing = (field: BackupMissingField) => {
    setMissingFields((prev) => (prev.includes(field) ? prev.filter((item) => item !== field) : prev));
  };

  const isInvalid = (field: BackupMissingField) => missingFields.includes(field);

  const updateCleanup = async (patch: Partial<CleanupSettings>): Promise<boolean> => {
    if (patch.jobWorkDays !== undefined && (!Number.isInteger(patch.jobWorkDays) || patch.jobWorkDays < CLEANUP_JOB_DAYS_MIN || patch.jobWorkDays > CLEANUP_JOB_DAYS_MAX)) {
      setCleanupSaveMessage(t("保留天数须为 {min}–{max} 的整数。", { min: CLEANUP_JOB_DAYS_MIN, max: CLEANUP_JOB_DAYS_MAX }));
      return false;
    }
    if (patch.jobWorkMaxGb !== undefined && (!Number.isFinite(patch.jobWorkMaxGb) || patch.jobWorkMaxGb <= 0 || patch.jobWorkMaxGb > CLEANUP_JOB_MAX_GB_MAX)) {
      setCleanupSaveMessage(t("工作目录合计上限须大于 0 且不超过 {max} GB。", { max: CLEANUP_JOB_MAX_GB_MAX }));
      return false;
    }
    if (patch.diskFreeMinPercent !== undefined && (!Number.isInteger(patch.diskFreeMinPercent) || patch.diskFreeMinPercent < CLEANUP_DISK_FREE_MIN || patch.diskFreeMinPercent > CLEANUP_DISK_FREE_MAX)) {
      setCleanupSaveMessage(t("磁盘剩余下限须为 {min}–{max} 的整数。", { min: CLEANUP_DISK_FREE_MIN, max: CLEANUP_DISK_FREE_MAX }));
      return false;
    }
    setCleanupSaving(true);
    const ok = await saveSettings({ cleanup: patch });
    setCleanupSaving(false);
    setCleanupSaveMessage(ok ? t("已保存") : getState().notice ?? t("保存失败，请重试。"));
    return ok;
  };

  async function onToggleBackupMaster() {
    if (!view || busy) return;
    if (view.settings.enabled) {
      setPendingEnable(false);
      setEnablePrompt(null);
      setMissingFields([]);
      setBusy(true);
      setSaveError(null);
      try {
        const next = await saveBackup({
          revision: effectiveRevision,
          backup: { ...view.settings, enabled: false },
        });
        applyView(next, false);
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
      return;
    }

    const missing = currentMissingFields(draft);
    if (missing.length > 0) {
      setMissingFields(missing);
      setEnablePrompt(t("填好备份目标和口令后才能开启"));
      setPendingEnable(true);
      setBackupDetailsOpen(true);
      setSaveError(null);
      requestAnimationFrame(() => {
        backupConfigRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      });
      return;
    }

    setBusy(true);
    setSaved(false);
    setSaveError(null);
    try {
      const next = await saveBackup({
        revision: effectiveRevision,
        backup: { ...draft, enabled: true },
        secrets: secretInputs(),
      });
      applyView(next, true);
      setPassword("");
      setSshPassword("");
      setSshKey("");
      setS3AccessKey("");
      setS3SecretKey("");
      setWebdavPassword("");
      setPendingEnable(false);
      setEnablePrompt(null);
      setMissingFields([]);
      setSaved(true);
    } catch (error) {
      setBackupDetailsOpen(true);
      setSaveError(error instanceof Error ? error.message : String(error));
      requestAnimationFrame(() => {
        backupConfigRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      });
    } finally {
      setBusy(false);
    }
  }

  async function onToggleBackupRow(key: StorageCategoryKey) {
    if (!view || !view.settings.enabled || busy) return;
    const base = view.settings;
    let nextBackup: BackupSettings;
    if (isBackupCategory(key)) {
      const has = base.categories.includes(key);
      const nextCats = has ? base.categories.filter((c) => c !== key) : [...base.categories, key];
      nextBackup = { ...base, categories: nextCats };
    } else if (key === "assistantWork") {
      nextBackup = { ...base, includeAssistantWork: !base.includeAssistantWork };
    } else if (key === "jobWork") {
      nextBackup = { ...base, includeJobWork: !base.includeJobWork };
    } else {
      return;
    }

    setBusy(true);
    setSaveError(null);
    try {
      const next = await saveBackup({
        revision: effectiveRevision,
        backup: nextBackup,
      });
      applyView(next, false);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function onSave(overrideDraft?: BackupSettings) {
    if (!view || busy) return;
    const baseDraft = overrideDraft ?? draft;
    const targetDraft: BackupSettings = pendingEnable && !overrideDraft
      ? { ...baseDraft, enabled: true }
      : baseDraft;

    if (targetDraft.enabled) {
      const missing = currentMissingFields(targetDraft);
      if (missing.length > 0) {
        setMissingFields(missing);
        setEnablePrompt(t("填好备份目标和口令后才能开启"));
        setSaveError(null);
        return;
      }
    }

    setBusy(true);
    setSaved(false);
    setSaveError(null);
    try {
      const next = await saveBackup({
        revision: effectiveRevision,
        backup: targetDraft,
        secrets: secretInputs(),
      });
      applyView(next, true);
      setPassword("");
      setSshPassword("");
      setSshKey("");
      setS3AccessKey("");
      setS3SecretKey("");
      setWebdavPassword("");
      setPendingEnable(false);
      setEnablePrompt(null);
      setMissingFields([]);
      setSaved(true);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function onTest() {
    if (!view || busy) return;
    setBusy(true);
    setTestResult(null);
    try {
      const result = await testBackup({ backup: draft, secrets: secretInputs() });
      setTestResult(result);
    } catch (error) {
      setTestResult({ ok: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  }

  async function onTrustFingerprint(fingerprint: string, hostKey: string) {
    const nextDraft: BackupSettings = {
      ...draft,
      sftp: { ...draft.sftp, hostFingerprint: fingerprint, hostKey },
    };
    setDraft(nextDraft);
    setTestResult(null);
    await onSave(nextDraft);
  }

  async function onTrustCertFingerprint(fingerprint: string) {
    const nextDraft: BackupSettings = {
      ...draft,
      webdav: { ...draft.webdav, certFingerprint: fingerprint },
    };
    setDraft(nextDraft);
    setTestResult(null);
    await onSave(nextDraft);
  }

  async function onRunNow() {
    if (running || busy) return;
    setRunning(true);
    setRunFeedback(null);
    try {
      const res = await runBackup();
      applyView(res.view, false);
      setRunFeedback({
        ok: true,
        text: t("备份已完成：{name}（{size}）", {
          name: res.archiveName ?? "",
          size: formatBackupBytes(res.size ?? 0),
        }),
      });
    } catch (error) {
      setRunFeedback({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setRunning(false);
    }
  }

  async function onDownloadRecoveryKit() {
    try {
      const text = await downloadBackupRecoveryKit();
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "hob-recovery-kit.txt";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }

  async function refreshArchives() {
    setArchivesBusy(true);
    setArchivesError(null);
    try {
      const res = await loadBackupArchives();
      setArchives(res.archives);
    } catch (error) {
      setArchivesError(error instanceof Error ? error.message : String(error));
    } finally {
      setArchivesBusy(false);
    }
  }

  function onToggleRestore() {
    const next = !restoreOpen;
    setRestoreOpen(next);
    if (next && archives === null) {
      void refreshArchives();
    }
  }

  function onSelectArchive(name: string) {
    setSelectedArchive(name);
    setInspected(null);
    setInspectError(null);
    setRestoreError(null);
    setConfirmNewer(false);
  }

  async function onInspectArchive() {
    if (!selectedArchive || inspectBusy) return;
    setInspectBusy(true);
    setInspectError(null);
    setInspected(null);
    try {
      const res = await inspectBackupArchive(selectedArchive, restorePassword || undefined);
      setInspected(res);
      setSelectedCats([...res.manifest.categories]);
      setConfirmNewer(false);
    } catch (error) {
      setInspectError(error instanceof Error ? error.message : String(error));
    } finally {
      setInspectBusy(false);
    }
  }

  function toggleCategory(cat: BackupCategory) {
    setSelectedCats((prev) =>
      prev.includes(cat) ? prev.filter((item) => item !== cat) : [...prev, cat],
    );
  }

  async function onStageRestore() {
    if (!selectedArchive || !inspected || restoreBusy) return;
    setRestoreBusy(true);
    setRestoreError(null);
    try {
      const res = await stageBackupRestore({
        archiveName: selectedArchive,
        ...(restorePassword ? { password: restorePassword } : {}),
        categories: selectedCats,
        confirmNewerVersion: confirmNewer,
      });
      applyView(res.view, false);
      setRestoreOpen(false);
    } catch (error) {
      setRestoreError(error instanceof Error ? error.message : String(error));
    } finally {
      setRestoreBusy(false);
    }
  }

  async function onCancelPending() {
    if (restoreBusy) return;
    setRestoreBusy(true);
    try {
      const res = await cancelBackupRestore();
      applyView(res.view, false);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setRestoreBusy(false);
    }
  }

  const usedBytes = stats ? Math.max(0, stats.diskTotalBytes - stats.diskFreeBytes) : 0;
  const usedRatio = stats && stats.diskTotalBytes > 0
    ? Math.min(100, Math.round((usedBytes / stats.diskTotalBytes) * 100))
    : 0;
  const bytesByKey = new Map(stats?.categories.map((c) => [c.key, c.bytes]) ?? []);

  const status = view?.status;
  const latestFailed = Boolean(
    status?.lastErrorAt && (!status.lastSuccessAt || status.lastErrorAt > status.lastSuccessAt),
  );

  const showJobWorkWarning =
    cleanup.enabled
    && cleanup.jobWork
    && !(backupEnabled && Boolean(view?.settings.includeJobWork));

  const renderBackupCell = (key: StorageCategoryKey) => {
    if (key === "cache" || key === "backups") {
      return <span className="sb-muted">{t("不备份")}</span>;
    }
    if (key === "other") {
      return <span className="sb-muted">{t("始终备份")}</span>;
    }
    const checked = isBackupCategory(key)
      ? (view?.settings.categories ?? draft.categories).includes(key)
      : key === "assistantWork"
        ? Boolean(view?.settings.includeAssistantWork)
        : Boolean(view?.settings.includeJobWork);
    return (
      <div className="sb-cell-ctl">
        <button
          type="button"
          role="switch"
          className={`tog${checked ? "" : " off"}`}
          aria-label={t("{name}备份", { name: categoryLabel(key) })}
          aria-checked={checked}
          disabled={!view || !backupEnabled || busy}
          onClick={() => void onToggleBackupRow(key)}
        />
        {key === "jobWork" ? (
          <span className="sb-sub">{t("任务交付的文件始终备份")}</span>
        ) : null}
      </div>
    );
  };

  const renderCleanupCell = (key: StorageCategoryKey) => {
    if (key !== "jobWork" && key !== "cache" && key !== "backups") {
      return <span className="sb-muted">{t("不清理")}</span>;
    }
    const checked = key === "jobWork"
      ? cleanup.jobWork
      : key === "cache"
        ? cleanup.cache
        : cleanup.migrationBackups;
    const patch: Partial<CleanupSettings> = key === "jobWork"
      ? { jobWork: !cleanup.jobWork }
      : key === "cache"
        ? { cache: !cleanup.cache }
        : { migrationBackups: !cleanup.migrationBackups };
    const sub = key === "jobWork"
      ? t("任务结束满 {days} 天后删", { days: cleanup.jobWorkDays })
      : key === "cache"
        ? t("30 天没用过的删")
        : t("迁移完成 30 天后删");
    return (
      <div className="sb-cell-ctl">
        <button
          type="button"
          role="switch"
          className={`tog${checked ? "" : " off"}`}
          aria-label={t("{name}自动清理", { name: categoryLabel(key) })}
          aria-checked={checked}
          disabled={!cleanup.enabled || cleanupSaving}
          onClick={() => void updateCleanup(patch)}
        />
        <span className="sb-sub">{sub}</span>
      </div>
    );
  };

  return (
    <>
      <PageHead
        title={t("存储与备份")}
        desc={t("查看各类数据占用的磁盘空间，并设置按计划备份和自动清理。")}
      />

      {storageError ? <div className="badline" role="status">{storageError}</div> : null}
      {loadError ? <div className="badline" role="status">{t("读取备份设置失败：{error}", { error: loadError })}</div> : null}

      {/* 1. 磁盘 */}
      <Group>
        <div className="lbl">{t("磁盘")}</div>
        <div className="hob-group storage-summary">
          <div className="storage-summary-head">
            <div className="storage-summary-main">
              {!stats ? (
                <div className="note">{t("正在后台统计存储占用…")}</div>
              ) : stats.diskError ? (
                <>
                  <div className="badline">{t("无法读取磁盘容量：{error}", { error: stats.diskError })}</div>
                  <div className="storage-stamp">{computedAgoText(stats.computedAt)}</div>
                </>
              ) : (
                <>
                  <div className="storage-disk-title">
                    <span>{t("磁盘剩余 {free}", { free: fmtBytes(stats.diskFreeBytes) })}</span>
                    <span className="storage-disk-total">
                      {t("共 {total}", { total: fmtBytes(stats.diskTotalBytes) })}
                    </span>
                  </div>
                  <div className="storage-bar" aria-hidden="true">
                    <span className="storage-bar-fill" style={{ width: `${usedRatio}%` }} />
                  </div>
                  <div className="storage-stamp">{computedAgoText(stats.computedAt)}</div>
                </>
              )}
            </div>
            <button
              type="button"
              className="hob-btn"
              disabled={refreshing}
              onClick={() => void refreshStorage()}
            >
              <Icon name="retry" size={14} className={refreshing ? "spin" : undefined} />
              {refreshing ? t("正在统计…") : t("刷新")}
            </button>
          </div>
        </div>
      </Group>

      {/* 2. 数据表 */}
      <Group>
        <div className="lbl">{t("数据表")}</div>
        <div className="hob-group sb-table">
          <div className="sb-thead" aria-hidden="true">
            <span className="sb-th">{t("类别")}</span>
            <span className="sb-th sb-th-size">{t("占用")}</span>
            <span className={`sb-th${backupEnabled ? "" : " col-off"}`}>{t("备份")}</span>
            <span className={`sb-th${cleanup.enabled ? "" : " col-off"}`}>{t("自动清理")}</span>
          </div>
          {TABLE_ROWS.map((key) => {
            const bytes = bytesByKey.get(key);
            const sizeText = bytes !== undefined ? fmtBytes(bytes) : "—";
            return (
              <div className="sb-row" key={key} data-category={key}>
                <div className="sb-grid">
                  <div className="sb-main">
                    <span className="sb-cat">{categoryLabel(key)}</span>
                    <span className="sb-size">{sizeText}</span>
                  </div>
                  <div className="sb-toggles">
                    <div className={`sb-cell sb-cell-backup${backupEnabled ? "" : " col-off"}`}>
                      <span className="sb-mobile-col">{t("备份")}</span>
                      {renderBackupCell(key)}
                    </div>
                    <div className={`sb-cell sb-cell-clean${cleanup.enabled ? "" : " col-off"}`}>
                      <span className="sb-mobile-col">{t("自动清理")}</span>
                      {renderCleanupCell(key)}
                    </div>
                  </div>
                </div>
                {key === "jobWork" && showJobWorkWarning ? (
                  <div className="sb-row-warn" role="status">
                    {t("清理后这些文件就找不回来了。要留底，先打开定时备份，并勾选这一行的备份。")}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </Group>

      {/* 3. 定时备份 */}
      {view?.pendingRestore ? (
        <Group>
          <div className="formcard backup-pending-card">
            <div className="lbl">{t("已暂存待恢复内容，重启 Hob 后生效")}</div>
            <div className="note">
              {t("来源备份：{name} · 版本 {version}", {
                name: view.pendingRestore.archiveName,
                version: view.pendingRestore.hobVersion,
              })}
            </div>
            <div className="note">
              {t("恢复类别：{categories}", {
                categories: view.pendingRestore.categories.map(categoryLabel).join("、"),
              })}
            </div>
            <div className="note">
              {t("请停止并重新启动 Hob 服务，启动时会自动替换对应内容并在完成后清理暂存目录。")}
            </div>
            <div className="ctl">
              <button type="button" className="hob-btn" disabled={restoreBusy} onClick={() => void onCancelPending()}>
                {t("取消待恢复")}
              </button>
            </div>
          </div>
        </Group>
      ) : null}

      {!view?.pendingRestore && view?.lastRestore ? (
        <Group>
          <div className="app-warn">
            {t("上次启动已恢复：{name}（{when}，包含：{categories}）", {
              name: view.lastRestore.archiveName,
              when: fmtWhen(view.lastRestore.restoredAt),
              categories: view.lastRestore.categories.map(categoryLabel).join("、"),
            })}
          </div>
        </Group>
      ) : null}

      <Group>
        <div className="lbl">{t("定时备份")}</div>
        <div className="hob-group">
          <div className="hob-row">
            <div className="rmain">
              <div className="rname">{t("定时备份")}</div>
              <div className="rprov">{t("每天在设定时间备份一次；关掉后仍可手动立即备份。")}</div>
            </div>
            <button
              type="button"
              role="switch"
              className={`tog${backupEnabled ? "" : " off"}`}
              aria-label={t("定时备份")}
              aria-checked={backupEnabled}
              disabled={!view || busy}
              onClick={() => void onToggleBackupMaster()}
            />
          </div>
        </div>

        <div className="group-card settings-card" style={{ marginTop: "var(--sp-4)" }}>
          <div className="mline">
            <span className="k">{t("上次成功")}</span>
            <span className="vals">
              {status?.lastSuccessAt
                ? `${fmtWhen(status.lastSuccessAt)} · ${formatBackupBytes(status.lastSuccessSize ?? 0)}`
                : t("还没有备份记录")}
            </span>
          </div>
          <div className="mline">
            <span className="k">{t("下次计划")}</span>
            <span className="vals">
              {backupEnabled && status?.nextRunAt ? fmtWhen(status.nextRunAt) : t("未开启定时")}
            </span>
          </div>
          {status?.lastError ? (
            <div className="mline">
              <span className="k">{t("最近失败")}</span>
              <span className={`vals${latestFailed ? " backup-err-val" : ""}`}>
                {status.lastErrorAt ? `${fmtWhen(status.lastErrorAt)} · ` : ""}
                {status.lastError}
              </span>
            </div>
          ) : null}
          <div className="mline">
            <span className="k">{t("目标上的备份")}</span>
            <span className="vals">
              {typeof status?.archiveCount === "number"
                ? t("{count} 份", { count: status.archiveCount })
                : t("未知")}
            </span>
          </div>
        </div>

        <div className="ctl" style={{ marginTop: "var(--sp-4)" }}>
          <button
            type="button"
            className="hob-btn hob-btn-primary"
            disabled={!view || running || busy}
            onClick={() => void onRunNow()}
          >
            {running ? t("正在备份…") : t("立即备份")}
          </button>
          <button
            type="button"
            className="hob-btn"
            disabled={!view || running}
            onClick={onToggleRestore}
          >
            {restoreOpen ? t("收起恢复") : t("恢复")}
          </button>
          {runFeedback ? (
            <span className={runFeedback.ok ? "okline" : "badline"} role="status">
              {runFeedback.text}
            </span>
          ) : null}
        </div>

        {restoreOpen ? (
          <div className="formcard" style={{ marginTop: "var(--sp-4)" }}>
            <div className="lblrow">
              <span className="lbl" style={{ marginTop: 0 }}>{t("从备份恢复")}</span>
              <button type="button" className="hob-btn" disabled={archivesBusy} onClick={() => void refreshArchives()}>
                {archivesBusy ? t("正在读取…") : t("刷新列表")}
              </button>
            </div>
            {archivesError ? <div className="badline" role="status">{archivesError}</div> : null}
            {archivesBusy && !archives ? <div className="note">{t("正在列出目标上的备份…")}</div> : null}
            {archives && archives.length === 0 ? <div className="note">{t("目标上还没有备份文件。")}</div> : null}
            {archives && archives.length > 0 ? (
              <div className="backup-archive-list">
                {archives.map((item) => {
                  const isSel = selectedArchive === item.name;
                  return (
                    <div key={item.name} className={`backup-archive-row${isSel ? " sel" : ""}`}>
                      <div className="rmain">
                        <div className="rname mono">{item.name}</div>
                        <div className="rprov">
                          {fmtWhen(item.createdAt)} · {formatBackupBytes(item.size)}
                          {item.encrypted ? ` · ${t("已加密")}` : ""}
                          {item.preRestore ? ` · ${t("恢复前快照")}` : ""}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="hob-btn"
                        onClick={() => onSelectArchive(item.name)}
                      >
                        {isSel ? t("已选中") : t("选择")}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {selectedArchive ? (
              <div className="backup-restore-detail">
                <div className="lbl">{t("备份口令")}</div>
                <div className="ctl">
                  <div className="field" style={{ flex: 1 }}>
                    <input
                      type="password"
                      value={restorePassword}
                      disabled={inspectBusy || restoreBusy}
                      onChange={(e) => setRestorePassword(e.target.value)}
                      placeholder={t("留空使用当前备份口令")}
                    />
                  </div>
                  <button
                    type="button"
                    className="hob-btn"
                    disabled={inspectBusy || restoreBusy}
                    onClick={() => void onInspectArchive()}
                  >
                    {inspectBusy ? t("正在读取…") : t("读取备份内容")}
                  </button>
                </div>
                {inspectError ? <div className="badline" role="status">{inspectError}</div> : null}

                {inspected ? (
                  <>
                    <div className="note">
                      {t("Hob 版本：{version} · 创建时间：{when} · {count} 个文件（原始 {size}）", {
                        version: inspected.manifest.hobVersion,
                        when: fmtWhen(inspected.manifest.createdAt),
                        count: inspected.manifest.fileCount,
                        size: formatBackupBytes(inspected.manifest.rawBytes),
                      })}
                    </div>
                    {inspected.newerVersion ? (
                      <div className="app-warn">
                        <div>
                          {t("这份备份来自更新的版本（{backupVersion}，当前版本 {currentVersion}），可能包含当前版本不支持的格式。", {
                            backupVersion: inspected.manifest.hobVersion,
                            currentVersion: inspected.currentVersion,
                          })}
                        </div>
                        <label className="backup-check-inline">
                          <input
                            type="checkbox"
                            checked={confirmNewer}
                            onChange={(e) => setConfirmNewer(e.target.checked)}
                          />
                          <span>{t("确认继续恢复来自更新版本的备份")}</span>
                        </label>
                      </div>
                    ) : null}
                    <div className="lbl">{t("选择要恢复的类别")}</div>
                    <div className="plist">
                      {inspected.manifest.categories.map((cat) => (
                        <label key={cat}>
                          <input
                            type="checkbox"
                            checked={selectedCats.includes(cat)}
                            onChange={() => toggleCategory(cat)}
                          />
                          <span>{categoryLabel(cat)}</span>
                        </label>
                      ))}
                    </div>
                    <div className="note">
                      {t("开始恢复前会先为当前数据生成一份恢复前备份，随后将选中内容暂存，重启 Hob 后生效。")}
                    </div>
                    {restoreError ? <div className="badline" role="status">{restoreError}</div> : null}
                    <div className="sfoot">
                      <span className="sp" />
                      <button
                        type="button"
                        className="hob-btn hob-btn-primary"
                        disabled={
                          restoreBusy ||
                          selectedCats.length === 0 ||
                          (inspected.newerVersion && !confirmNewer)
                        }
                        onClick={() => void onStageRestore()}
                      >
                        {restoreBusy ? t("正在准备恢复…") : t("开始恢复")}
                      </button>
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <div ref={backupConfigRef} className="sb-backup-config">
          <Disclosure
            label={t("备份目标、口令与计划")}
            open={backupDetailsOpen}
            onToggle={() => setBackupDetailsOpen((open) => !open)}
          >
            {enablePrompt ? (
              <div className="badline sb-enable-prompt" role="status">{enablePrompt}</div>
            ) : null}

            <div className="hob-group" style={{ marginTop: "var(--sp-4)" }}>
              <div className="hob-row">
                <div className="rmain">
                  <div className="rname">{t("备份时间")}</div>
                  <div className="rprov">{t("按通用设置里的时区计算（默认凌晨 04:00）。")}</div>
                </div>
                <div className="field backup-time-field">
                  <input
                    type="time"
                    aria-label={t("备份时间")}
                    value={draft.time}
                    disabled={!view || busy}
                    onChange={(e) => setDraft({ ...draft, time: e.target.value })}
                  />
                </div>
              </div>
            </div>

            <div className="lbl">{t("保留策略")}</div>
            <div className="formcard">
              <div className="backup-retention-grid">
                <div>
                  <div className="lbl sub">{t("每日保留")}</div>
                  <div className="field">
                    <input
                      type="number"
                      min={0}
                      max={365}
                      value={draft.retention.keepDaily}
                      disabled={!view || busy}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          retention: { ...draft.retention, keepDaily: Math.max(0, Math.min(365, Number(e.target.value) || 0)) },
                        })
                      }
                    />
                  </div>
                </div>
                <div>
                  <div className="lbl sub">{t("每周保留")}</div>
                  <div className="field">
                    <input
                      type="number"
                      min={0}
                      max={365}
                      value={draft.retention.keepWeekly}
                      disabled={!view || busy}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          retention: { ...draft.retention, keepWeekly: Math.max(0, Math.min(365, Number(e.target.value) || 0)) },
                        })
                      }
                    />
                  </div>
                </div>
                <div>
                  <div className="lbl sub">{t("每月保留")}</div>
                  <div className="field">
                    <input
                      type="number"
                      min={0}
                      max={365}
                      value={draft.retention.keepMonthly}
                      disabled={!view || busy}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          retention: { ...draft.retention, keepMonthly: Math.max(0, Math.min(365, Number(e.target.value) || 0)) },
                        })
                      }
                    />
                  </div>
                </div>
              </div>
              <div className="note">{t("新备份成功上传后才会清理超出份数的旧备份，非 Hob 备份不会被删除，恢复前快照保留最近 3 份。")}</div>
            </div>

            <div className="lbl">{t("加密")}</div>
            <div className="formcard">
              <div className="ctl">
                <button
                  type="button"
                  className={`tog${draft.encrypt ? "" : " off"}`}
                  aria-label={t("加密备份包")}
                  aria-pressed={draft.encrypt}
                  disabled={!view || busy}
                  onClick={() => {
                    const nextEncrypt = !draft.encrypt;
                    setDraft({ ...draft, encrypt: nextEncrypt });
                    if (!nextEncrypt) clearFieldMissing("password");
                  }}
                />
                <span className="note">{draft.encrypt ? t("已开启 AES-256-GCM 加密") : t("未加密，备份包将以明文 .tar.gz 保存")}</span>
              </div>
              <div className="lbl">{t("备份口令")}</div>
              {envPassword ? (
                <div className="sline">{t("由环境变量设置")}</div>
              ) : (
                <div className={`field${isInvalid("password") ? " field-invalid" : ""}`}>
                  <input
                    type="password"
                    aria-label={t("备份口令")}
                    aria-invalid={isInvalid("password") || undefined}
                    value={password}
                    disabled={!view || busy}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (e.target.value) clearFieldMissing("password");
                    }}
                    placeholder={view?.secretsConfigured.password ? t("已保存，留空不变") : t("输入用于加密备份的口令")}
                  />
                </div>
              )}
              <div className="app-warn" style={{ marginTop: "12px" }}>
                {t("丢了口令，备份就无法恢复。请把口令另外存一份。")}
              </div>
              <div className="ctl">
                <button type="button" className="hob-btn" disabled={!view} onClick={() => void onDownloadRecoveryKit()}>
                  {t("下载恢复说明")}
                </button>
              </div>
            </div>

            <div className="lbl">{t("备份目标")}</div>
            <Seg<BackupTargetType>
              value={draft.targetType}
              disabled={!view || busy || envTarget}
              onChange={(targetType) => {
                setTestResult(null);
                setMissingFields((prev) => prev.filter((f) => f === "password"));
                setDraft({ ...draft, targetType });
              }}
              items={[
                { key: "local", label: t("本地目录") },
                { key: "sftp", label: t("SFTP / SSH") },
                { key: "s3", label: t("S3 兼容存储") },
                { key: "webdav", label: "WebDAV" },
              ]}
            />
            {envTarget ? <div className="note">{t("备份目标与路径由环境变量设置")}</div> : null}

            <div className="formcard" style={{ marginTop: "var(--sp-4)" }}>
              {draft.targetType === "local" ? (
                <>
                  <div className="lbl">{t("目录路径")}</div>
                  {envPath ? (
                    <div className="sline mono">{`${draft.local.path}（${t("由环境变量设置")}）`}</div>
                  ) : (
                    <div className={`field${isInvalid("localPath") ? " field-invalid" : ""}`}>
                      <input
                        aria-label={t("目录路径")}
                        aria-invalid={isInvalid("localPath") || undefined}
                        value={draft.local.path}
                        disabled={!view || busy}
                        onChange={(e) => {
                          setDraft({ ...draft, local: { path: e.target.value } });
                          if (e.target.value.trim()) clearFieldMissing("localPath");
                        }}
                        placeholder={t("例如 /var/backups/hob 或已挂载的 NAS 目录")}
                      />
                    </div>
                  )}
                  <div className="note">{t("不能设在 Hob 数据目录内或其上级目录中；挂载的 SMB / NFS 目录直接填挂载路径即可。")}</div>
                </>
              ) : draft.targetType === "sftp" ? (
                <>
                  <div className="backup-two-col">
                    <div>
                      <div className="lbl sub">{t("主机")}</div>
                      <div className={`field${isInvalid("sftpHost") ? " field-invalid" : ""}`}>
                        <input
                          aria-label={t("主机")}
                          aria-invalid={isInvalid("sftpHost") || undefined}
                          value={draft.sftp.host}
                          disabled={!view || busy}
                          onChange={(e) => {
                            setDraft({ ...draft, sftp: { ...draft.sftp, host: e.target.value } });
                            if (e.target.value.trim()) clearFieldMissing("sftpHost");
                          }}
                          placeholder="backup.example.com"
                        />
                      </div>
                    </div>
                    <div>
                      <div className="lbl sub">{t("端口")}</div>
                      <div className="field">
                        <input
                          type="number"
                          aria-label={t("端口")}
                          min={1}
                          max={65535}
                          value={draft.sftp.port}
                          disabled={!view || busy}
                          onChange={(e) => setDraft({ ...draft, sftp: { ...draft.sftp, port: Number(e.target.value) || 22 } })}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="backup-two-col" style={{ marginTop: "10px" }}>
                    <div>
                      <div className="lbl sub">{t("用户名")}</div>
                      <div className={`field${isInvalid("sftpUser") ? " field-invalid" : ""}`}>
                        <input
                          aria-label={t("用户名")}
                          aria-invalid={isInvalid("sftpUser") || undefined}
                          value={draft.sftp.user}
                          disabled={!view || busy}
                          onChange={(e) => {
                            setDraft({ ...draft, sftp: { ...draft.sftp, user: e.target.value } });
                            if (e.target.value.trim()) clearFieldMissing("sftpUser");
                          }}
                          placeholder="hob-backup"
                        />
                      </div>
                    </div>
                    <div>
                      <div className="lbl sub">{t("远端目录")}</div>
                      <div className={`field${isInvalid("sftpRemoteDir") ? " field-invalid" : ""}`}>
                        <input
                          aria-label={t("远端目录")}
                          aria-invalid={isInvalid("sftpRemoteDir") || undefined}
                          value={draft.sftp.remoteDir}
                          disabled={!view || busy}
                          onChange={(e) => {
                            setDraft({ ...draft, sftp: { ...draft.sftp, remoteDir: e.target.value } });
                            if (e.target.value.trim()) clearFieldMissing("sftpRemoteDir");
                          }}
                          placeholder="/backups/hob"
                        />
                      </div>
                    </div>
                  </div>
                  <div className="lbl">{t("认证方式")}</div>
                  <Seg<"key" | "password">
                    value={draft.sftp.auth}
                    disabled={!view || busy}
                    onChange={(auth) => {
                      setMissingFields((prev) => prev.filter((f) => f !== "sftpKey" && f !== "sftpPassword"));
                      setDraft({ ...draft, sftp: { ...draft.sftp, auth } });
                    }}
                    items={[
                      { key: "key", label: t("私钥") },
                      { key: "password", label: t("密码") },
                    ]}
                  />
                  {draft.sftp.auth === "key" ? (
                    <>
                      <div className="lbl">{t("SSH 私钥")}</div>
                      <div className={`field${isInvalid("sftpKey") ? " field-invalid" : ""}`}>
                        <textarea
                          rows={3}
                          aria-label={t("SSH 私钥")}
                          aria-invalid={isInvalid("sftpKey") || undefined}
                          value={sshKey}
                          disabled={!view || busy}
                          onChange={(e) => {
                            setSshKey(e.target.value);
                            if (e.target.value) clearFieldMissing("sftpKey");
                          }}
                          placeholder={view?.secretsConfigured.sshKey ? t("已保存，留空不变") : "-----BEGIN OPENSSH PRIVATE KEY-----"}
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="lbl">{t("SSH 密码")}</div>
                      <div className={`field${isInvalid("sftpPassword") ? " field-invalid" : ""}`}>
                        <input
                          type="password"
                          aria-label={t("SSH 密码")}
                          aria-invalid={isInvalid("sftpPassword") || undefined}
                          value={sshPassword}
                          disabled={!view || busy}
                          onChange={(e) => {
                            setSshPassword(e.target.value);
                            if (e.target.value) clearFieldMissing("sftpPassword");
                          }}
                          placeholder={view?.secretsConfigured.sshPassword ? t("已保存，留空不变") : t("输入 SSH 登录密码")}
                        />
                      </div>
                    </>
                  )}
                  <div className="lbl">{t("主机指纹")}</div>
                  {draft.sftp.hostFingerprint ? (
                    <div className="ctl">
                      <span className="sline mono">{draft.sftp.hostFingerprint}</span>
                      <button
                        type="button"
                        className="hob-btn"
                        disabled={busy}
                        onClick={() =>
                          setDraft({
                            ...draft,
                            sftp: { ...draft.sftp, hostFingerprint: undefined, hostKey: undefined },
                          })
                        }
                      >
                        {t("清除指纹")}
                      </button>
                    </div>
                  ) : (
                    <div className="note">{t("首次连接时点击「测试连接」获取并确认主机指纹；之后指纹变化将拒绝连接。")}</div>
                  )}
                  {testResult && !testResult.ok && testResult.needsHostTrust ? (
                    <div className="app-warn" style={{ marginTop: "10px" }}>
                      <div>{t("检测到主机指纹：{fingerprint}", { fingerprint: testResult.needsHostTrust.fingerprint })}</div>
                      <div className="ctl" style={{ marginTop: "8px" }}>
                        <button
                          type="button"
                          className="hob-btn hob-btn-primary"
                          disabled={busy}
                          onClick={() =>
                            void onTrustFingerprint(
                              testResult.needsHostTrust!.fingerprint,
                              testResult.needsHostTrust!.hostKey,
                            )
                          }
                        >
                          {t("确认并信任此指纹")}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : draft.targetType === "s3" ? (
                <>
                  <div className="lbl">Endpoint</div>
                  <div className={`field${isInvalid("s3Endpoint") ? " field-invalid" : ""}`}>
                    <input
                      aria-label="Endpoint"
                      aria-invalid={isInvalid("s3Endpoint") || undefined}
                      value={draft.s3.endpoint}
                      disabled={!view || busy}
                      onChange={(e) => {
                        setDraft({ ...draft, s3: { ...draft.s3, endpoint: e.target.value } });
                        if (e.target.value.trim()) clearFieldMissing("s3Endpoint");
                      }}
                      placeholder="https://s3.example.com"
                    />
                  </div>
                  <div className="backup-two-col" style={{ marginTop: "10px" }}>
                    <div>
                      <div className="lbl sub">Bucket</div>
                      <div className={`field${isInvalid("s3Bucket") ? " field-invalid" : ""}`}>
                        <input
                          aria-label="Bucket"
                          aria-invalid={isInvalid("s3Bucket") || undefined}
                          value={draft.s3.bucket}
                          disabled={!view || busy}
                          onChange={(e) => {
                            setDraft({ ...draft, s3: { ...draft.s3, bucket: e.target.value } });
                            if (e.target.value.trim()) clearFieldMissing("s3Bucket");
                          }}
                          placeholder="hob-backups"
                        />
                      </div>
                    </div>
                    <div>
                      <div className="lbl sub">Region</div>
                      <div className="field">
                        <input
                          aria-label="Region"
                          value={draft.s3.region}
                          disabled={!view || busy}
                          onChange={(e) => setDraft({ ...draft, s3: { ...draft.s3, region: e.target.value } })}
                          placeholder="us-east-1"
                        />
                      </div>
                    </div>
                  </div>
                  <div className="lbl">{t("前缀")}</div>
                  <div className="field">
                    <input
                      aria-label={t("前缀")}
                      value={draft.s3.prefix}
                      disabled={!view || busy}
                      onChange={(e) => setDraft({ ...draft, s3: { ...draft.s3, prefix: e.target.value } })}
                      placeholder="hob-backups/"
                    />
                  </div>
                  <div className="backup-two-col" style={{ marginTop: "10px" }}>
                    <div>
                      <div className="lbl sub">Access Key</div>
                      <div className={`field${isInvalid("s3AccessKey") ? " field-invalid" : ""}`}>
                        <input
                          type="password"
                          aria-label="Access Key"
                          aria-invalid={isInvalid("s3AccessKey") || undefined}
                          value={s3AccessKey}
                          disabled={!view || busy}
                          onChange={(e) => {
                            setS3AccessKey(e.target.value);
                            if (e.target.value) clearFieldMissing("s3AccessKey");
                          }}
                          placeholder={view?.secretsConfigured.s3AccessKey ? t("已保存，留空不变") : "Access Key"}
                        />
                      </div>
                    </div>
                    <div>
                      <div className="lbl sub">Secret Key</div>
                      <div className={`field${isInvalid("s3SecretKey") ? " field-invalid" : ""}`}>
                        <input
                          type="password"
                          aria-label="Secret Key"
                          aria-invalid={isInvalid("s3SecretKey") || undefined}
                          value={s3SecretKey}
                          disabled={!view || busy}
                          onChange={(e) => {
                            setS3SecretKey(e.target.value);
                            if (e.target.value) clearFieldMissing("s3SecretKey");
                          }}
                          placeholder={view?.secretsConfigured.s3SecretKey ? t("已保存，留空不变") : "Secret Key"}
                        />
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="lbl">{t("WebDAV 地址")}</div>
                  <div className={`field${isInvalid("webdavUrl") ? " field-invalid" : ""}`}>
                    <input
                      aria-label={t("WebDAV 地址")}
                      aria-invalid={isInvalid("webdavUrl") || undefined}
                      value={draft.webdav.url}
                      disabled={!view || busy}
                      onChange={(e) => {
                        setDraft({ ...draft, webdav: { ...draft.webdav, url: e.target.value } });
                        if (e.target.value.trim()) clearFieldMissing("webdavUrl");
                      }}
                      placeholder="https://cloud.example.com/remote.php/dav/files/alice/hob-backups/"
                    />
                  </div>
                  {/^http:\/\//i.test(draft.webdav.url.trim()) ? (
                    <div className="app-warn" style={{ marginTop: "8px" }}>
                      {t("密码和备份包会明文传输，只在可信的内网里用")}
                    </div>
                  ) : null}
                  <div className="backup-two-col" style={{ marginTop: "10px" }}>
                    <div>
                      <div className="lbl sub">{t("用户名")}</div>
                      <div className="field">
                        <input
                          aria-label={t("用户名")}
                          value={draft.webdav.user}
                          disabled={!view || busy}
                          onChange={(e) => setDraft({ ...draft, webdav: { ...draft.webdav, user: e.target.value } })}
                          placeholder="alice"
                        />
                      </div>
                    </div>
                    <div>
                      <div className="lbl sub">{t("密码")}</div>
                      <div className="field">
                        <input
                          type="password"
                          aria-label={t("密码")}
                          value={webdavPassword}
                          disabled={!view || busy}
                          onChange={(e) => setWebdavPassword(e.target.value)}
                          placeholder={view?.secretsConfigured.webdavPassword ? t("已保存，留空不变") : t("输入 WebDAV 密码")}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="lbl">{t("证书指纹")}</div>
                  {draft.webdav.certFingerprint ? (
                    <div className="ctl">
                      <span className="sline mono">{draft.webdav.certFingerprint}</span>
                      <button
                        type="button"
                        className="hob-btn"
                        disabled={busy}
                        onClick={() =>
                          setDraft({
                            ...draft,
                            webdav: { ...draft.webdav, certFingerprint: undefined },
                          })
                        }
                      >
                        {t("清除指纹")}
                      </button>
                    </div>
                  ) : (
                    <div className="note">
                      {t("使用自签名 HTTPS 证书时，点击「测试连接」获取并确认证书指纹；之后指纹变化将拒绝连接。")}
                    </div>
                  )}
                  {testResult && !testResult.ok && testResult.needsCertTrust ? (
                    <div className="app-warn" style={{ marginTop: "10px" }}>
                      <div>{t("检测到未受信任的证书指纹：{fingerprint}", { fingerprint: testResult.needsCertTrust.fingerprint })}</div>
                      <div className="ctl" style={{ marginTop: "8px" }}>
                        <button
                          type="button"
                          className="hob-btn hob-btn-primary"
                          disabled={busy}
                          onClick={() => void onTrustCertFingerprint(testResult.needsCertTrust!.fingerprint)}
                        >
                          {t("确认并信任此指纹")}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </>
              )}

              <SaveRow
                saved={saved}
                error={saveError}
                lead={
                  <>
                    <button type="button" className="hob-btn" disabled={!view || busy} onClick={() => void onTest()}>
                      {t("测试连接")}
                    </button>
                    {testResult && !(!testResult.ok && (testResult.needsHostTrust || testResult.needsCertTrust)) ? (
                      <span className={testResult.ok ? "okline" : "badline"} role="status">
                        {testResult.ok
                          ? (() => {
                              const detail = formatTestMessage(testResult);
                              return `${t("连接成功（{count} 份备份）", {
                                count: testResult.archiveCount ?? 0,
                                n: testResult.archiveCount ?? 0,
                              })}${detail ? ` · ${detail}` : ""}`;
                            })()
                          : testResult.error}
                      </span>
                    ) : null}
                  </>
                }
              >
                <button type="button" className="hob-btn hob-btn-primary" disabled={!view || busy} onClick={() => void onSave()}>
                  {t("保存")}
                </button>
              </SaveRow>
            </div>
          </Disclosure>
        </div>
      </Group>

      {/* 4. 定时清理 */}
      <Group>
        <div className="lbl">{t("定时清理")}</div>
        <div className="hob-group">
          <div className="hob-row">
            <div className="rmain">
              <div className="rname">{t("自动清理")}</div>
              <div className="rprov">{t("启动 5 分钟后运行一次，之后每小时检查一次；不会删除助手工作目录和对话记录。")}</div>
            </div>
            <button
              type="button"
              role="switch"
              className={`tog${cleanup.enabled ? "" : " off"}`}
              aria-label={t("自动清理")}
              aria-checked={cleanup.enabled}
              disabled={cleanupSaving}
              onClick={() => void updateCleanup({ enabled: !cleanup.enabled })}
            />
          </div>

          <div className="hob-row">
            <div className="rmain">
              <div className="rname">{t("任务工作目录保留天数")}</div>
              <div className="rprov">{t("任务结束超过这个天数后清理工作目录，保留报告、会话与交付文件（{min}–{max} 天）。", { min: CLEANUP_JOB_DAYS_MIN, max: CLEANUP_JOB_DAYS_MAX })}</div>
            </div>
            <div className="storage-ctl">
              <NumberSettingInput
                value={cleanup.jobWorkDays}
                min={CLEANUP_JOB_DAYS_MIN}
                max={CLEANUP_JOB_DAYS_MAX}
                ariaLabel={t("任务工作目录保留天数")}
                disabled={cleanupSaving}
                onCommit={(next) => updateCleanup({ jobWorkDays: Math.round(next) })}
              />
              <span className="note">{t("天")}</span>
            </div>
          </div>

          <div className="hob-row">
            <div className="rmain">
              <div className="rname">{t("工作目录合计上限")}</div>
              <div className="rprov">{t("所有任务工作目录超过这个大小时，按最早结束顺序清理。")}</div>
            </div>
            <div className="storage-ctl">
              <NumberSettingInput
                value={cleanup.jobWorkMaxGb}
                min={1}
                max={CLEANUP_JOB_MAX_GB_MAX}
                ariaLabel={t("工作目录合计上限")}
                disabled={cleanupSaving}
                onCommit={(next) => updateCleanup({ jobWorkMaxGb: next })}
              />
              <span className="note">GB</span>
            </div>
          </div>

          <div className="hob-row">
            <div className="rmain">
              <div className="rname">{t("磁盘剩余下限")}</div>
              <div className="rprov">{t("数据目录所在磁盘剩余空间低于这个比例时，提前清理最早结束的任务工作目录（{min}–{max}%）。", { min: CLEANUP_DISK_FREE_MIN, max: CLEANUP_DISK_FREE_MAX })}</div>
            </div>
            <div className="storage-ctl">
              <NumberSettingInput
                value={cleanup.diskFreeMinPercent}
                min={CLEANUP_DISK_FREE_MIN}
                max={CLEANUP_DISK_FREE_MAX}
                ariaLabel={t("磁盘剩余下限")}
                disabled={cleanupSaving}
                onCommit={(next) => updateCleanup({ diskFreeMinPercent: Math.round(next) })}
              />
              <span className="note">%</span>
            </div>
          </div>
        </div>
        {cleanupSaveMessage ? <SaveMessage message={cleanupSaveMessage} /> : null}

        <div className="storage-actions" style={{ marginTop: "var(--sp-4)" }}>
          <button
            type="button"
            className="hob-btn hob-btn-primary"
            disabled={cleaning}
            onClick={() => void runStorageCleanup()}
          >
            {cleaning ? t("正在清理…") : t("立即清理")}
          </button>
          {lastResult ? (
            <span className="okline">{cleanupSummaryText(lastResult)}</span>
          ) : null}
        </div>
        {stats?.lastCleanup ? (
          <div className="note" style={{ marginTop: "var(--sp-2)" }}>
            {t("上次清理：{when} · {summary}", {
              when: fmtWhen(stats.lastCleanup.at),
              summary: cleanupSummaryText(stats.lastCleanup),
            })}
          </div>
        ) : (
          <div className="note" style={{ marginTop: "var(--sp-2)" }}>{t("还没有清理记录。")}</div>
        )}
      </Group>
    </>
  );
}
