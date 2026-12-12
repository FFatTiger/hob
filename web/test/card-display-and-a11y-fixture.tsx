import { createRoot } from "react-dom/client";
import "../src/styles.css";
import { CardView } from "../src/components/CardView.tsx";
import { parseReply } from "../../shared/inline-cards.ts";
import type { CardRecord } from "../../shared/types.ts";

function makeRecord(id: string, markup: string): CardRecord {
  const seg = parseReply(markup).segments.find((s) => s.type === "card");
  if (!seg || seg.type !== "card") throw new Error(`No card parsed for ${id}`);
  return {
    id,
    owner: { type: "assistant", assistantId: "main" },
    card: seg.card,
    status: "open",
    createdAt: "2026-01-01T00:00:00Z",
  };
}

const CHARTS = [
  makeRecord("trend-gap-line", '<card title="缺测折线"><trend labels="一|二|三|四|五" values="10|14||22|30" unit="℃" /></card>'),
  makeRecord("trend-gap-bar", '<card title="缺测柱状"><trend style="bar" labels="一|二|三|四" values="10||20|30" unit="单" /></card>'),
  makeRecord("trend-neg-bar", '<card title="全负柱状"><trend style="bar" labels="一|二|三" values="-101|-102|-103" unit="元" /></card>'),
  makeRecord("trend-mixed-bar", '<card title="正负混合柱状"><trend style="bar" labels="一|二|三|四" values="-20|10|-5|30" unit="元" /></card>'),
  makeRecord("trend-zero-bar", '<card title="全零柱状"><trend style="bar" labels="一|二|三" values="0|0|0" unit="元" /></card>'),
];

function Fixture() {
  const params = new URLSearchParams(location.search);
  const mode = params.get("mode") || "charts";
  const theme = params.get("theme");
  if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
  return <div style={{ maxWidth: 560, margin: "24px auto", display: "flex", flexDirection: "column", gap: 16 }}>
    {mode === "charts" ? CHARTS.map((record) => (
      <div key={record.id} data-testid={record.id}>
        <CardView record={record} fresh={false} readOnly />
      </div>
    )) : null}
  </div>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
