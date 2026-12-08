import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import type { StateAction } from "./EmptyState.tsx";

const RAW_ERROR_PATTERNS: Array<[RegExp, () => string]> = [
  [/Failed to fetch|Load failed|NetworkError|fetch failed|Network request failed/i, () => t("无法连接服务器，请检查网络或确认服务是否正常运行")],
  [/MCP connection closed|Connection closed|Not connected/i, () => t("插件连接已断开，请检查配置或重试")],
  [/ETIMEDOUT|TimeoutError|AbortError|Request timed out|timed?\s*out/i, () => t("请求超时，请稍后再试")],
  [/ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|other side closed|UND_ERR_/i, () => t("连接中断，请稍后再试")],
  [/ENOTFOUND|EAI_AGAIN|EAI_NONAME|getaddrinfo/i, () => t("找不到服务器地址，请检查网络设置")],
  [/(?:^|[:：\s])(?:HTTP\s*)?50[234](?:\s|$)|Bad Gateway|Service Unavailable|Gateway Time-?out/i, () => t("服务暂时不可用，请稍后重试")],
  [/(?:^|[:：\s])(?:HTTP\s*)?500(?:\s+Internal Server Error)?\s*$/i, () => t("服务内部出错，请稍后重试")],
  [/(?:^|[:：\s])(?:HTTP\s*)?401(?:\s|$)|Unauthorized/i, () => t("登录已过期，请刷新页面重新登录")],
  [/(?:^|[:：\s])(?:HTTP\s*)?403(?:\s|$)|Forbidden/i, () => t("没有权限访问此内容")],
  [/(?:^|[:：\s])(?:HTTP\s*)?404(?:\s|$)|Not Found/i, () => t("找不到请求的内容")],
];

/** 把底层英文协议或网络报错翻成用户看得懂的一句话。 */
export function humanizeError(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return t("未知原因");
  for (const [pattern, message] of RAW_ERROR_PATTERNS) {
    if (pattern.test(trimmed)) return message();
  }
  return trimmed;
}

/**
 * 统一出错状态：一句看得懂的原因 + 「重试」按钮，保留页头和导航，不丢在原地。
 */
export function ErrorState({
  title,
  error,
  onRetry,
  secondaryAction,
  size = "page",
  className,
}: {
  title?: string;
  error?: string | null;
  onRetry?: () => void;
  secondaryAction?: StateAction;
  size?: "page" | "compact";
  className?: string;
}) {
  const reason = error ? humanizeError(error) : "";
  const message = title && reason
    ? (reason === title ? title : t("{title}：{reason}", { title, reason }))
    : (title || reason || t("加载失败"));
  const cls = ["hob-state", "hob-error-state", size === "compact" ? "compact" : "page", className].filter(Boolean).join(" ");
  return (
    <div className={cls} role="alert">
      <span className="hob-state-ic error" aria-hidden="true">
        <Icon name="alert" size={size === "compact" ? 18 : 26} w={1.6} />
      </span>
      <div className="hob-state-title">{message}</div>
      {onRetry || secondaryAction ? (
        <div className="hob-state-actions">
          {onRetry ? (
            <button type="button" className={size === "compact" ? "hob-btn hob-btn-sm" : "hob-btn"} onClick={onRetry}>
              <Icon name="retry" size={14} />
              {t("重试")}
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
