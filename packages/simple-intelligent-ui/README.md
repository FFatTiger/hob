# simple-intelligent-ui

Lightweight inline semantic cards for AI chat streams.

## What it is (and is not)

**simple-intelligent-ui** lets an LLM drop structured, interactive `<card>...</card>` blocks directly inside a normal Markdown chat reply—rendering **bubble → card → bubble** in the exact order written, without tool calls or full-page code generation.

- **Lightweight prompt budget (~2 KB cheatsheet)**: small and mid-sized models can write valid cards in a single turn.
- **Forgiving streaming parser**: cards stream progressively; unknown attributes are ignored, unclosed tags auto-close, and broken syntax degrades to plain text instead of breaking the UI or forcing retries.
- **Two-stage chat interaction**: editing fields saves values silently (`onValuesChange`) without waking the model; pressing an action button (`onAction`) submits a snapshot of all field values and freezes the card. Cards with fields and no buttons act as live checklists; a single `<choice>` with no buttons renders directly as quick-reply buttons.
- **Mobile-first styling**: 44 px touch targets, 16 px inputs (no iOS zoom), bottom sheets for long selects, sticky first columns on wide tables, and light/dark CSS variables scoped under `.hc`.

**What it is not:** a sandbox for generating arbitrary web apps, 3D scenes, maps, or reactive calculators inside chat. Use plain chat bubbles for short answers, **simple-intelligent-ui** for scannable metrics/lists/forms inside the conversation, and dedicated pages/iframes/MCP Apps for full applications.

## 5-Minute Quickstart

### 1. Teach the model

Append the cheatsheet from `simple-intelligent-ui/prompt` to your system prompt:

```ts
import { getCardCheatsheet } from "simple-intelligent-ui/prompt";

const systemPrompt = [
  "You are a helpful assistant.",
  getCardCheatsheet("en"), // or "zh"
].join("\n\n");
```

### 2. Parse & render in React

Import the scoped stylesheet once and render any model reply with `<InlineCardMessage />` (or parse manually with `parseReply` + `<CardView />`):

```tsx
import { useState } from "react";
import { InlineCardMessage } from "simple-intelligent-ui/react";
import type { CardActionRequest, CardState } from "simple-intelligent-ui";
import "simple-intelligent-ui/styles.css";

const sampleReply = `Here are the two candidate windows for maintenance.

<card title="Maintenance Window" badge="Needs decision" tone="warning">
<stat label="Estimated Downtime" value="12 min" tone="good" />
<stat label="Affected Jobs" value="3" tone="neutral" />
<choice name="window" label="Pick a slot" options="Sat 02:00 UTC|Sun 04:00 UTC" required />
<toggle name="notify" label="Post status update beforehand" checked />
<button primary submit action="schedule">Confirm window</button>
<button action="defer">Postpone</button>
</card>

Let me know if you want a dry run first.`;

export function AssistantMessage({ text, streaming }: { text: string; streaming?: boolean }) {
  const [records, setRecords] = useState<Array<CardState | undefined>>([]);

  async function handleAction(req: CardActionRequest, { cardIndex, card }: { cardIndex: number; card: CardState["card"] }) {
    // 1. Freeze the card with the submitted snapshot
    setRecords((prev) => {
      const next = [...prev];
      next[cardIndex] = {
        card,
        status: "done",
        result: {
          action: req.action,
          actionId: req.action_id,
          buttonText: req.button_text,
          values: req.form_value,
        },
      };
      return next;
    });

    // 2. Send the user's answer back to your model/backend
    await fetch("/api/chat/card-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
  }

  return (
    <InlineCardMessage
      text={text}
      streaming={streaming}
      records={records}
      onAction={handleAction}
    />
  );
}
```

### Subpath exports

| Import path | Contents | Dependencies |
|---|---|---|
| `simple-intelligent-ui` | Types, `parseReply`, streaming helpers, `validateCard`, `formatCardIssues`, chart preprocessors, plain-text exporters | None (zero runtime / DOM / Node deps) |
| `simple-intelligent-ui/react` | `CardView`, `InlineCardMessage`, bundled icons, default English messages (`DEFAULT_CARD_MESSAGES` / `ZH_CARD_MESSAGES`) | `react`, `react-dom` (peer) |
| `simple-intelligent-ui/styles.css` | Scoped card styles (`.hc`) with `--siu-*` light & dark CSS variables | None |
| `simple-intelligent-ui/prompt` | `CARD_CHEATSHEET_EN`, `CARD_CHEATSHEET_ZH`, `CARD_GUIDE_EN`, `CARD_GUIDE_ZH`, `getCardCheatsheet`, `getCardGuide` | None |

## Component Catalog

### Display

| Tag | Purpose |
|---|---|
| `<card title subtitle badge tone>` | Root card container; supports standard Markdown (paragraphs, lists, GFM tables, `---`, `https://` images) inside |
| `<stat label value unit note tone trend />` | Key metric tile; consecutive `<stat>` tags lay out horizontally, optional sparkline via `trend="1,2,3"` |
| `<badge tone>Label</badge>` | Semantic status pill (`success`, `info`, `warning`, `danger`, `neutral`), usable standalone, inline in text, or in table cells |
| `<item icon thumb title sub badge value>` | Divided list row with leading icon/thumbnail and one trailing slot (`badge`, `value`, or child `<button>`) |
| `<progress label steps current \| value total />` | Fixed step workflow or numeric count bar |
| `<share title unit total-label style="ring\|bar">` | Part-to-whole donut or segmented bar with `<part label value sub />` (auto-calculates percentages, groups > 8 items) |
| `<trend title unit style="line\|bar" labels values>` | Time-series line or bar chart (supports 1–3 `<series label values />` children) |
| `<bars title unit sort="asc\|desc">` | Horizontal comparison bars with `<part label value sub />` (supports negative values) |
| `<timeline title>` | Chronological `<event time title sub tone />` list |
| `<callout tone title>...</callout>` | Highlighted notice or warning box (`info`, `warning`, `danger`) |
| `<columns weights><col>...</col></columns>` | Compact multi-column layout (stacks automatically on narrow screens) |
| `<details open><summary>...</summary>...</details>` | Collapsible disclosure panel |

### Interactive

| Tag | Purpose |
|---|---|
| `<input name label type="text\|multiline\|number" min max default placeholder required />` | Single-line, multiline, or numeric stepper input |
| `<choice name label options="A\|B\|C" default multiple allow-custom display="chips\|dropdown" required />` | Single- or multi-select (chips, radio rows, desktop menu, or mobile bottom sheet); renders as quick-reply buttons when alone with no buttons |
| `<date name label default required />` | Date picker |
| `<time name label default required />` | Time picker |
| `<datetime name label default required />` | Date-time picker |
| `<toggle name label checked />` | Boolean switch |
| `<button primary\|danger\|ghost submit url action>Label</button>` | Action button (submits & freezes card) or external `http(s)://` link button (`url`) |
