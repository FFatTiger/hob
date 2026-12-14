import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parseReply, validateCard, type CardState } from "../src/index.ts";
import { CardView, DEFAULT_CARD_MESSAGES, InlineCardMessage, SHARE_COLORS, ZH_CARD_MESSAGES } from "../src/react/index.ts";

describe("simple-intelligent-ui/react CardView", () => {
  it("uses English defaults when no messages or translator are passed", () => {
    const parsed = parseReply('<card><choice name="pick" label="Option" options="A|B" multiple /><button primary submit>Save</button></card>');
    const seg = parsed.segments[0];
    if (!seg || seg.type !== "card") throw new Error("expected card");
    const openHtml = renderToStaticMarkup(<CardView card={seg.card} />);
    expect(openHtml).toContain(DEFAULT_CARD_MESSAGES.untitled);
    expect(openHtml).toContain(DEFAULT_CARD_MESSAGES.multipleAllowed);

    const doneHtml = renderToStaticMarkup(
      <CardView
        record={{
          card: seg.card,
          status: "done",
          result: { action: { tag: "button" }, buttonText: "Save", values: { pick: ["A"] } },
        }}
      />,
    );
    expect(doneHtml).toContain(DEFAULT_CARD_MESSAGES.submitted);
    expect(doneHtml).toContain("hc-disabled");
  });

  it("supports partial message overrides and built-in ZH_CARD_MESSAGES", () => {
    const parsed = parseReply('<card title="Check"><choice name="x" label="Tags" options="1|2" multiple /></card>');
    const seg = parsed.segments[0];
    if (!seg || seg.type !== "card") throw new Error("expected card");

    const customHtml = renderToStaticMarkup(<CardView card={seg.card} messages={{ multipleAllowed: "Pick many" }} />);
    expect(customHtml).toContain("Pick many");

    const zhHtml = renderToStaticMarkup(<CardView card={seg.card} messages={ZH_CARD_MESSAGES} />);
    expect(zhHtml).toContain("可多选");
  });

  it("supports custom renderMarkdown and falls back cleanly without one", () => {
    const parsed = parseReply('<card title="Report" subtitle="Sub **bold**">\nParagraph **strong**\n</card>');
    const seg = parsed.segments[0];
    if (!seg || seg.type !== "card") throw new Error("expected card");

    const plainHtml = renderToStaticMarkup(<CardView card={seg.card} />);
    expect(plainHtml).toContain("Sub **bold**");
    expect(plainHtml).toContain("Paragraph **strong**");

    const customHtml = renderToStaticMarkup(
      <CardView
        card={seg.card}
        renderMarkdown={({ text, className }) => <div className={`custom-md ${className ?? ""}`}>MD:{text}</div>}
      />,
    );
    expect(customHtml).toContain("custom-md qs");
    expect(customHtml).toContain("MD:Paragraph **strong**");
  });

  it("renders all semantic display components (stat, badge, item, progress, share, trend, bars, timeline, callout, table, columns, details)", () => {
    const reply = `<card title="Operations Snapshot" subtitle="Weekly check" badge="Healthy" tone="success">
<stat label="Revenue" value="$12,400" note="+8%" tone="good" trend="100,110,120,124" />
<stat label="Errors" value="3" tone="bad" />
<progress label="Rollout" steps="Build|Canary|All" current="2" />
<progress label="Checks" value="8" total="10" />
<share title="Budget" unit="$" total-label="Total">
  <part label="Compute" value="600" />
  <part label="Storage" value="300" />
  <part label="Network" value="100" />
</share>
<share style="bar" unit="h">
  <part label="Design" value="6" sub="Wireframes" />
  <part label="Build" value="14" />
</share>
<trend title="Requests" unit="req" labels="Mon|Tue|Wed|Thu" values="80|95|88|110" />
<bars title="Regions" unit="ms" sort="desc">
  <part label="US-East" value="42" />
  <part label="EU-West" value="65" />
</bars>
<timeline title="Events">
  <event time="10:00" title="Deploy started" tone="active" />
  <event time="10:15" title="Verified" tone="success" />
</timeline>
<item icon="doc" title="Invoice.pdf" sub="Paid" badge="Done" tone="success" />
<item icon="alert" title="Latency spike" value="140 ms" />
<callout tone="warning" title="Heads up">Check limits before scaling.</callout>

| Service | Latency | Status |
| --- | ---: | --- |
| API | 42 ms | <badge tone="success">OK</badge> |

<columns weights="2 1">
<col>Left col</col>
<col>Right col</col>
</columns>

<details>
<summary>More details</summary>
Hidden text
</details>
</card>`;
    const parsed = parseReply(reply);
    expect(parsed.issues).toEqual([]);
    const seg = parsed.segments[0];
    if (!seg || seg.type !== "card") throw new Error("expected card");
    expect(validateCard(seg.card).ok).toBe(true);

    const html = renderToStaticMarkup(<CardView card={seg.card} />);
    expect(html).toContain("hc-stats");
    expect(html).toContain("hc-spark");
    expect(html).toContain("hc-progress-steps");
    expect(html).toContain("hc-progress-count-mode");
    expect(html).toContain("hc-share-ring");
    expect(html).toContain("hc-share-bar");
    expect(html).toContain(SHARE_COLORS[0]);
    expect(html).toContain("hc-trend-line");
    expect(html).toContain("hc-bars");
    expect(html).toContain("hc-timeline");
    expect(html).toContain("hc-items");
    expect(html).toContain("hc-callout-warning");
    expect(html).toContain('<td class="num"><span>42 ms</span></td>');
    expect(html).toContain("hc-columns");
    expect(html).toContain("hc-collapse");
  });

  it("renders question card, live card, quick choice, and expired/done states", () => {
    const questionCard = parseReply('<card title="Confirm"><choice name="slot" label="Slot" options="AM|PM" required /><button primary submit>Book</button></card>').segments[0];
    const liveCard = parseReply('<card title="Checklist"><toggle name="a" label="Pack charger" /><input name="note" label="Note" /></card>').segments[0];
    const quickCard = parseReply('<card title="Pick one"><choice name="env" label="Target" options="Staging|Prod" /></card>').segments[0];
    if (questionCard?.type !== "card" || liveCard?.type !== "card" || quickCard?.type !== "card") throw new Error("expected cards");

    const liveHtml = renderToStaticMarkup(
      <CardView record={{ card: liveCard.card, status: "open", values: { a: true, note: "USB-C" } }} />,
    );
    expect(liveHtml).toContain('value="USB-C"');
    expect(liveHtml).toContain('checked=""');
    expect(liveHtml).not.toContain("hc-done-badge");

    const quickHtml = renderToStaticMarkup(<CardView card={quickCard.card} />);
    expect(quickHtml).toContain("hc-quick-choices");
    expect(quickHtml).toContain(">Staging</button>");
    expect(quickHtml).toContain(">Prod</button>");

    const expiredRecord: CardState = {
      card: questionCard.card,
      status: "done",
      feedback: { unavailable: "Expired" },
    };
    const expiredHtml = renderToStaticMarkup(<CardView record={expiredRecord} />);
    expect(expiredHtml).toContain("hc-ended-tag");
    expect(expiredHtml).toContain("Expired");
    expect(expiredHtml).toContain("hc-disabled");
  });

  it("renders InlineCardMessage with interleaved text and cards, including streaming skeletons", () => {
    const full = 'Here is the summary.\n\n<card title="Metrics"><stat label="Active" value="42" /></card>\n\nAnything else?';
    const html = renderToStaticMarkup(
      <InlineCardMessage
        text={full}
        renderText={(txt) => <p className="bubble">{txt}</p>}
      />,
    );
    const firstBubble = html.indexOf('<p class="bubble">Here is the summary.</p>');
    const cardIdx = html.indexOf('class="hc');
    const secondBubble = html.indexOf('<p class="bubble">Anything else?</p>');
    expect(firstBubble).toBeGreaterThanOrEqual(0);
    expect(cardIdx).toBeGreaterThan(firstBubble);
    expect(secondBubble).toBeGreaterThan(cardIdx);

    const streamingHtml = renderToStaticMarkup(
      <InlineCardMessage text={'Working...\n\n<card>\n<stat label="A" value="1" />'} streaming />,
    );
    expect(streamingHtml).toContain("hc-skeleton");
    expect(streamingHtml).toContain("hc-skeleton-title");
    expect(streamingHtml).toContain("hc-disabled");
  });

  it("ships scoped styles.css with --siu-* light and dark defaults", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    expect(css).toContain("--siu-bg");
    expect(css).toContain("--siu-text");
    expect(css).toContain("--siu-r-card");
    expect(css).toContain("--siu-fs-base");
    expect(css).toContain('[data-theme="dark"]');
    expect(css).toContain(".hc > .qs + .hc-elements { margin-top: var(--_siu-sp-8); }");
    expect(css).toContain(".hc .hc-columns { flex-direction: column; gap: var(--_siu-sp-7); }");
  });
});
