// 入站 Webhook 落到 Hob 现有东西上：delivery 是 job 就起一个后台任务（jobs.start），
// 是 message 就往助手的单聊、话题或群里打一条（router.addItem / groups）。
// 不另造执行器：任务怎么排队、怎么并行、怎么交结果，全是 Hob 原来的那套。
import type { Place } from "../../shared/types.ts";
import { redactWebhookSecrets } from "../../shared/redact.ts";
import type { HobRuntime } from "./runtime.ts";
import { payloadText, type WebhookEvent, type WebhookRecord } from "./webhooks.ts";

/** 任务标题：Webhook 名 + 事件类型，短而能认出来。 */
function jobTitle(trigger: WebhookRecord, event: WebhookEvent): string {
  const suffix = event.eventName ? ` · ${event.eventName}` : "";
  return `Webhook：${trigger.name}${suffix}`.slice(0, 80);
}

/** 时间线卡片上的简短摘要：Webhook 名、事件类型、截断预览；完整 promptFor 正文只发给 router.event。 */
function noteSummary(trigger: WebhookRecord, event: WebhookEvent): string {
  const head = jobTitle(trigger, event);
  const raw = redactWebhookSecrets(payloadText(event.payload)).replace(/\s+/g, " ").trim();
  if (!raw) return head;
  const preview = raw.length > 160 ? `${raw.slice(0, 160)}…` : raw;
  return `${head} — ${preview}`;
}

/** 投消息时用的是哪些地方：群里投到群，话题投到话题，都没有就投助手的单聊。 */
function placeOfTrigger(trigger: WebhookRecord): Place {
  if (trigger.groupId) return { groupId: trigger.groupId };
  if (trigger.topicId) return { topicId: trigger.topicId };
  return {};
}

/** 收到一条投递：按配置起任务或投消息。返回起的任务 id（投消息没有）。 */
export async function deliverWebhook(
  runtime: HobRuntime,
  trigger: WebhookRecord,
  event: WebhookEvent,
  text: string,
  options?: { onEnqueued?: () => void },
): Promise<{ runId?: string }> {
  if (!runtime.store.assistant(trigger.assistantId)) throw new Error("这条 Webhook 指定的助手已经不存在了。");
  if (trigger.delivery === "message") {
    const place = placeOfTrigger(trigger);
    await runtime.router.addItem(trigger.assistantId, { kind: "note", icon: "webhook", text: noteSummary(trigger, event) }, place);
    // 打一条记录进会话，但不替用户开一轮；明确标为外部驱动，禁止该轮次读取或篡改 Webhook
    await runtime.router.event(trigger.assistantId, text, { userInitiated: false, workDone: false, externalDriven: true, webhookId: trigger.id }, place);
    return {};
  }
  const job = await runtime.jobs.start(trigger.assistantId, {
    title: jobTitle(trigger, event),
    instruction: text,
    webhookId: trigger.id,
    ...(options?.onEnqueued ? { onEnqueued: options.onEnqueued } : {}),
  });
  return { runId: job.id };
}
