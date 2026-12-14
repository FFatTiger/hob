export interface DemoExample {
  id: string;
  label: string;
  reply: string;
}

export const DEMO_EXAMPLES: DemoExample[] = [
  {
    id: "stats",
    label: "Stats & Share",
    reply: `Roasting volume climbed steadily this week, with Ethiopian single-origin leading the mix.

<card title="Roastery Weekly Snapshot" subtitle="Batch log · Oct 12 – Oct 18" badge="On target" tone="success">
<stat label="Roasted Output" value="318" unit="kg" note="+9.4% vs last week" tone="good" trend="245,262,278,291,318" />
<stat label="Waste Rate" value="1.8%" note="Target ≤ 2.5%" tone="good" />
<stat label="Open Wholesale" value="6" unit="orders" note="2 shipping today" />

<share title="Bean Origin Mix" unit="kg" total-label="Total">
  <part label="Ethiopia Yirgacheffe" value="132" />
  <part label="Colombia Huila" value="94" />
  <part label="Guatemala Antigua" value="58" />
  <part label="Decaf Swiss Water" value="34" />
</share>
</card>

Want me to draft next week's green-bean restock order?`,
  },
  {
    id: "items",
    label: "Items & Progress",
    reply: `Three out of four fulfillment stages are complete; one international parcel still needs a customs note.

<card title="Bookshop Order #4821" subtitle="24 titles · Autumn catalog pre-orders" badge="Packing" tone="info">
<progress label="Fulfillment Stages" steps="Picked|Checked|Packed|Shipped" current="3" />
<progress label="Parcels Labeled" value="19" total="24" />

<item icon="doc" title="Domestic Standard (18 parcels)" sub="Courier pickup scheduled for 16:30" badge="Ready" tone="success" />
<item icon="globe" title="EU Air Mail (4 parcels)" sub="Customs invoice attached" value="4.6 kg" />
<item icon="alert" title="Japan Express (2 parcels)" sub="Missing HS code on art monograph">
  <button action="fix_customs">Add HS code</button>
</item>
</card>`,
  },
  {
    id: "table",
    label: "Table & Details",
    reply: `Here is how the three weekend lens rental kits compare on price, weight, and pickup availability.

<card title="Weekend Camera Gear Rental" subtitle="Fri 18:00 – Mon 10:00 · 3-day rate" badge="In stock" tone="info">
| Kit | Rate | Weight | Status |
| --- | ---: | ---: | --- |
| 35mm f/1.4 Prime | $48 | 524 g | <badge tone="success">Ready</badge> |
| 24–70mm f/2.8 Zoom | $64 | 695 g | <badge tone="warning">1 left</badge> |
| 70–200mm f/4 Tele | $58 | 794 g | <badge tone="success">Ready</badge> |

<columns weights="1 1">
<col>
**Best for street walks**
Lightest kit with fastest aperture for evening light.
</col>
<col>
**Best all-rounder**
Covers portraits and interiors without lens swaps.
</col>
</columns>

<details>
<summary>Deposit & damage waiver terms</summary>

- Standard security hold: **$200** (released on return)
- Optional accidental damage cover: **$12/day**
- Free cancellation up to 24 hours before pickup
</details>
</card>`,
  },
  {
    id: "trend",
    label: "Timeline & Trend",
    reply: `The east bay warmed up after the vent motor jammed at 14:10, then returned to target once the manual override kicked in.

<card title="Botanical Greenhouse — East Bay" subtitle="24-hour sensor telemetry & incident log" badge="Recovered" tone="success">
<trend title="Bay Temperature" unit="°C" labels="08:00|10:00|12:00|14:00|16:00|18:00" values="21.4|22.8|24.1|28.6|24.9|22.1" />

<bars title="Humidity Delta vs Target" unit="%" sort="desc">
  <part label="Fern House" value="4" sub="Slightly humid" />
  <part label="Orchid Nursery" value="1" />
  <part label="East Bay" value="-6" sub="Drying after vent spike" />
</bars>

<timeline title="Incident Log">
  <event time="14:10" title="Roof vent actuator stalled" sub="Temperature rose +4.5 °C over 20 minutes" tone="danger" />
  <event time="14:28" title="Opened shade cloth & backup fan" sub="Triggered by remote override" tone="active" />
  <event time="15:05" title="Back inside 21–25 °C band" sub="Auto schedule resumed normally" tone="success" />
</timeline>
</card>`,
  },
  {
    id: "form",
    label: "Form & Actions",
    reply: `Pick your preferred pottery session below, and feel free to tick items off the live prep checklist anytime.

<card title="Weekend Wheel-Throwing Workshop" subtitle="Small studio · max 8 seats" badge="Registration" tone="info">
<choice name="session" label="Session time" options="Sat 10:00|Sat 14:30|Sun 11:00" default="Sat 10:00" required />
<choice name="glaze" label="Glaze colors to try" options="Celadon|Matte White|Iron Speckle|Cobalt" default="Celadon|Iron Speckle" multiple />
<date name="pickup" label="Preferred firing pickup date" default="2026-12-26" required />
<toggle name="apron" label="Borrow a studio apron" checked />
<input name="note" label="Experience or notes" placeholder="e.g. first time on the wheel" />
<button primary submit action="book">Confirm seat</button>
<button action="waitlist">Join waitlist</button>
<button url="https://example.com/studio-guide">Studio FAQ</button>
</card>

Here is a live checklist card (no buttons — edits save silently via \`onValuesChange\` without freezing):

<card title="Before You Arrive">
<toggle name="nails" label="Trim fingernails short" />
<toggle name="clothes" label="Wear washable sleeves & closed shoes" checked />
<input name="idea" label="Piece you want to make" placeholder="e.g. tea mug or noodle bowl" />
</card>`,
  },
  {
    id: "malformed",
    label: "Malformed Card",
    reply: `Even when a model hallucinates unknown attributes, forgets a closing tag, or writes an invalid URL, the parser degrades gracefully and surfaces structured \`issues\`.

<card title="Broken Telemetry Draft" magic-glow="neon" badge="Partial" tone="warning">
<stat label="Throughput" value="840 req/s" sparkle="yes" />
<trend title="Too Few Points" labels="Mon|Tue" values="12|19" />
<callout tone="info" title="Graceful fallback">
Unknown attributes are ignored, invalid link protocols become non-clickable text, and an unclosed \`</card>\` auto-closes at the end of the reply.
</callout>
<button url="ftp://files.example.com/raw.csv">Download CSV</button>`,
  },
];
