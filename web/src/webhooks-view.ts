// 设置 → Webhook 的纯分组与筛选逻辑（不依赖 store，便于单测直接验证）。
import type { AssistantSummary } from "../../shared/types.ts";
import {
  DEFAULT_ASSISTANT_MAX_PENDING_RUNS,
  MAX_PENDING_RUNS_LIMIT,
  type WebhookAttempt,
  type WebhookView,
  type WebhooksView,
} from "../../shared/webhooks.ts";

export const ALL_ASSISTANTS_FILTER = "all";
export const DELETED_ASSISTANT_GROUP_ID = "__deleted__";

export interface AssistantWebhookGroup {
  /** 现有助手的 id，或 DELETED_ASSISTANT_GROUP_ID（已删除助手兜底组）。 */
  assistantId: string;
  assistant?: AssistantSummary;
  deleted: boolean;
  webhooks: WebhookView[];
  enabledCount: number;
  totalCount: number;
  pendingRuns: number;
  maxPendingRuns: number;
  customizedLimit: boolean;
}

/**
 * 将 Webhook 列表与助手自定义并发上限按助手分组：
 * - 包含有 Webhook 的助手、有自定义并发上限的助手；
 * - 若存在已删助手的遗留条目，统一归入 DELETED_ASSISTANT_GROUP_ID 不丢数据；
 * - 选中具体助手筛选时，仅返回该助手（即便其下暂时没有 Webhook 也展示以便查看并发上限或直接新建）。
 */
export function buildAssistantWebhookGroups(
  view: WebhooksView,
  assistants: readonly AssistantSummary[],
  filterAssistantId: string,
): AssistantWebhookGroup[] {
  const byAssistant = new Map<string, AssistantSummary>(assistants.map((assistant) => [assistant.id, assistant]));
  const webhooksByOwner = new Map<string, WebhookView[]>();
  const deletedWebhooks: WebhookView[] = [];

  for (const webhook of view.webhooks) {
    if (byAssistant.has(webhook.assistantId)) {
      const list = webhooksByOwner.get(webhook.assistantId) ?? [];
      list.push(webhook);
      webhooksByOwner.set(webhook.assistantId, list);
    } else {
      deletedWebhooks.push(webhook);
    }
  }

  const defaultLimit = view.defaultAssistantMaxPendingRuns ?? DEFAULT_ASSISTANT_MAX_PENDING_RUNS;
  const activeAssistantIds = new Set<string>();
  for (const id of webhooksByOwner.keys()) activeAssistantIds.add(id);
  for (const id of Object.keys(view.assistantLimits ?? {})) {
    if (byAssistant.has(id)) activeAssistantIds.add(id);
  }
  if (filterAssistantId !== ALL_ASSISTANTS_FILTER && filterAssistantId !== DELETED_ASSISTANT_GROUP_ID && byAssistant.has(filterAssistantId)) {
    activeAssistantIds.add(filterAssistantId);
  }

  const orderedAssistants = [...assistants]
    .filter((assistant) => activeAssistantIds.has(assistant.id))
    .sort((a, b) => Number(b.primary) - Number(a.primary) || Number(a.hidden) - Number(b.hidden));

  const groups: AssistantWebhookGroup[] = orderedAssistants.map((assistant) => {
    const list = webhooksByOwner.get(assistant.id) ?? [];
    const customLimit = view.assistantLimits?.[assistant.id];
    const pendingFromMap = view.assistantPendingRuns?.[assistant.id];
    const pendingRuns = typeof pendingFromMap === "number"
      ? pendingFromMap
      : list.reduce((sum, item) => sum + item.pendingRuns, 0);
    return {
      assistantId: assistant.id,
      assistant,
      deleted: false,
      webhooks: list,
      enabledCount: list.filter((item) => item.enabled).length,
      totalCount: list.length,
      pendingRuns,
      maxPendingRuns: customLimit ?? defaultLimit,
      customizedLimit: customLimit !== undefined,
    };
  });

  if (deletedWebhooks.length) {
    const pendingRuns = deletedWebhooks.reduce((sum, item) => sum + item.pendingRuns, 0);
    groups.push({
      assistantId: DELETED_ASSISTANT_GROUP_ID,
      deleted: true,
      webhooks: deletedWebhooks,
      enabledCount: deletedWebhooks.filter((item) => item.enabled).length,
      totalCount: deletedWebhooks.length,
      pendingRuns,
      maxPendingRuns: defaultLimit,
      customizedLimit: false,
    });
  }

  if (filterAssistantId === ALL_ASSISTANTS_FILTER) return groups;
  return groups.filter((group) => group.assistantId === filterAssistantId);
}

/** 按选中的助手筛选「最近的投递」。 */
export function filterAttemptsByAssistant(
  attempts: readonly WebhookAttempt[],
  webhooks: readonly WebhookView[],
  assistants: readonly AssistantSummary[],
  filterAssistantId: string,
): WebhookAttempt[] {
  if (filterAssistantId === ALL_ASSISTANTS_FILTER) return [...attempts];
  const validAssistants = new Set(assistants.map((assistant) => assistant.id));
  const ownerByWebhookId = new Map<string, string>();
  for (const webhook of webhooks) {
    ownerByWebhookId.set(
      webhook.id,
      validAssistants.has(webhook.assistantId) ? webhook.assistantId : DELETED_ASSISTANT_GROUP_ID,
    );
  }
  return attempts.filter((attempt) => ownerByWebhookId.get(attempt.webhookId) === filterAssistantId);
}

/**
 * 归一化助手筛选值：当选中的选项在当前列表中已不存在（例如删光「已删除助手」下最后一条 Webhook，
 * 或原选中助手已删除）时，自动回退回 ALL_ASSISTANTS_FILTER（全部助手）。
 */
export function normalizeAssistantFilter(
  filterAssistantId: string,
  assistants: readonly AssistantSummary[],
  hasDeletedGroup: boolean,
): string {
  if (filterAssistantId === ALL_ASSISTANTS_FILTER) return ALL_ASSISTANTS_FILTER;
  if (filterAssistantId === DELETED_ASSISTANT_GROUP_ID) {
    return hasDeletedGroup ? DELETED_ASSISTANT_GROUP_ID : ALL_ASSISTANTS_FILTER;
  }
  return assistants.some((assistant) => assistant.id === filterAssistantId)
    ? filterAssistantId
    : ALL_ASSISTANTS_FILTER;
}

/** 解析并发上限输入（1–MAX_PENDING_RUNS_LIMIT 的整数）；不合法返回 null。 */
export function parsePendingRunsLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1 || value > MAX_PENDING_RUNS_LIMIT) return null;
  return value;
}
