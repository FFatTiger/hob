import { t } from "../../../shared/i18n.ts";
import type { FeedWatchItem, FeedWatchView } from "../../../shared/types.ts";
import { resumeWatchFeed, unwatchFeed } from "../store.ts";
import { fmtWhen } from "../util.ts";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

const TRANSIENT_WATCH_ERROR =
  /\b(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ECONNRESET|UND_ERR_SOCKET|EPIPE|ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL)\b|TimeoutError|AbortError|请求超时|Request timed out|timed?\s*out|没有响应|did not respond|socket hang up|other side closed|connection reset|getaddrinfo/i;

/** 给用户看的关注项失败说明（原始报错留在 item.error 里给助手看）。 */
export function watchErrorText(error: string): string {
  if (TRANSIENT_WATCH_ERROR.test(error)) return t("连不上，可能是网络一时不稳，下次会再试");
  if (/\b404\b/.test(error)) return t("地址找不到，可能写错了或者已经删了，可以在对话里让助手改");
  return t("没查到：{error}", { error });
}

function kindText(kind: FeedWatchItem["kind"]): string {
  if (kind === "github") return t("GitHub 仓库");
  if (kind === "rss") return t("RSS");
  if (kind === "page") return t("网页更新");
  return t("搜索词");
}

function WatchItemRow({
  item,
  assistantId,
  onUnwatch,
}: {
  item: FeedWatchItem;
  assistantId: string;
  onUnwatch: (assistantId: string, itemId: string) => void;
}) {
  return (
    <div className="watch-item">
      <span className={`watch-kind kind-${item.kind}`}>{kindText(item.kind)}</span>
      <div className="watch-main">
        <div className="watch-target">{item.target}</div>
        <div className="watch-why">{item.why}</div>
        <div className={`watch-status${!item.paused && item.error ? " watch-status-error" : ""}`}>
          {item.paused
            ? t("已暂停 · 两次不感兴趣")
            : item.error
            ? `${watchErrorText(item.error)}${item.failedAt ? ` · ${fmtWhen(item.failedAt)}` : ""}`
            : item.foundAt
              ? t("最近查到新东西：{time}", { time: fmtWhen(item.foundAt) })
              : item.checkedAt
                ? t("一直没查到新东西")
                : t("还没查过")}
        </div>
      </div>
      <div className="watch-unwatch">
        {item.paused && <button type="button" className="hob-btn hob-btn-sm" onClick={() => void resumeWatchFeed(assistantId, item.id)}>{t("恢复关注")}</button>}
        <button
          type="button"
          className="hob-btn hob-btn-sm"
          onClick={() => onUnwatch(assistantId, item.id)}
        >
          {t("取消关注")}
        </button>
      </div>
    </div>
  );
}

/**
 * 关注清单：动态页展示全部助手（按助手分组），右栏只传 assistantId 展示该助手的条目。
 * 每一项写清类型、目标、为什么盯、最近状态，并提供「取消关注」。
 */
export function FeedWatchList({
  view,
  error,
  assistantId,
  emptyText,
  onRetry,
  onEmptyAction,
  onUnwatch,
}: {
  view: FeedWatchView | null;
  error: string | null;
  assistantId?: string;
  emptyText?: string;
  onRetry?: () => void;
  onEmptyAction?: () => void;
  onUnwatch?: (assistantId: string, itemId: string) => void;
}) {
  const handleUnwatch = onUnwatch ?? ((aid: string, itemId: string) => { void unwatchFeed(aid, itemId); });
  if (error) {
    return (
      <ErrorState
        size={assistantId ? "compact" : "page"}
        title={t("关注清单加载失败")}
        error={error}
        onRetry={onRetry}
      />
    );
  }
  if (!view) {
    return <DelayedSkeleton kind="list" compact={Boolean(assistantId)} />;
  }
  if (assistantId) {
    const items = view.groups.find((group) => group.assistantId === assistantId)?.items ?? [];
    if (!items.length) {
      return <EmptyState size="compact" icon="eye" title={emptyText ?? t("这个助手还没有关注的东西")} />;
    }
    return (
      <div className="group-card sidebar-card-group watch-card">
        {items.map((item) => <WatchItemRow key={item.id} item={item} assistantId={assistantId} onUnwatch={handleUnwatch} />)}
      </div>
    );
  }
  if (!view.groups.length) {
    return (
      <EmptyState
        icon="eye"
        title={emptyText ?? t("还没有关注清单")}
        action={onEmptyAction ? { label: t("去和 Hob 聊聊"), onClick: onEmptyAction } : undefined}
      />
    );
  }
  return (
    <div className="watch-groups">
      {view.groups.map((group) => (
        <div className="watch-group" key={group.assistantId}>
          <div className="watch-head">{group.assistantName}</div>
          <div className="group-card watch-card">
            {group.items.map((item) => <WatchItemRow key={item.id} item={item} assistantId={group.assistantId} onUnwatch={handleUnwatch} />)}
          </div>
        </div>
      ))}
    </div>
  );
}
