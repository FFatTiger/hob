import { t } from "../../../shared/i18n.ts";
import { Icon, type IconName } from "../icons.tsx";

export interface StateAction {
  label: string;
  onClick: () => void;
}

/**
 * 统一空状态：线性图标 + 短标题 + 最多一个主按钮和可选次按钮，不放说明段落。
 * 整页用 page（居中留白多一些）；右栏、卡片列表用 compact。
 */
export function EmptyState({
  icon = "info",
  title,
  action,
  secondaryAction,
  size = "page",
  className,
}: {
  icon?: IconName;
  title: string;
  action?: StateAction;
  secondaryAction?: StateAction;
  size?: "page" | "compact";
  className?: string;
}) {
  const cls = ["hob-state", "hob-empty-state", size === "compact" ? "compact" : "page", className].filter(Boolean).join(" ");
  return (
    <div className={cls}>
      <span className="hob-state-ic" aria-hidden="true">
        <Icon name={icon} size={size === "compact" ? 20 : 28} w={1.5} />
      </span>
      <div className="hob-state-title">{title}</div>
      {action || secondaryAction ? (
        <div className="hob-state-actions">
          {action ? (
            <button
              type="button"
              className={size === "compact" ? "hob-btn hob-btn-sm" : "hob-btn hob-btn-primary"}
              onClick={action.onClick}
            >
              {action.label}
            </button>
          ) : null}
          {secondaryAction ? (
            <button type="button" className="hob-state-link" onClick={secondaryAction.onClick}>
              {secondaryAction.label}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 筛选或搜索没有结果时的统一空状态：标题固定写「没有找到」，按钮固定是「清空筛选」。 */
export function FilterEmpty({
  onReset,
  size = "page",
  className,
}: {
  onReset: () => void;
  size?: "page" | "compact";
  className?: string;
}) {
  return (
    <EmptyState
      icon="search"
      title={t("没有找到")}
      action={{ label: t("清空筛选"), onClick: onReset }}
      size={size}
      className={className}
    />
  );
}
