import { describe, expect, it } from "vitest";
import type { AssistantSummary } from "../../shared/types.ts";
import type { WebhookAttempt, WebhookView, WebhooksView } from "../../shared/webhooks.ts";
import {
  ALL_ASSISTANTS_FILTER,
  DELETED_ASSISTANT_GROUP_ID,
  buildAssistantWebhookGroups,
  filterAttemptsByAssistant,
  normalizeAssistantFilter,
  parsePendingRunsLimit,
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

  it("F1：删光已删除助手的最后一条 Webhook 或助手不存在时，筛选器自动回退到全部助手且主区不误报空状态", () => {
    // 仍有已删除助手条目时保留选中
    expect(normalizeAssistantFilter(DELETED_ASSISTANT_GROUP_ID, assistants, true)).toBe(DELETED_ASSISTANT_GROUP_ID);
    // 删光最后一条已删除助手 Webhook 后 hasDeletedGroup 变为 false -> 自动回退到 all
    expect(normalizeAssistantFilter(DELETED_ASSISTANT_GROUP_ID, assistants, false)).toBe(ALL_ASSISTANTS_FILTER);
    // 原选中助手已被删除 -> 自动回退到 all
    expect(normalizeAssistantFilter("removed-id", assistants, false)).toBe(ALL_ASSISTANTS_FILTER);
    // 有效助手与 all 保持不变
    expect(normalizeAssistantFilter("ops", assistants, false)).toBe("ops");
    expect(normalizeAssistantFilter(ALL_ASSISTANTS_FILTER, assistants, false)).toBe(ALL_ASSISTANTS_FILTER);

    // 删掉 w4（已删除助手最后一条）后按归一化后的筛选构建分组：依然显示其余助手分组，不误空
    const afterDelete: WebhooksView = {
      ...baseView,
      webhooks: baseView.webhooks.filter((w) => w.id !== "w4"),
    };
    const allGroups = buildAssistantWebhookGroups(afterDelete, assistants, ALL_ASSISTANTS_FILTER);
    const hasDeleted = allGroups.some((g) => g.deleted);
    expect(hasDeleted).toBe(false);
    const effective = normalizeAssistantFilter(DELETED_ASSISTANT_GROUP_ID, assistants, hasDeleted);
    expect(effective).toBe(ALL_ASSISTANTS_FILTER);
    const visible = buildAssistantWebhookGroups(afterDelete, assistants, effective);
    expect(visible.map((g) => g.assistantId)).toEqual(["hob", "ops", "writer"]);
  });

  it("F3：parsePendingRunsLimit 严格校验 1–50 整数，拒绝 0、51、负数、小数、空串与非数字", () => {
    expect(parsePendingRunsLimit("1")).toBe(1);
    expect(parsePendingRunsLimit("3")).toBe(3);
    expect(parsePendingRunsLimit(" 50 ")).toBe(50);

    for (const bad of ["0", "51", "-1", "1.5", "", "   ", "abc", "1e2", "+3", "NaN"]) {
      expect(parsePendingRunsLimit(bad), bad).toBeNull();
    }
  });
});
