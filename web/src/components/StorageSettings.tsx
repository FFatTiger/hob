// 设置 → 存储空间：数据目录占用统计与定期清理配置。
import { useEffect, useState } from "react";
import {
  CLEANUP_DISK_FREE_MAX,
  CLEANUP_DISK_FREE_MIN,
  CLEANUP_JOB_DAYS_MAX,
  CLEANUP_JOB_DAYS_MIN,
  CLEANUP_JOB_MAX_GB_MAX,
  cleanupSettings,
} from "../../../shared/cleanup.ts";
import { t } from "../../../shared/i18n.ts";
import type { CleanupRunResult, CleanupSettings, StorageCategoryKey } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import {
  getState,
  loadStorage,
  refreshStorage,
  runStorageCleanup,
  saveSettings,
  useApp,
} from "../store.ts";
import { fmtBytes, fmtWhen } from "../util.ts";
import { DelayedText, Empty } from "./Empty.tsx";
import { SaveMessage, useSaveMessage } from "./SaveMessage.tsx";
import { Group, PageHead } from "./SettingsParts.tsx";

function categoryLabel(key: StorageCategoryKey): string {
  switch (key) {
    case "jobWork": return t("任务工作目录");
    case "assistantWork": return t("助手工作目录");
    case "apps": return t("应用");
    case "conversations": return t("对话记录");
    case "knowledge": return t("知识库");
    case "cache": return t("缓存");
    case "backups": return t("迁移备份");
    case "other": return t("其他");
  }
}

function categoryHint(key: StorageCategoryKey, cleanup: CleanupSettings): string {
  switch (key) {
    case "jobWork":
      return t("自动清理 · 任务结束超过 {days} 天或超出上限时清理", { days: cleanup.jobWorkDays });
    case "cache":
      return t("自动清理 · 超过 30 天未访问或合计超 5 GB 时清理");
    case "backups":
      return t("自动清理 · 迁移完成超过 30 天后清理 Hob 备份");
    case "apps":
      return t("不自动清理 · 应用目录合计");
    default:
      return t("不自动清理");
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

export function StorageSettingsSection() {
  const s = useApp();
  const { stats, refreshing, cleaning, lastResult, error } = s.storage;
  const cleanup = cleanupSettings(s.settings.settings);
  const [saveMessage, setSaveMessage] = useSaveMessage();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void loadStorage();
  }, []);

  const updateCleanup = async (patch: Partial<CleanupSettings>): Promise<boolean> => {
    if (patch.jobWorkDays !== undefined && (!Number.isInteger(patch.jobWorkDays) || patch.jobWorkDays < CLEANUP_JOB_DAYS_MIN || patch.jobWorkDays > CLEANUP_JOB_DAYS_MAX)) {
      setSaveMessage(t("保留天数须为 {min}–{max} 的整数。", { min: CLEANUP_JOB_DAYS_MIN, max: CLEANUP_JOB_DAYS_MAX }));
      return false;
    }
    if (patch.jobWorkMaxGb !== undefined && (!Number.isFinite(patch.jobWorkMaxGb) || patch.jobWorkMaxGb <= 0 || patch.jobWorkMaxGb > CLEANUP_JOB_MAX_GB_MAX)) {
      setSaveMessage(t("工作目录合计上限须大于 0 且不超过 {max} GB。", { max: CLEANUP_JOB_MAX_GB_MAX }));
      return false;
    }
    if (patch.diskFreeMinPercent !== undefined && (!Number.isInteger(patch.diskFreeMinPercent) || patch.diskFreeMinPercent < CLEANUP_DISK_FREE_MIN || patch.diskFreeMinPercent > CLEANUP_DISK_FREE_MAX)) {
      setSaveMessage(t("磁盘剩余下限须为 {min}–{max} 的整数。", { min: CLEANUP_DISK_FREE_MIN, max: CLEANUP_DISK_FREE_MAX }));
      return false;
    }
    setSaving(true);
    const ok = await saveSettings({ cleanup: patch });
    setSaving(false);
    setSaveMessage(ok ? t("已保存") : getState().notice ?? t("保存失败，请重试。"));
    return ok;
  };

  const usedBytes = stats && stats.diskTotalBytes > 0 ? Math.max(0, stats.diskTotalBytes - stats.diskFreeBytes) : 0;
  const usedRatio = stats && stats.diskTotalBytes > 0 ? Math.min(100, Math.round((usedBytes / stats.diskTotalBytes) * 100)) : 0;

  return (
    <>
      <PageHead title={t("存储空间")} desc={t("数据目录与应用占用的磁盘空间，以及定期清理设置。")} />

      {error ? <div className="badline" role="status">{error}</div> : null}

      <Group>
        <div className="hob-group storage-summary">
          <div className="storage-summary-head">
            <div className="storage-summary-main">
              {!stats ? (
                <span className="note"><DelayedText text={t("正在后台统计存储占用…")} /></span>
              ) : stats.diskError ? (
                <span className="badline">{t("无法读取磁盘容量：{error}", { error: stats.diskError })}</span>
              ) : (
                <>
                  <div className="storage-disk-title">
                    <span>{t("磁盘剩余 {free}", { free: fmtBytes(stats.diskFreeBytes) })}</span>
                    <span className="storage-disk-total">{t("共 {total}", { total: fmtBytes(stats.diskTotalBytes) })}</span>
                  </div>
                  <div className="storage-bar" aria-hidden="true">
                    <span className="storage-bar-fill" style={{ width: `${usedRatio}%` }} />
                  </div>
                </>
              )}
              {stats ? (
                <div className="storage-stamp">{computedAgoText(stats.computedAt)}</div>
              ) : null}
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

      <Group>
        <div className="lbl">{t("占用明细")}</div>
        {!stats ? (
          <Empty><DelayedText text={t("正在统计存储占用…")} /></Empty>
        ) : (
          <div className="hob-group">
            {stats.categories.map((cat) => (
              <div className="hob-row" key={cat.key}>
                <div className="rmain">
                  <div className="rname">{categoryLabel(cat.key)}</div>
                  <div className="rprov">{categoryHint(cat.key, cleanup)}</div>
                </div>
                <span className={`hob-row-value storage-bytes${cat.autoClean ? " auto" : ""}`}>
                  {fmtBytes(cat.bytes)}
                </span>
              </div>
            ))}
          </div>
        )}
      </Group>

      <Group>
        <div className="lbl">{t("清理设置")}</div>
        <div className="hob-group">
          <div className="hob-row">
            <div className="rmain">
              <div className="rname">{t("自动清理")}</div>
              <div className="rprov">{t("启动 5 分钟后运行一次，之后每小时检查一次；不会删除助手工作目录和对话记录。")}</div>
            </div>
            <button
              type="button"
              className={`tog${cleanup.enabled ? "" : " off"}`}
              aria-label={t("自动清理")}
              aria-pressed={cleanup.enabled}
              disabled={saving}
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
                disabled={saving}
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
                disabled={saving}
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
                disabled={saving}
                onCommit={(next) => updateCleanup({ diskFreeMinPercent: Math.round(next) })}
              />
              <span className="note">%</span>
            </div>
          </div>
        </div>
        {saveMessage ? <SaveMessage message={saveMessage} /> : null}
      </Group>

      <Group>
        <div className="lbl">{t("立即清理")}</div>
        <div className="storage-actions">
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
          <div className="note">
            {t("上次清理：{when} · {summary}", {
              when: fmtWhen(stats.lastCleanup.at),
              summary: cleanupSummaryText(stats.lastCleanup),
            })}
          </div>
        ) : (
          <div className="note">{t("还没有清理记录。")}</div>
        )}
      </Group>
    </>
  );
}
