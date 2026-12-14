import { useCallback, useState } from "react";
import { currentLocale, t, tIn } from "../../../shared/i18n.ts";
import type { CardActionRequest, CardElement, CardRecord } from "../../../shared/types.ts";
import {
  CardView as BaseCardView,
  DEFAULT_CARD_MESSAGES,
  SHARE_COLORS,
  ZH_CARD_MESSAGES,
  type CardActionOutcome,
  type CardMarkdownProps,
  type CardValuesOutcome,
} from "../../../packages/simple-intelligent-ui/src/react/index.ts";
import { answerCard, saveCardValues } from "../store.ts";
import { ApiError } from "../api.ts";
import { Markdown } from "./Markdown.tsx";
import { Icon, isIconName } from "../icons.tsx";

export { SHARE_COLORS };

function cardElementChildren(element: CardElement): CardElement[] {
  if (element.tag === "form" || element.tag === "collapsible_panel" || element.tag === "interactive_container") return element.elements ?? [];
  if (element.tag === "column_set") return (element.columns ?? []).flatMap((column) => column.elements ?? []);
  if (element.tag === "item" && element.button) return [element.button];
  return [];
}

function hasPassword(card: CardRecord["card"]): boolean {
  const visit = (elements: CardElement[]): boolean =>
    elements.some((element) => (element.tag === "input" && element.input_type === "password") || visit(cardElementChildren(element)));
  return visit(card.body.elements);
}

/** 来源行的插件图标：用插件自己声明的图标（plugin.json 的 extensions.com.hob.plugins.icon），取不到就退回通用的插件图标。 */
function PluginIcon({ pluginId }: { pluginId: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Icon name="plugin" size={16} />;
  return <img src={`/api/plugins/${encodeURIComponent(pluginId)}/icon`} alt="" width={16} height={16} onError={() => setFailed(true)} />;
}

/**
 * 存值、按按钮失败时给用户看的一句话：说清是哪一类，不把服务端给模型的报错原文搬过来。
 * 卡片已经交过（409）要讲明白：卡已经交了，刚才那一下没算上。
 */
function cardFailureText(error: unknown, action: "save" | "submit"): { message: string; final: boolean } {
  const status = error instanceof ApiError ? error.status : 0;
  if (status === 409 && error instanceof ApiError && error.body?.code === "version_conflict") {
    return {
      message: t("卡片内容已被其他设备更新，已合并最新内容，请确认后再提交"),
      final: true,
    };
  }
  if (status === 409) {
    return {
      message: action === "save" ? t("卡片已经交过了，刚才的改动没存") : t("卡片已经交过了，这次操作没交上"),
      final: true,
    };
  }
  const reason = status === 0 ? t("网络断了") : status >= 500 ? t("Hob 这边出错了") : t("服务端没收下这次改动");
  return { message: action === "save" ? t("没保存上：{reason}", { reason }) : t("没交上：{reason}", { reason }), final: false };
}

function renderHobMarkdown({ text, className, inline }: CardMarkdownProps) {
  return <Markdown className={className} text={text} inline={inline} />;
}

function renderHobIcon(name: string, props: { size: number; w?: number; className?: string }) {
  if (!isIconName(name)) return null;
  return <Icon name={name} size={props.size} w={props.w} className={props.className} />;
}

export function CardView({
  record,
  fresh,
  itemId,
  onSubmit,
  disableIncompleteSubmit = false,
  bare = false,
  readOnly = false,
  skeleton = false,
  className = "",
}: {
  record: CardRecord;
  fresh: boolean;
  itemId?: string;
  onSubmit?: (request: CardActionRequest) => Promise<void> | void;
  disableIncompleteSubmit?: boolean;
  bare?: boolean;
  /** 只展示、不能操作（回复正文里没建记录的卡片） */
  readOnly?: boolean;
  /** 回复还在写：标题没出来前显示骨架 */
  skeleton?: boolean;
  className?: string;
}) {
  const plugin = record.owner.type === "plugin";
  const isSecretCard = Boolean(record.secret);
  const isAssistantCard = !plugin && !isSecretCard;
  const assistantMode = isAssistantCard && !onSubmit;

  const handleValuesChange = useCallback(async (delta: Record<string, unknown>, options?: { keepalive?: boolean }): Promise<CardValuesOutcome> => {
    const result = await saveCardValues(record.id, delta, options);
    if (result.ok) return { ok: true };
    const failure = cardFailureText(result.error, "save");
    return { ok: false, message: failure.message, final: failure.final };
  }, [record.id]);

  const handleAction = useCallback(async (request: CardActionRequest): Promise<CardActionOutcome> => {
    if (onSubmit) {
      await onSubmit(request);
      return { ok: true };
    }
    const result = await answerCard(record.id, request);
    if (result.ok) return { ok: true };
    const conflictRecord =
      result.error instanceof ApiError &&
      result.error.status === 409 &&
      result.error.body?.code === "version_conflict" &&
      result.error.body.card &&
      typeof result.error.body.card === "object"
        ? (result.error.body.card as CardRecord)
        : undefined;
    const failure = cardFailureText(result.error, "submit");
    return { ok: false, message: failure.message, final: failure.final, conflictRecord };
  }, [record.id, onSubmit]);

  const sourceHeader = plugin ? (
    <div className="hc-source">
      <PluginIcon pluginId={record.owner.type === "plugin" ? record.owner.pluginId : ""} />
      {record.plugin?.pluginName ?? (record.owner.type === "plugin" ? record.owner.pluginId : tIn("来源", "插件"))}
      {hasPassword(record.card) ? (
        <span className="hc-lock">
          <Icon name="lock" size={16} />
          {t("填写的内容只交给 {plugin}", { plugin: record.plugin?.pluginName ?? t("插件") })}
        </span>
      ) : null}
    </div>
  ) : isSecretCard ? (
    <div className="hc-source">
      <Icon name="key" size={16} />
      {t("Hob · 设置密钥")}
      <span className="hc-lock">
        <Icon name="lock" size={16} />
        {t("内容只保存到本机，助手看不到")}
      </span>
    </div>
  ) : null;

  const mergedClassName = [
    "b",
    "q",
    plugin ? "hc-plugin" : "",
    bare && fresh ? "enter" : "",
    className,
  ].filter(Boolean).join(" ");

  const body = (
    <BaseCardView
      record={record}
      mode={assistantMode ? "assistant" : "form"}
      keepSubmitOnDone={isSecretCard || assistantMode}
      includeVersion={assistantMode}
      disableIncompleteSubmit={disableIncompleteSubmit}
      readOnly={readOnly}
      skeleton={skeleton}
      className={mergedClassName}
      sourceHeader={sourceHeader}
      hiddenExtraFieldKeys={isSecretCard && record.secret?.label ? [record.secret.label] : undefined}
      onValuesChange={assistantMode ? handleValuesChange : undefined}
      onAction={handleAction}
      renderMarkdown={renderHobMarkdown}
      renderIcon={renderHobIcon}
      messages={currentLocale() === "en" ? DEFAULT_CARD_MESSAGES : ZH_CARD_MESSAGES}
    />
  );

  if (bare) return body;
  return <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>{body}</div>;
}
