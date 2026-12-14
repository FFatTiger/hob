import { useEffect, useMemo, useRef, useState } from "react";
import { parseReply, type Card, type CardActionRequest, type CardState } from "../src/index.js";
import { InlineCardMessage } from "../src/react/index.js";
import { DEMO_EXAMPLES } from "./examples.js";
import { DemoMarkdown } from "./markdown.js";

interface EventEntry {
  id: number;
  kind: "onAction" | "onValuesChange";
  time: string;
  payload: unknown;
}

function initialParam(name: string): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(name);
}

function formatClock(date = new Date()): string {
  return date.toTimeString().slice(0, 8);
}

export function App() {
  const initialExample = useMemo(() => {
    const id = initialParam("example");
    return DEMO_EXAMPLES.find((item) => item.id === id) ?? DEMO_EXAMPLES[0]!;
  }, []);

  const [activeId, setActiveId] = useState(initialExample.id);
  const [source, setSource] = useState(initialExample.reply);
  const [theme, setTheme] = useState<"light" | "dark">(() => (initialParam("theme") === "dark" ? "dark" : "light"));
  const [viewport, setViewport] = useState<"desktop" | "mobile">(() => (initialParam("viewport") === "mobile" ? "mobile" : "desktop"));
  const [streaming, setStreaming] = useState(false);
  const [streamOffset, setStreamOffset] = useState(initialExample.reply.length);
  const [records, setRecords] = useState<Array<CardState | undefined>>([]);
  const [events, setEvents] = useState<EventEntry[]>([]);
  const eventSeqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => () => {
    if (timerRef.current) clearInterval(timerRef.current);
  }, []);

  const stopStreaming = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = undefined;
    }
    setStreaming(false);
    setStreamOffset(source.length);
  };

  const startStreaming = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    setRecords([]);
    setStreaming(true);
    setStreamOffset(0);
    const full = source;
    let pos = 0;
    timerRef.current = setInterval(() => {
      pos = Math.min(full.length, pos + 6);
      setStreamOffset(pos);
      if (pos >= full.length) {
        if (timerRef.current) clearInterval(timerRef.current);
        timerRef.current = undefined;
        setStreaming(false);
      }
    }, 24);
  };

  const selectExample = (id: string) => {
    const next = DEMO_EXAMPLES.find((item) => item.id === id);
    if (!next) return;
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = undefined;
    }
    setStreaming(false);
    setActiveId(next.id);
    setSource(next.reply);
    setStreamOffset(next.reply.length);
    setRecords([]);
  };

  const displayedText = streaming ? source.slice(0, streamOffset) : source;
  const parsed = useMemo(() => parseReply(displayedText, { streaming }), [displayedText, streaming]);

  const pushEvent = (kind: EventEntry["kind"], payload: unknown) => {
    setEvents((prev) => [{ id: ++eventSeqRef.current, kind, time: formatClock(), payload }, ...prev].slice(0, 20));
  };

  const handleAction = (request: CardActionRequest, { cardIndex, card }: { cardIndex: number; card: Card }) => {
    pushEvent("onAction", { cardIndex, ...request });
    setRecords((prev) => {
      const next = [...prev];
      const existing = next[cardIndex];
      next[cardIndex] = {
        ...existing,
        card,
        status: "done",
        values: { ...(existing?.values ?? {}), ...(request.form_value ?? {}) },
        result: {
          action: request.action,
          actionId: request.action_id,
          buttonText: request.button_text,
          values: request.form_value,
        },
      };
      return next;
    });
  };

  const handleValuesChange = (
    delta: Record<string, unknown>,
    { cardIndex, card }: { keepalive?: boolean; cardIndex: number; card: Card },
  ) => {
    pushEvent("onValuesChange", { cardIndex, delta });
    setRecords((prev) => {
      const next = [...prev];
      const existing = next[cardIndex];
      if (existing?.status === "done") return prev;
      next[cardIndex] = {
        ...existing,
        card,
        status: "open",
        values: { ...(existing?.values ?? {}), ...delta },
        valuesUpdatedAt: new Date().toISOString(),
      };
      return next;
    });
  };

  const cardCount = parsed.segments.filter((s) => s.type === "card").length;

  return (
    <div className="demo-shell">
      <header className="demo-header">
        <div className="demo-header-top">
          <div className="demo-brand">
            <h1>simple-intelligent-ui</h1>
            <span>Inline semantic cards for AI chat streams</span>
          </div>
          <div className="demo-controls">
            <button
              type="button"
              className={`demo-btn${streaming ? " active" : " primary"}`}
              onClick={streaming ? stopStreaming : startStreaming}
            >
              {streaming ? "Stop streaming" : "Simulate streaming"}
            </button>
            <button
              type="button"
              className="demo-btn"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
            >
              {theme === "light" ? "Dark mode" : "Light mode"}
            </button>
            <button
              type="button"
              className={`demo-btn${viewport === "mobile" ? " active" : ""}`}
              onClick={() => setViewport((v) => (v === "desktop" ? "mobile" : "desktop"))}
            >
              {viewport === "desktop" ? "Mobile 390px" : "Desktop width"}
            </button>
            <button
              type="button"
              className="demo-btn"
              onClick={() => {
                setRecords([]);
                setEvents([]);
              }}
            >
              Reset state
            </button>
          </div>
        </div>
        <nav className="demo-examples" aria-label="Examples">
          {DEMO_EXAMPLES.map((example) => (
            <button
              key={example.id}
              type="button"
              className={`demo-pill${activeId === example.id ? " active" : ""}`}
              onClick={() => selectExample(example.id)}
            >
              {example.label}
            </button>
          ))}
        </nav>
      </header>

      <main className="demo-main">
        <section className="demo-editor-pane">
          <div className="demo-pane-bar">
            <span className="demo-pane-title">Model Reply (Markdown + &lt;card&gt;)</span>
            <span>
              {parsed.segments.length} segments · {cardCount} {cardCount === 1 ? "card" : "cards"}
              {parsed.issues.length ? ` · ${parsed.issues.length} ${parsed.issues.length === 1 ? "issue" : "issues"}` : ""}
            </span>
          </div>
          <textarea
            className="demo-textarea"
            aria-label="Model reply source"
            spellCheck={false}
            value={source}
            onChange={(e) => {
              if (streaming) stopStreaming();
              setSource(e.target.value);
              setStreamOffset(e.target.value.length);
              setRecords([]);
            }}
          />
          {parsed.issues.length > 0 ? (
            <div className="demo-issues" role="status">
              <strong>Parser issues ({parsed.issues.length}) — rendered with graceful fallback:</strong>
              <ul>
                {parsed.issues.map((issue, idx) => (
                  <li key={idx}><code>{issue.code}</code>: {issue.message}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <aside className="demo-events" aria-label="Card callback events">
            <div className="demo-events-head">
              <span>Callback log (onAction / onValuesChange)</span>
              {events.length > 0 ? (
                <button type="button" className="demo-events-clear" onClick={() => setEvents([])}>
                  Clear
                </button>
              ) : null}
            </div>
            <div className="demo-events-body">
              {events.length === 0 ? (
                <div className="demo-events-empty">Edit a field or click a card button to inspect payloads here.</div>
              ) : (
                events.map((ev) => (
                  <div className="demo-event-row" key={ev.id}>
                    <div className="demo-event-meta">
                      <span className={`demo-event-kind ${ev.kind === "onAction" ? "action" : "values"}`}>{ev.kind}</span>
                      <span className="demo-event-time">{ev.time}</span>
                    </div>
                    <pre className="demo-event-json">{JSON.stringify(ev.payload, null, 2)}</pre>
                  </div>
                ))
              )}
            </div>
          </aside>
        </section>

        <section className="demo-preview-pane">
          <div className="demo-pane-bar">
            <span className="demo-pane-title">Live Chat Stream Preview</span>
            {streaming ? (
              <span className="demo-stream-badge">
                Streaming… {Math.round((streamOffset / Math.max(1, source.length)) * 100)}%
              </span>
            ) : (
              <span>{viewport === "mobile" ? "390px mobile frame" : "Desktop chat stream"}</span>
            )}
          </div>
          <div className="demo-canvas">
            <div className={`demo-stream${viewport === "mobile" ? " mobile-frame" : ""}`}>
              <InlineCardMessage
                text={displayedText}
                streaming={streaming}
                records={records}
                onAction={handleAction}
                onValuesChange={handleValuesChange}
                renderText={(text) => <DemoMarkdown className="demo-bubble" text={text} />}
                renderMarkdown={({ text, className, inline }) => (
                  <DemoMarkdown className={className} text={text} inline={inline} />
                )}
              />
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
