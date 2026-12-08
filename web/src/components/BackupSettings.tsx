// 设置 → 备份（票 363）：计划、加密与恢复说明、目标配置（本地 / SFTP / S3）、保留策略、界面恢复。
import { useEffect, useState } from "react";
import {
  BACKUP_CATEGORIES,
  DEFAULT_BACKUP_SETTINGS,
  formatBackupBytes,
} from "../../../shared/backup.ts";
import { t } from "../../../shared/i18n.ts";
import type {
  BackupArchiveInfo,
  BackupCategory,
  BackupInspectResult,
  BackupSettings,
  BackupTargetType,
  BackupTestResult,
  BackupView,
} from "../../../shared/types.ts";
import {
  cancelBackupRestore,
  downloadBackupRecoveryKit,
  inspectBackupArchive,
  loadBackup,
  loadBackupArchives,
  runBackup,
  saveBackup,
  setNotice,
  stageBackupRestore,
  testBackup,
  useApp,
} from "../store.ts";
import { fmtWhen } from "../util.ts";
import { Group, PageHead, SaveRow, Seg } from "./SettingsParts.tsx";

function categoryLabel(cat: BackupCategory): string {
  switch (cat) {
    case "conversations": return t("对话和任务记录（助手、话题、群）");
    case "knowledge": return t("知识库");
    case "avatars": return t("头像和形象");
    case "skills": return t("技能");
    case "apps": return t("应用（记录加上应用目录）");
    case "settings": return t("设置和密钥");
  }
}

function formatTestMessage(result: Extract<BackupTestResult, { ok: true }>): string | undefined {
  if (result.uploadMode === "chunked") return t("支持流式上传");
  if (result.uploadMode === "buffered") return t("需要先写临时文件，备份时会临时占用一份包大小的磁盘");
  return result.message;
}

export function BackupSettingsSection() {
  const { backupTick } = useApp();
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
    }
    setRunning(next.status.running);
  };

  useEffect(() => {
    let live = true;
    void loadBackup()
      .then((v) => {
        if (!live) return;
        applyView(v, view === null);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (live) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      live = false;
    };
  }, [backupTick]);

  const envTarget = view?.envOverrides.target ?? false;
  const envPath = view?.envOverrides.path ?? false;
  const envPassword = view?.envOverrides.password ?? false;

  const secretInputs = () => ({
    ...(password ? { password } : {}),
    ...(sshPassword ? { sshPassword } : {}),
    ...(sshKey ? { sshKey } : {}),
    ...(s3AccessKey ? { s3AccessKey } : {}),
    ...(s3SecretKey ? { s3SecretKey } : {}),
    ...(webdavPassword ? { webdavPassword } : {}),
  });

  async function onSave(overrideDraft?: BackupSettings) {
    if (!view || busy) return;
    setBusy(true);
    setSaved(false);
    setSaveError(null);
    try {
      const next = await saveBackup({
        revision: view.revision,
        backup: overrideDraft ?? draft,
        secrets: secretInputs(),
      });
      applyView(next, true);
      setPassword("");
      setSshPassword("");
      setSshKey("");
      setS3AccessKey("");
      setS3SecretKey("");
      setWebdavPassword("");
      setSaved(true);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function onTest() {
    if (busy) return;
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
    setBusy(true);
    try {
      const result = await testBackup({ backup: nextDraft, secrets: secretInputs() });
      setTestResult(result);
    } finally {
      setBusy(false);
    }
  }

  async function onTrustCertFingerprint(fingerprint: string) {
    const nextDraft: BackupSettings = {
      ...draft,
      webdav: { ...draft.webdav, certFingerprint: fingerprint },
    };
    setDraft(nextDraft);
    setTestResult(null);
    await onSave(nextDraft);
    setBusy(true);
    try {
      const result = await testBackup({ backup: nextDraft, secrets: secretInputs() });
      setTestResult(result);
    } finally {
      setBusy(false);
    }
  }

  async function onRunNow() {
    if (running || busy) return;
    setRunning(true);
    setRunFeedback(null);
    try {
      const res = await runBackup();
      applyView(res.view, false);
      if (res.ok) {
        setRunFeedback({
          ok: true,
          text: t("备份已完成：{name}（{size}）", {
            name: res.archiveName ?? "",
            size: formatBackupBytes(res.size ?? 0),
          }),
        });
      } else {
        setRunFeedback({ ok: false, text: res.error ?? t("备份失败") });
      }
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
      const { archives: list } = await loadBackupArchives();
      setArchives(list);
    } catch (error) {
      setArchivesError(error instanceof Error ? error.message : String(error));
      setArchives(null);
    } finally {
      setArchivesBusy(false);
    }
  }

  function onToggleRestore() {
    const next = !restoreOpen;
    setRestoreOpen(next);
    if (next) void refreshArchives();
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
    setRestoreError(null);
    try {
      const res = await inspectBackupArchive(selectedArchive, restorePassword || undefined);
      setInspected(res);
      setSelectedCats([...res.manifest.categories]);
      setConfirmNewer(false);
    } catch (error) {
      setInspectError(error instanceof Error ? error.message : String(error));
      setInspected(null);
    } finally {
      setInspectBusy(false);
    }
  }

  async function onStageRestore() {
    if (!selectedArchive || !inspected || restoreBusy) return;
    setRestoreBusy(true);
    setRestoreError(null);
    try {
      const res = await stageBackupRestore({
        archiveName: selectedArchive,
        password: restorePassword || undefined,
        categories: selectedCats,
        confirmNewerVersion: confirmNewer,
      });
      applyView(res.view, false);
      setRestoreOpen(false);
      setSelectedArchive(null);
      setInspected(null);
      setRestorePassword("");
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

  const toggleCategory = (cat: BackupCategory) => {
    setSelectedCats((prev) => (prev.includes(cat) ? prev.filter((item) => item !== cat) : [...prev, cat]));
  };

  const status = view?.status;
  const latestFailed = Boolean(
    status?.lastError && (!status.lastSuccessAt || (status.lastErrorAt && status.lastErrorAt > status.lastSuccessAt)),
  );
  const workSizeText = formatBackupBytes(view?.workDirBytes ?? 0);

  return (
    <>
      <PageHead
        title={t("备份")}
        desc={t("按计划把数据目录和登记的应用打成加密包，送到指定的地方。")}
      />

      {loadError ? <div className="badline" role="status">{t("读取备份设置失败：{error}", { error: loadError })}</div> : null}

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
        <div className="lbl">{t("状态")}</div>
        <div className="group-card settings-card">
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
              {draft.enabled && status?.nextRunAt ? fmtWhen(status.nextRunAt) : t("未开启定时")}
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
        <div className="ctl">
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
      </Group>

      {restoreOpen ? (
        <Group>
          <div className="lblrow">
            <span className="lbl">{t("从备份恢复")}</span>
            <button type="button" className="hob-btn" disabled={archivesBusy} onClick={() => void refreshArchives()}>
              {archivesBusy ? t("正在读取…") : t("刷新列表")}
            </button>
          </div>
          <div className="formcard">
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
        </Group>
      ) : null}

      <Group>
        <div className="lbl">{t("计划与内容")}</div>
        <div className="hob-group">
          <div className="hob-row">
            <div className="rmain">
              <div className="rname">{t("按计划自动备份")}</div>
              <div className="rprov">{t("每天在设定时间备份一次；关掉后仍可手动立即备份。")}</div>
            </div>
            <button
              type="button"
              className={`tog${draft.enabled ? "" : " off"}`}
              aria-label={t("按计划自动备份")}
              aria-pressed={draft.enabled}
              disabled={!view || busy}
              onClick={() => setDraft({ ...draft, enabled: !draft.enabled })}
            />
          </div>
          {draft.enabled ? (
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
          ) : null}
          <div className="hob-row">
            <div className="rmain">
              <div className="rname">{t("包含助手工作目录")}</div>
              <div className="rprov">
                {t("当前约 {size}。这里多是克隆下来的仓库和下载文件，应用目录已单独备份，不受此开关影响。", {
                  size: workSizeText,
                })}
              </div>
            </div>
            <button
              type="button"
              className={`tog${draft.includeAssistantWork ? "" : " off"}`}
              aria-label={t("包含助手工作目录")}
              aria-pressed={draft.includeAssistantWork}
              disabled={!view || busy}
              onClick={() => setDraft({ ...draft, includeAssistantWork: !draft.includeAssistantWork })}
            />
          </div>
        </div>
      </Group>

      <Group>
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
      </Group>

      <Group>
        <div className="lbl">{t("加密")}</div>
        <div className="formcard">
          <div className="ctl">
            <button
              type="button"
              className={`tog${draft.encrypt ? "" : " off"}`}
              aria-label={t("加密备份包")}
              aria-pressed={draft.encrypt}
              disabled={!view || busy}
              onClick={() => setDraft({ ...draft, encrypt: !draft.encrypt })}
            />
            <span className="note">{draft.encrypt ? t("已开启 AES-256-GCM 加密") : t("未加密，备份包将以明文 .tar.gz 保存")}</span>
          </div>
          <div className="lbl">{t("备份口令")}</div>
          {envPassword ? (
            <div className="sline">{t("由环境变量设置")}</div>
          ) : (
            <div className="field">
              <input
                type="password"
                value={password}
                disabled={!view || busy}
                onChange={(e) => setPassword(e.target.value)}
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
      </Group>

      <Group>
        <div className="lbl">{t("备份目标")}</div>
        <Seg<BackupTargetType>
          value={draft.targetType}
          disabled={!view || busy || envTarget}
          onChange={(targetType) => {
            setTestResult(null);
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

        <div className="formcard">
          {draft.targetType === "local" ? (
            <>
              <div className="lbl">{t("目录路径")}</div>
              {envPath ? (
                <div className="sline mono">{`${draft.local.path}（${t("由环境变量设置")}）`}</div>
              ) : (
                <div className="field">
                  <input
                    value={draft.local.path}
                    disabled={!view || busy}
                    onChange={(e) => setDraft({ ...draft, local: { path: e.target.value } })}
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
                  <div className="field">
                    <input
                      value={draft.sftp.host}
                      disabled={!view || busy}
                      onChange={(e) => setDraft({ ...draft, sftp: { ...draft.sftp, host: e.target.value } })}
                      placeholder="backup.example.com"
                    />
                  </div>
                </div>
                <div>
                  <div className="lbl sub">{t("端口")}</div>
                  <div className="field">
                    <input
                      type="number"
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
                  <div className="field">
                    <input
                      value={draft.sftp.user}
                      disabled={!view || busy}
                      onChange={(e) => setDraft({ ...draft, sftp: { ...draft.sftp, user: e.target.value } })}
                      placeholder="hob-backup"
                    />
                  </div>
                </div>
                <div>
                  <div className="lbl sub">{t("远端目录")}</div>
                  <div className="field">
                    <input
                      value={draft.sftp.remoteDir}
                      disabled={!view || busy}
                      onChange={(e) => setDraft({ ...draft, sftp: { ...draft.sftp, remoteDir: e.target.value } })}
                      placeholder="/backups/hob"
                    />
                  </div>
                </div>
              </div>
              <div className="lbl">{t("认证方式")}</div>
              <Seg<"key" | "password">
                value={draft.sftp.auth}
                disabled={!view || busy}
                onChange={(auth) => setDraft({ ...draft, sftp: { ...draft.sftp, auth } })}
                items={[
                  { key: "key", label: t("私钥") },
                  { key: "password", label: t("密码") },
                ]}
              />
              {draft.sftp.auth === "key" ? (
                <>
                  <div className="lbl">{t("SSH 私钥")}</div>
                  <div className="field">
                    <textarea
                      rows={3}
                      value={sshKey}
                      disabled={!view || busy}
                      onChange={(e) => setSshKey(e.target.value)}
                      placeholder={view?.secretsConfigured.sshKey ? t("已保存，留空不变") : "-----BEGIN OPENSSH PRIVATE KEY-----"}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="lbl">{t("SSH 密码")}</div>
                  <div className="field">
                    <input
                      type="password"
                      value={sshPassword}
                      disabled={!view || busy}
                      onChange={(e) => setSshPassword(e.target.value)}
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
              <div className="field">
                <input
                  value={draft.s3.endpoint}
                  disabled={!view || busy}
                  onChange={(e) => setDraft({ ...draft, s3: { ...draft.s3, endpoint: e.target.value } })}
                  placeholder="https://s3.example.com"
                />
              </div>
              <div className="backup-two-col" style={{ marginTop: "10px" }}>
                <div>
                  <div className="lbl sub">Bucket</div>
                  <div className="field">
                    <input
                      value={draft.s3.bucket}
                      disabled={!view || busy}
                      onChange={(e) => setDraft({ ...draft, s3: { ...draft.s3, bucket: e.target.value } })}
                      placeholder="hob-backups"
                    />
                  </div>
                </div>
                <div>
                  <div className="lbl sub">Region</div>
                  <div className="field">
                    <input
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
                  value={draft.s3.prefix}
                  disabled={!view || busy}
                  onChange={(e) => setDraft({ ...draft, s3: { ...draft.s3, prefix: e.target.value } })}
                  placeholder="hob-backups/"
                />
              </div>
              <div className="backup-two-col" style={{ marginTop: "10px" }}>
                <div>
                  <div className="lbl sub">Access Key</div>
                  <div className="field">
                    <input
                      type="password"
                      value={s3AccessKey}
                      disabled={!view || busy}
                      onChange={(e) => setS3AccessKey(e.target.value)}
                      placeholder={view?.secretsConfigured.s3AccessKey ? t("已保存，留空不变") : "Access Key"}
                    />
                  </div>
                </div>
                <div>
                  <div className="lbl sub">Secret Key</div>
                  <div className="field">
                    <input
                      type="password"
                      value={s3SecretKey}
                      disabled={!view || busy}
                      onChange={(e) => setS3SecretKey(e.target.value)}
                      placeholder={view?.secretsConfigured.s3SecretKey ? t("已保存，留空不变") : "Secret Key"}
                    />
                  </div>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="lbl">{t("WebDAV 地址")}</div>
              <div className="field">
                <input
                  value={draft.webdav.url}
                  disabled={!view || busy}
                  onChange={(e) => setDraft({ ...draft, webdav: { ...draft.webdav, url: e.target.value } })}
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
                {testResult && !( !testResult.ok && (testResult.needsHostTrust || testResult.needsCertTrust) ) ? (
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
      </Group>
    </>
  );
}
