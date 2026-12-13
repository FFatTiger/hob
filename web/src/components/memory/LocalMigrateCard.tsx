import { useEffect, useRef, useState } from "react";
import { t } from "../../../../shared/i18n.ts";
import { localMemoryIssueText } from "../../../../shared/local-memory.ts";
import type { LocalMemoryMigrateResult, LocalMemorySummary } from "../../../../shared/types.ts";
import { migrateLocalMemoryToKioku } from "../../store.ts";
import { Group } from "../SettingsParts.tsx";

export interface LocalMigrateCardProps {
  localMemory: LocalMemorySummary;
  canWrite?: boolean;
  busy?: boolean;
  setBusy?: (busy: boolean) => void;
  result: LocalMemoryMigrateResult | null;
  onMigrated: (result: LocalMemoryMigrateResult) => void;
  onClearResult?: () => void;
}

export function LocalMigrateCard({
  localMemory,
  canWrite,
  busy = false,
  setBusy,
  result: previousResult,
  onMigrated,
  onClearResult,
}: LocalMigrateCardProps) {
  const [migrating, setMigrating] = useState(false);
  const [failure, setFailure] = useState<{ source: LocalMemorySummary; error: string; blocked?: boolean } | null>(null);
  const rejection = failure?.source === localMemory ? failure : null;
  const mountedRef = useRef(true);
  const readOnly = canWrite === false;
  const incomplete = localMemory.incomplete === true || rejection?.blocked;
  const result = incomplete || migrating || rejection ? null : previousResult;
  const stopped = result?.stopReason === "configuration_changed";
  const disabled = migrating || busy || readOnly || incomplete || stopped || localMemory.remainingCount <= 0;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runMigrate = async () => {
    if (disabled) return;
    setMigrating(true);
    setBusy?.(true);
    setFailure(null);
    onClearResult?.();
    const outcome = await migrateLocalMemoryToKioku();
    setBusy?.(false);
    if (!mountedRef.current) return;
    setMigrating(false);
    if (!outcome.ok) {
      setFailure({ source: localMemory, ...outcome });
      return;
    }
    onMigrated(outcome.result);
  };

  return (
    <Group>
      <div className="lbl">{t("导入本地记忆")}</div>
      <div className="formcard">
        <div className="sline">
          {stopped ? t("Kioku 连接已变更。以下为原连接的导入进度。请刷新页面，核对服务地址和账号后再导入。") : incomplete
            ? rejection?.error ?? localMemoryIssueText(localMemory.incompleteCode)
            : localMemory.remainingCount > 0
              ? t("本地 MEMORY.md 共 {n} 条记忆，尚有 {remaining} 条未导入到 Kioku。", {
                  n: localMemory.entryCount,
                  remaining: localMemory.remainingCount,
                })
              : t("本地 MEMORY.md 共 {n} 条记忆，已全部导入到 Kioku。", {
                  n: localMemory.entryCount,
                })}
        </div>
        <div className="note">{t("原本地 MEMORY.md 会永久只读保留，随时可切回本地记忆。")}</div>
        <div className="ctl">
          <button type="button" className="hob-btn" disabled={disabled} onClick={() => void runMigrate()}>
            {migrating ? t("正在导入…") : t("一键导入到 Kioku")}
          </button>
          {stopped ? (
            <span className="badline" role="alert">
              {t("已导入 {imported} 条，跳过 {skipped} 条，失败 {failed} 条，未尝试 {pending} 条。", {
                imported: result.imported, skipped: result.skipped, failed: result.failed, pending: result.unattempted ?? 0,
              })}
            </span>
          ) : result ? (
            <span className={result.failed > 0 ? "badline" : "okline"} role="status">
              {t("已导入 {imported} 条，跳过 {skipped} 条，失败 {failed} 条。", {
                imported: result.imported,
                skipped: result.skipped,
                failed: result.failed,
              })}
            </span>
          ) : null}
        </div>
        {readOnly ? (
          <div className="note">{t("当前 Kioku API Key 为只读权限，无法写入，不能导入本地记忆。")}</div>
        ) : null}
        {rejection && !incomplete ? <div className="badline" role="alert">{rejection.error}</div> : null}
        {result && result.errors.length > 0 ? (
          <div className="note">{t("导入未完成。请检查 Kioku 连接和导入记录，确认后再试。")}</div>
        ) : null}
      </div>
    </Group>
  );
}
