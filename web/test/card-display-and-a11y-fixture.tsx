import { useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles.css";
import "../../packages/simple-intelligent-ui/styles.css";
import { CardView } from "../src/components/CardView.tsx";
import { parseReply } from "../../packages/simple-intelligent-ui/src/index.ts";
import type { CardActionRequest, CardRecord } from "../../shared/types.ts";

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

const INTERACTION_CARDS = {
  sixCustom: makeRecord(
    "six-custom",
    '<card title="会议室选择"><form name="f"><choice name="room" label="选一间会议室" options="一号|二号|三号|四号|五号|六号" default="三号" allow-custom custom-placeholder="写自定义地点" /><button primary submit>确认</button></form></card>',
  ),
  explicitDropdownCustom: makeRecord(
    "explicit-dropdown-custom",
    '<card title="出行方式"><form name="f"><choice name="mode" label="怎么去" display="dropdown" options="地铁|打车|骑行" allow-custom /><button primary submit>提交</button></form></card>',
  ),
  formNoSubmit: {
    id: "form-no-submit",
    owner: { type: "assistant" as const, assistantId: "main" },
    status: "open" as const,
    createdAt: "2026-01-01T00:00:00Z",
    card: {
      schema: "2.0" as const,
      header: { title: "无提交按钮表单" },
      body: {
        elements: [{
          tag: "form" as const,
          name: "f1",
          elements: [
            { tag: "input" as const, name: "note", label: "备注" },
            { tag: "button" as const, text: "稍后" },
          ],
        }],
      },
    },
  },
  formWithSubmit: {
    id: "form-with-submit",
    owner: { type: "assistant" as const, assistantId: "main" },
    status: "open" as const,
    createdAt: "2026-01-01T00:00:00Z",
    card: {
      schema: "2.0" as const,
      header: { title: "带提交按钮表单" },
      body: {
        elements: [{
          tag: "form" as const,
          name: "f2",
          elements: [
            { tag: "input" as const, name: "note", label: "说明" },
            { tag: "button" as const, text: "保存说明", type: "primary_filled" as const, form_action_type: "submit" as const },
          ],
        }],
      },
    },
  },
};

function InteractionFixture() {
  const [submits, setSubmits] = useState<Array<{ cardId: string; request: CardActionRequest }>>([]);
  const [sixRecord, setSixRecord] = useState<CardRecord>(INTERACTION_CARDS.sixCustom);
  const recordSubmit = (cardId: string) => (request: CardActionRequest) => {
    setSubmits((prev) => [...prev, { cardId, request }]);
  };
  return <>
    <button type="button" data-testid="remote-complete" onClick={() => setSixRecord((cur) => ({ ...cur, status: "done", result: { action: { tag: "button" }, buttonText: "确认", values: { room: "三号" } } }))}>
      模拟另一设备提交
    </button>
    <div data-testid="six-custom">
      <CardView record={sixRecord} fresh={false} onSubmit={recordSubmit("six-custom")} />
    </div>
    <div data-testid="explicit-dropdown-custom">
      <CardView record={INTERACTION_CARDS.explicitDropdownCustom} fresh={false} onSubmit={recordSubmit("explicit-dropdown-custom")} />
    </div>
    <div data-testid="form-no-submit">
      <CardView record={INTERACTION_CARDS.formNoSubmit} fresh={false} onSubmit={recordSubmit("form-no-submit")} />
    </div>
    <div data-testid="form-with-submit">
      <CardView record={INTERACTION_CARDS.formWithSubmit} fresh={false} onSubmit={recordSubmit("form-with-submit")} />
    </div>
    <pre data-testid="submit-log">{JSON.stringify(submits)}</pre>
  </>;
}

const A11Y_CARDS = [
  makeRecord(
    "badges-all-tones",
    [
      '<card title="各色徽标" badge="成功" tone="success">',
      '<badge tone="success" text="已完成" />',
      '<badge tone="active" text="进行中" />',
      '<badge tone="warning" text="需关注" />',
      '<badge tone="danger" text="已逾期" />',
      '<badge tone="neutral" text="普通" />',
      "</card>",
    ].join("\n"),
  ),
  makeRecord(
    "a11y-trend-single",
    '<card title="单线走势"><trend title="气温变化" labels="周一|周二|周三" values="10||20" unit="℃" /></card>',
  ),
  makeRecord(
    "a11y-trend-multi",
    '<card title="双线走势"><trend title="订单对比" unit="单" labels="周一|周二|周三"><series label="堂食" values="12|15|11" /><series label="外卖" values="20|18|24" /></trend></card>',
  ),
  makeRecord(
    "a11y-bars",
    '<card title="出库对比"><bars title="各仓出库" unit="箱"><part label="华东仓" value="420" /><part label="华南仓" value="310" /></bars></card>',
  ),
];

function Fixture() {
  const params = new URLSearchParams(location.search);
  const mode = params.get("mode") || "charts";
  const theme = params.get("theme");
  const palette = params.get("palette");
  document.documentElement.classList.toggle("dark", theme === "dark");
  if (palette && palette !== "default") document.documentElement.dataset.palette = palette;
  else delete document.documentElement.dataset.palette;
  return <div style={{ maxWidth: 560, margin: "24px auto", display: "flex", flexDirection: "column", gap: 16 }}>
    {mode === "charts" ? CHARTS.map((record) => (
      <div key={record.id} data-testid={record.id}>
        <CardView record={record} fresh={false} readOnly />
      </div>
    )) : null}
    {mode === "interaction" ? <InteractionFixture /> : null}
    {mode === "a11y" ? A11Y_CARDS.map((record) => (
      <div key={record.id} data-testid={record.id}>
        <CardView record={record} fresh={false} readOnly />
      </div>
    )) : null}
  </div>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
