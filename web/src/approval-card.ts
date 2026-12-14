import { t } from "../../shared/i18n.ts";
import type {
  AnswerApprovalBody,
  Approval,
  ApprovalAnswer,
  ApprovalOption,
  ApprovalQuestion,
  Card,
  CardActionRequest,
  CardElement,
  CardRecord,
} from "../../shared/types.ts";

import { CUSTOM_OPTION_VALUE } from "../../packages/simple-intelligent-ui/src/index.ts";

/** 多问题选择题切换到「自己写」时的内部选项值。 */
export { CUSTOM_OPTION_VALUE };

function questionElement(question: ApprovalQuestion, index: number): CardElement {
  const name = `q${index}`;
  const label = question.title;
  const hint = question.why ? { hint: question.why } : {};
  const placeholder = question.placeholder ? { placeholder: question.placeholder } : {};

  if (question.input === "text") {
    return { tag: "input", name, label, ...hint, ...placeholder, input_type: "text", required: true };
  }
  if (question.input === "multiline") {
    return { tag: "input", name, label, ...hint, ...placeholder, input_type: "multiline_text", required: true };
  }
  if (question.input === "number") {
    return { tag: "input", name, label, ...hint, ...placeholder, input_type: "number", required: true };
  }
  if (question.input === "date") {
    return { tag: "date_picker", name, label, ...hint, ...placeholder, required: true };
  }
  if (question.input === "time") {
    return { tag: "picker_time", name, label, ...hint, ...placeholder, required: true };
  }

  return {
    tag: "select_static",
    name,
    label,
    ...hint,
    options: question.options.map((option) => ({ text: option.label, value: option.key })),
    ...(question.recommended ? { initial_option: question.recommended } : {}),
    required: true,
    allow_custom: true,
    custom_placeholder: question.placeholder || t("自己写这个问题的答案"),
  };
}

function formatReleaseBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function appReleaseCard(approval: Approval): Card {
  const rel = approval.appRelease!;
  const elements: CardElement[] = [];
  const summaryLines = [
    `**${t("应用名称")}**：${rel.appName} (\`${rel.appId}\`)`,
    `**${t("版本")}**：\`${rel.version}\``,
    `**${t("目标来源")}**：${rel.sourceName}${rel.official ? `（${t("官方仓库：会先 fork 并开 PR")}）` : ""}`,
    ...(rel.notes ? [`**${t("更新说明")}**：${rel.notes}`] : []),
    `**${t("合计大小")}**：${t("{count} 个文件，共 {size}", { count: rel.files.length, size: formatReleaseBytes(rel.totalBytes) })}`,
    ...(rel.excluded.length
      ? [`**${t("已自动排除")}**：${rel.excluded.map((item) => t("{category} {count} 个", { category: t(item.category), count: item.count })).join(t("、"))}`]
      : []),
  ];
  elements.push({ tag: "markdown", content: summaryLines.join("\n") });

  if (rel.warnings.length) {
    const warnLines = [
      `> ${t("个人信息提醒（不阻断发布，请确认是否继续）：")}`,
      ...rel.warnings.slice(0, 12).map((w) => `- \`${w.file}:${w.line}\` · ${w.label}`),
      ...(rel.warnings.length > 12 ? [`- ${t("其余 {count} 处提醒", { count: rel.warnings.length - 12 })}`] : []),
    ];
    elements.push({ tag: "markdown", content: warnLines.join("\n") });
  }

  elements.push({
    tag: "collapsible_panel",
    header: {
      title: t("文件清单（{count} 个文件，{size}）", {
        count: rel.files.length,
        size: formatReleaseBytes(rel.totalBytes),
      }),
    },
    expanded: rel.files.length <= 15,
    elements: [
      {
        tag: "markdown",
        content: rel.files.map((f) => `- \`${f.path}\` · ${formatReleaseBytes(f.size)}`).join("\n"),
      },
    ],
  });

  for (const option of approval.options) {
    elements.push({
      tag: "button",
      element_id: `opt-${option.key}`,
      text: t(option.label),
      type: option.key === approval.recommended ? "primary_filled" : "default",
      behaviors: [{ type: "callback", value: { kind: "option", key: option.key } }],
    });
  }

  return {
    schema: "2.0",
    header: { title: t("确认发布「{name}」v{version}？", { name: rel.appName, version: rel.version }) },
    body: { elements },
  };
}

/**
 * 纯函数：把提问卡（Approval）翻译成 252 卡片 JSON。
 * 不改变 Approval 存储和提交路径，只复用卡片的组件来渲染。
 */
export function approvalToCard(approval: Approval): Card {
  if (approval.appRelease) return appReleaseCard(approval);
  const elements: CardElement[] = [];
  if (approval.detail) {
    elements.push({ tag: "markdown", content: approval.detail });
  }

  const questions = approval.questions?.length ? approval.questions : undefined;
  if (questions) {
    elements.push({
      tag: "form",
      name: "questions",
      elements: [
        ...questions.map((question, index) => questionElement(question, index)),
        {
          tag: "button",
          text: t("提交"),
          type: "primary_filled",
          form_action_type: "submit",
          behaviors: [{ type: "callback", value: { kind: "questions" } }],
        },
      ],
    });
  } else {
    for (const option of approval.options) {
      elements.push({
        tag: "button",
        element_id: `opt-${option.key}`,
        text: option.label,
        type: option.key === approval.recommended ? "primary_filled" : "default",
        behaviors: [{ type: "callback", value: { kind: "option", key: option.key } }],
      });
    }
    // 不另放输入框：想说别的，用户直接在对话框里写，发出去这张卡就结束
  }

  return {
    schema: "2.0",
    header: { title: approval.title },
    body: { elements },
  };
}

/** 把提问卡（含待答、已答、已结束状态）包成 CardView 可直接渲染的 CardRecord。 */
export function approvalToCardRecord(approval: Approval): CardRecord {
  const card = approvalToCard(approval);
  const base: CardRecord = {
    id: approval.id,
    owner: { type: "assistant", assistantId: approval.assistantId },
    ...(approval.groupId ? { groupId: approval.groupId } : {}),
    card,
    status: approval.status === "pending" ? "open" : "done",
    createdAt: approval.createdAt,
    ...(approval.answeredAt ? { updatedAt: approval.answeredAt } : {}),
  };

  if (approval.status === "expired") {
    return {
      ...base,
      feedback: { unavailable: approval.appRelease?.invalidReason ?? t("已结束") },
    };
  }

  if (approval.status === "answered") {
    const questions = approval.questions?.length ? approval.questions : undefined;
    if (questions) {
      const fields: Record<string, unknown> = {};
      const values: Record<string, unknown> = {};
      questions.forEach((question, index) => {
        const key = `q${index}`;
        const reply = approval.answers?.[index];
        if (question.input) {
          const text = reply?.text ?? "";
          fields[key] = text;
          values[key] = text;
        } else if (reply?.key) {
          fields[key] = question.options.find((option) => option.key === reply.key)?.label ?? reply.key;
          values[key] = reply.key;
        } else {
          const text = reply?.text ?? "";
          fields[key] = text;
          if (text) {
            values[key] = CUSTOM_OPTION_VALUE;
            values[`${key}__custom`] = text;
          } else {
            values[key] = "";
          }
        }
      });
      if (approval.answerText) {
        fields[t("补充")] = approval.answerText;
      }
      return {
        ...base,
        result: { action: { kind: "questions" }, buttonText: t("提交"), fields, values },
      };
    }

    const chosen = approval.chosen ? approval.options.find((option) => option.key === approval.chosen) : undefined;
    const answerLabel = chosen ? t(chosen.label) : approval.answerText ?? approval.chosen ?? "";
    return {
      ...base,
      result: {
        action: approval.chosen ? { kind: "option", key: approval.chosen } : { kind: "other" },
        buttonText: answerLabel,
      },
    };
  }

  return base;
}

/** 把 CardView 回调的提交参数转成 POST /api/approvals/:id 所需的 AnswerApprovalBody。 */
export function approvalAnswerFromAction(approval: Approval, request: CardActionRequest): AnswerApprovalBody | undefined {
  const action = request.action ?? {};
  const formValue = request.form_value ?? {};
  const questions = approval.questions?.length ? approval.questions : undefined;

  if (questions) {
    const answers: ApprovalAnswer[] = questions.map((question, index) => {
      const key = `q${index}`;
      const raw = formValue[key];
      if (question.input) {
        return { text: raw === undefined || raw === null ? "" : String(raw).trim() };
      }
      if (raw === CUSTOM_OPTION_VALUE) {
        return { text: String(formValue[`${key}__custom`] ?? "").trim() };
      }
      return { key: raw as ApprovalOption["key"] };
    });
    return { answers };
  }

  if (action.kind === "option" && (action.key === "A" || action.key === "B" || action.key === "C")) {
    return { key: action.key };
  }

  return undefined;
}
