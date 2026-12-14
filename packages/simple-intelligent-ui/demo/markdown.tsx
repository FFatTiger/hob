import { Fragment, type ReactNode } from "react";
import { badgeToneName, parseAttrs } from "../src/index.js";

const INLINE_TOKEN_RE = /<badge\b([^>]*?)\s*\/>|<badge\b([^>]*)>([\s\S]*?)<\/badge>|\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi;

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) out.push(text.slice(last, idx));
    if (match[1] !== undefined) {
      const attrs = parseAttrs(match[1]);
      const tone = badgeToneName(typeof attrs.tone === "string" ? attrs.tone : undefined);
      const label = typeof attrs.text === "string" ? attrs.text : "";
      if (label) out.push(<span key={key++} className={`hc-badge hc-badge-${tone}`}>{label}</span>);
    } else if (match[2] !== undefined) {
      const attrs = parseAttrs(match[2]);
      const tone = badgeToneName(typeof attrs.tone === "string" ? attrs.tone : undefined);
      const label = (match[3] ?? "").trim();
      if (label) out.push(<span key={key++} className={`hc-badge hc-badge-${tone}`}>{label}</span>);
    } else if (match[4] !== undefined) {
      out.push(<strong key={key++}>{match[4]}</strong>);
    } else if (match[5] !== undefined) {
      out.push(<code key={key++}>{match[5]}</code>);
    } else if (match[6] !== undefined && match[7] !== undefined) {
      out.push(<a key={key++} href={match[7]} target="_blank" rel="noreferrer">{match[6]}</a>);
    }
    last = idx + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Lightweight zero-dependency Markdown renderer for the interactive demo. */
export function DemoMarkdown({ text, className, inline }: { text: string; className?: string; inline?: boolean }) {
  if (inline) return <span className={className}>{renderInline(text)}</span>;

  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const content = renderInline(heading[2]!);
      if (level === 1) blocks.push(<h1 key={key++}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={key++}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={key++}>{content}</h3>);
      else blocks.push(<h4 key={key++}>{content}</h4>);
      i += 1;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        items.push(<li key={items.length}>{renderInline(lines[i]!.replace(/^\s*[-*]\s+/, ""))}</li>);
        i += 1;
      }
      blocks.push(<ul key={key++}>{items}</ul>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,4})\s+/.test(lines[i]!) && !/^\s*[-*]\s+/.test(lines[i]!)) {
      para.push(lines[i]!);
      i += 1;
    }
    blocks.push(
      <p key={key++}>
        {para.map((part, idx) => (
          <Fragment key={idx}>
            {idx > 0 ? <br /> : null}
            {renderInline(part)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className={className}>{blocks}</div>;
}
