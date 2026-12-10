import { describe, expect, it } from "vitest";
import type { AssistantSummary } from "../../shared/types.ts";
import type { WebhookAttempt, WebhookView, WebhooksView } from "../../shared/webhooks.ts";
import {
  ALL_ASSISTANTS_FILTER,
  DELETED_ASSISTANT_GROUP_ID,
  buildAssistantWebhookGroups,
  filterAttemptsByAssistant,
} from "../src/webhooks-view.ts";

function makeAssistant(id: string, name: string, primary = false): AssistantSummary {
  return {
    id,
    name,
    duty: `${name}职责`,
    sprite: id,
    primary,
    pinned: primary,
    hidden: false,
    notify: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    unread: 0,
    busy: false,
  };
}

function makeWebhook(id: string, assistantId: string, enabled = true, pendingRuns = 0): WebhookView {
  return {
    id,
    endpointId: `wh_${id}`,
    name: `Hook ${id}`,
    assistantId,
    instruction: "",
    delivery: "job",
    auth: "bearer",
    enabled,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deliveryCount: 1,
    secretMasked: "whsec_••••1234",
    endpointPath: `/api/webhooks/in/wh_${id}`,
    pendingRuns,
  };
}

describe("WebhooksSettings 按助手分组与筛选逻辑", () => {
  const assistants = [
    makeAssistant("ops", "服务器", false),
    makeAssistant("hob", "Hob", true),
    makeAssistant("writer", "写作", false),
  ];

  const baseView: WebhooksView = {
    webhooks: [
      makeWebhook("w1", "hob", true, 1),
      makeWebhook("w2", "hob", false, 0),
      makeWebhook("w3", "ops", true, 2),
      makeWebhook("w4", "ghost-assistant", true, 0),
    ],
    attempts: [
      { id: "a1", webhookId: "w1", at: "2026-01-01T01:00:00.000Z", outcome: "accepted", status: 202 },
      { id: "a2", webhookId: "w3", at: "2026-01-01T02:00:00.000Z", outcome: "accepted", status: 202 },
      { id: "a3", webhookId: "w4", at: "2026-01-01T03:00:00.000Z", outcome: "rejected", status: 410 },
    ] satisfies WebhookAttempt[],
    assistantLimits: { ops: 6, writer: 5 },
    assistantPendingRuns: { hob: 1, ops: 2, writer: 0 },
    defaultAssistantMaxPendingRuns: 3,
    baseUrl: "http://127.0.0.1:30148",
    maxBodyBytes: 256 * 1024,
    rateLimit: 10,
  };

  it("按助手主视图分组：主助手排最前，包含有自定义并发上限的助手，已删除助手兜底归组不丢数据", () => {
    const groups = buildAssistantWebhookGroups(baseView, assistants, ALL_ASSISTANTS_FILTER);
    expect(groups.map((g) => g.assistantId)).toEqual(["hob", "ops", "writer", DELETED_ASSISTANT_GROUP_ID]);

    const hob = groups[0]!;
    expect(hob.enabledCount).toBe(1);
    expect(hob.totalCount).toBe(2);
    expect(hob.pendingRuns).toBe(1);
    expect(hob.maxPendingRuns).toBe(3);
    expect(hob.customizedLimit).toBe(false);

    const ops = groups[1]!;
    expect(ops.maxPendingRuns).toBe(6);
    expect(ops.customizedLimit).toBe(true);
    expect(ops.pendingRuns).toBe(2);

    const writer = groups[2]!;
    expect(writer.totalCount).toBe(0);
    expect(writer.maxPendingRuns).toBe(5);
    expect(writer.customizedLimit).toBe(true);

    const deleted = groups[3]!;
    expect(deleted.deleted).toBe(true);
    expect(deleted.webhooks.map((w) => w.id)).toEqual(["w4"]);
  });

  it("按助手筛选：仅展示目标助手及其投递记录", () => {
    const opsOnly = buildAssistantWebhookGroups(baseView, assistants, "ops");
    expect(opsOnly.map((g) => g.assistantId)).toEqual(["ops"]);
    expect(opsOnly[0]!.webhooks.map((w) => w.id)).toEqual(["w3"]);

    const opsAttempts = filterAttemptsByAssistant(baseView.attempts, baseView.webhooks, assistants, "ops");
    expect(opsAttempts.map((a) => a.id)).toEqual(["a2"]);

    const deletedAttempts = filterAttemptsByAssistant(baseView.attempts, baseView.webhooks, assistants, DELETED_ASSISTANT_GROUP_ID);
    expect(deletedAttempts.map((a) => a.id)).toEqual(["a3"]);
  });
});
