// 主助手查看、修改 Hob 设置的工具：只给主助手在一对一主对话里使用。
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import type { CardRecord, Place } from "../../shared/types.ts";
import { newId } from "./ids.ts";
import { placeFields } from "./place.ts";
import type { HobRuntime } from "./runtime.ts";
import {
  listSettingsAreas,
  readSettingsArea,
  resolveSecretField,
  updateSettingsArea,
  type SettingsAreaContext,
} from "./settings-areas.ts";
import { sanitizeErrorSummary } from "./text.ts";

type Tool = ToolDefinition<any, any>;

function ok(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

function endTurn(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, terminate: true };
}

function formatSettingsChangedNote(changed: string[]): string {
  const translated = changed.map((item) => t(item));
  const sep = t("、");
  const joined = translated.join(sep);
  const summary = translated.length <= 2 || [...joined].length <= 24
    ? joined
    : t("{first}{sep}{second} 等 {n} 项", {
        first: translated[0]!,
        sep,
        second: translated[1]!,
        n: translated.length,
      });
  return t("设置已修改 · {summary}", { summary });
}

export function buildSettingsTools(
  runtime: HobRuntime,
  assistantId: string,
  place?: Place,
  options: { primary?: boolean } = {},
): Tool[] {
  if (!options.primary || place?.groupId || place?.topicId) return [];

  const ctx: SettingsAreaContext = {
    runtime,
    home: runtime.home,
    releaseSessions: () => runtime.router.releaseSessions(),
  };

  return [
    {
      name: "show_settings",
      label: "查看设置",
      description: "查看 Hob 自己的设置。不填 area 列出有哪几块设置、各在界面哪里；填 area 返回这一块现在的值、每一项是什么意思、能填什么。密钥只显示配没配。",
      parameters: Type.Object({
        area: Type.Optional(Type.String({ description: "可选，哪一块设置的 id；不填列出全部" })),
      }),
      execute: async (_id, params: { area?: unknown }) => {
        const area = typeof params.area === "string" ? params.area.trim() : "";
        if (!area) {
          return ok(
            listSettingsAreas()
              .map((item) => `- ${item.id}｜${item.name}：${item.summary}（${item.where}${item.editable ? "" : "，只读"}）`)
              .join("\n"),
          );
        }
        try {
          return ok(await readSettingsArea(ctx, area));
        } catch (error) {
          return fail(sanitizeErrorSummary(error, { fallback: "查看设置失败，请稍后重试。" }));
        }
      },
    },
    {
      name: "update_settings",
      label: "修改设置",
      description: "修改 Hob 自己的设置，和用户在设置页里改一样，改完马上生效。改之前先用 show_settings 看这一块现在的值和每一项能填什么。密钥、令牌、密码这类值不经过你：要填这类值时用 request_secret 请用户自己填。",
      parameters: Type.Object({
        area: Type.String({ description: "哪一块设置的 id" }),
        changes: Type.Object({}, { additionalProperties: true, description: "要改的项和新值，只写要改的，写法照 show_settings 返回的说明" }),
      }),
      execute: async (_id, params: { area?: unknown; changes?: unknown }) => {
        const area = typeof params.area === "string" ? params.area.trim() : "";
        if (!area) return fail("area 不能为空：先用 show_settings() 查看有哪些设置块。");
        if (!params.changes || typeof params.changes !== "object" || Array.isArray(params.changes)) {
          return fail("changes 必须是一个对象，写明要改的字段和新值。");
        }
        try {
          const outcome = await updateSettingsArea(ctx, area, params.changes as Record<string, unknown>);
          if (outcome.changed.length > 0) {
            await runtime.router.addItem(
              assistantId,
              { kind: "note", icon: "info", text: formatSettingsChangedNote(outcome.changed) },
              place,
            );
          }
          const parts: string[] = [];
          if (outcome.details.length) parts.push(outcome.details.join("；"));
          else parts.push("设置未发生变化（与当前值相同）。");
          if (outcome.effectiveNote) parts.push(outcome.effectiveNote);
          if (outcome.testResult) parts.push(outcome.testResult);
          return ok(parts.join("\n"));
        } catch (error) {
          return fail(sanitizeErrorSummary(error, { fallback: "修改设置失败，请稍后重试。" }));
        }
      },
    },
    {
      name: "request_secret",
      label: "请求填写密钥",
      description: "请用户填一个密钥、令牌或密码：对话里出一张卡，用户在卡上填，Hob 直接存好，你看不到这个值，只会收到填没填好。",
      parameters: Type.Object({
        area: Type.String({ description: "哪一块设置的 id" }),
        field: Type.String({ description: "要填的是哪一项，照 show_settings 返回的名字" }),
        reason: Type.String({ description: "一句话告诉用户为什么要填、去哪拿" }),
      }),
      execute: async (_id, params: { area?: unknown; field?: unknown; reason?: unknown }) => {
        const area = typeof params.area === "string" ? params.area.trim() : "";
        const field = typeof params.field === "string" ? params.field.trim() : "";
        const reason = typeof params.reason === "string" ? params.reason.trim() : "";
        if (!area || !field || !reason) {
          return fail("area、field 和 reason 都要填写清楚。");
        }
        try {
          const resolved = await resolveSecretField(ctx, area, field);
          const formElements = resolved.inputKind === "credentials"
            ? [
                {
                  tag: "input" as const,
                  name: "username",
                  label: t("用户名"),
                  input_type: "text" as const,
                  placeholder: t("请输入代理用户名"),
                  required: false,
                },
                {
                  tag: "input" as const,
                  name: "password",
                  label: t("密码"),
                  input_type: "password" as const,
                  placeholder: t("请输入代理密码"),
                  required: false,
                },
              ]
            : [
                {
                  tag: "input" as const,
                  name: "secret",
                  label: t("密钥"),
                  input_type: "password" as const,
                  placeholder: t("请输入{label}", { label: resolved.label }),
                  required: true,
                },
              ];
          const record: CardRecord = {
            id: newId("c-"),
            owner: { type: "assistant", assistantId },
            secret: { area: resolved.area.id, field: resolved.field, label: resolved.label },
            ...placeFields(place),
            card: {
              schema: "2.0",
              header: {
                title: resolved.label,
                subtitle: reason,
              },
              body: {
                elements: [
                  {
                    tag: "form",
                    name: "secret_form",
                    elements: [
                      ...formElements,
                      {
                        tag: "button",
                        text: t("取消"),
                        type: "default",
                        behaviors: [{ type: "callback", value: { kind: "cancel" } }],
                      },
                      {
                        tag: "button",
                        text: t("保存"),
                        type: "primary_filled",
                        form_action_type: "submit",
                        behaviors: [{ type: "callback", value: { kind: "save" } }],
                      },
                    ],
                  },
                ],
              },
            },
            status: "open",
            createdAt: new Date().toISOString(),
          };
          await runtime.router.addCard(assistantId, record, place);
          return endTurn(`已向用户发出填写「${resolved.label}」的卡片，这一轮先到这里；用户填写或取消后，结果会回到对话。`);
        } catch (error) {
          return fail(sanitizeErrorSummary(error, { fallback: "发起密钥填写失败，请稍后重试。" }));
        }
      },
    },
  ];
}
