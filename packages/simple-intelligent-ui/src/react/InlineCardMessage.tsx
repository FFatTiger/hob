import { Fragment, type ReactNode } from "react";
import { parseReply } from "../inline-cards.ts";
import type { Card, CardActionRequest, CardState } from "../types.ts";
import { CardView, type CardActionOutcome, type CardMarkdownProps, type CardValuesOutcome } from "./CardView.tsx";
import type { CardMessages, CardTranslator } from "./messages.ts";

export interface InlineCardMessageProps {
  /** Model reply text, possibly containing `<card>...</card>` blocks. */
  text: string;
  /** Set true while the reply is still streaming. */
  streaming?: boolean;
  /** Optional stateful records aligned with card segments (index 0, 1, ...). */
  records?: ReadonlyArray<CardState | undefined>;
  /** Called when the user triggers an action button or quick-choice option on a card. */
  onAction?: (request: CardActionRequest, context: { cardIndex: number; card: Card }) => Promise<CardActionOutcome | void> | CardActionOutcome | void;
  /** Called (debounced) when the user edits fields on a card. */
  onValuesChange?: (
    delta: Record<string, unknown>,
    options: { keepalive?: boolean; cardIndex: number; card: Card },
  ) => Promise<CardValuesOutcome | void> | CardValuesOutcome | void;
  /** Custom renderer for text segments between cards (defaults to `<div style={{ whiteSpace: "pre-wrap" }}>`). */
  renderText?: (text: string, index: number) => ReactNode;
  /** Custom Markdown renderer passed into each CardView. */
  renderMarkdown?: (props: CardMarkdownProps) => ReactNode;
  /** Custom icon renderer override. */
  renderIcon?: (name: string, props: { size: number; w?: number; className?: string }) => ReactNode;
  /** Partial UI message overrides (English by default). */
  messages?: Partial<CardMessages>;
  /** Optional host i18n translator function. */
  t?: CardTranslator;
  /** Optional custom link handler. */
  onOpenUrl?: (url: string) => void;
  /** Extra CSS class applied to each rendered CardView. */
  cardClassName?: string;
}

/**
 * Parses a model reply containing `<card>...</card>` tags and renders interleaved
 * text segments and interactive `<CardView />` cards in order.
 */
export function InlineCardMessage({
  text,
  streaming = false,
  records,
  onAction,
  onValuesChange,
  renderText,
  renderMarkdown,
  renderIcon,
  messages,
  t,
  onOpenUrl,
  cardClassName,
}: InlineCardMessageProps) {
  const { segments } = parseReply(text, { streaming });
  let cardIndex = 0;

  return (
    <>
      {segments.map((segment, segIdx) => {
        if (segment.type === "text") {
          const content = renderText
            ? renderText(segment.text, segIdx)
            : <div style={{ whiteSpace: "pre-wrap" }}>{segment.text}</div>;
          return <Fragment key={`text-${segIdx}`}>{content}</Fragment>;
        }
        const idx = cardIndex++;
        const record = records?.[idx];
        const readOnly = Boolean(segment.streaming || !segment.closed || segment.interactionBroken);
        return (
          <CardView
            key={`card-${idx}`}
            card={record ? undefined : segment.card}
            record={record}
            readOnly={readOnly}
            skeleton={segment.streaming}
            className={cardClassName}
            renderMarkdown={renderMarkdown}
            renderIcon={renderIcon}
            messages={messages}
            t={t}
            onOpenUrl={onOpenUrl}
            onAction={onAction ? (req) => onAction(req, { cardIndex: idx, card: record?.card ?? segment.card }) : undefined}
            onValuesChange={onValuesChange ? (delta, opts) => onValuesChange(delta, { ...opts, cardIndex: idx, card: record?.card ?? segment.card }) : undefined}
          />
        );
      })}
    </>
  );
}
