# Mermaid Diagram Reference

Read this guide when drawing your first diagram, picking a diagram family, or checking syntax for a less common type.

## Rendering & Styling

- A fenced ```mermaid block in normal reply text renders automatically as a standalone card.
- Wrap ```mermaid inside `<card title="…">…</card>` when you want a title, subtitle, badge, summary metrics, callout, or action buttons alongside the diagram.
- Light/dark themes, fonts, and palette follow the card automatically, so plain Mermaid syntax blends in without theme configuration.
- Diagrams are read-only visuals—use plain text for labels, and place any interactive controls in the surrounding `<card>`.

## Choosing a Diagram Type

Native card components (`<share>`, `<trend>`, `<bars>`, `<timeline>`, `<progress>`, `<steps>`, tables, and forms) give crisper typography, exact value inspection, and interactivity for numbers, simple timelines, linear steps, and user input. Mermaid works well when the meaning lives in **branching flows, sequences, state transitions, hierarchy, multi-stage flows, parallel schedules, or 2D positioning**.

Supported families and exact opening keywords:

- **Flows & sequences**: `flowchart TD` (`graph LR`, `flowchart-elk TD`) for branching flows; `sequenceDiagram` for multi-actor exchanges; `stateDiagram-v2` (`stateDiagram`) for state transitions; `journey` for experience stages; `swimlane-beta` for cross-role lanes; `eventmodeling` for event-driven slices; `agentflow` for decision paths.
- **Structure & modeling**: `classDiagram` (`classDiagram-v2`) and `erDiagram` for object and entity relationships; `architecture-beta` and `C4Context` / `C4Container` / `C4Component` / `C4Dynamic` / `C4Deployment` for layered context; `block-beta` for zoned layouts; `requirementDiagram` for requirement traceability; `packet-beta` for fixed-width field layouts; `usecase-beta` for actors and use cases.
- **Schedules, flows & multi-axis views**: `gantt` for parallel timelines; `sankey-beta` for multi-stage flow breakdown; `radar-beta` for multi-axis comparison; `quadrantChart` for 2D priority mapping; `kanban` for column boards; `mindmap` and `treemap-beta` for hierarchy and area breakdown; `gitGraph`, `timeline`, `pie`, and `xychart-beta` are also available.
- **Analysis & grammar**: `venn-beta` for set overlap; `ishikawa-beta` for cause-and-effect trees; `treeView-beta` for directory outlines; `cynefin-beta` for problem-domain framing; `wardley-beta` for evolution maps; `railroad-beta` (`railroad`, `railroad-ebnf`, `railroad-abnf`, `railroad-peg`) for grammar diagrams.

Helpful syntax notes:

- `eventmodeling` omits an inner `title` line; place the title on an outer `<card title="…">`.
- `sankey-beta` expects a blank line after the header followed by 3-column CSV (`Source,Target,Value`), and supports non-ASCII labels directly.
- Keep each diagram focused (well within 32 KB, 600 lines, and 500 edges); splitting dense graphs into two smaller ones keeps them clear.

## Readability in Chat & Mobile

- Prefer vertical `TD` over wide `LR` for flowcharts and state machines so labels stay legible on narrow phone screens.
- Keep node labels short and concrete; put longer explanations in the surrounding chat bubble or card body.
- Two focused diagrams are easier to scan than one crowded graph.

## Templates for Less Common Types

### C4 (`C4Context` / `C4Container` / `C4Component` / `C4Dynamic` / `C4Deployment`)

```mermaid
C4Context
  title Campus Book Pickup
  Person(student, "Student", "Searches and reserves books")
  System(bookshop, "Library Portal", "Tracks catalog and holds")
  System_Ext(courier, "Campus Locker", "Handles cross-campus pickup")
  Rel(student, bookshop, "Reserves book", "Web")
  Rel(bookshop, courier, "Sends pickup slip", "Notice")
```

### Layered Structure (`architecture-beta`)

```mermaid
architecture-beta
  group hub(cloud)[Delivery Hub]
  service portal(internet)[Order Portal] in hub
  service dispatch(server)[Sorting Desk] in hub
  service ledger(database)[Parcel Ledger]
  portal:R --> L:dispatch
  dispatch:B --> T:ledger
```

### Radar (`radar-beta`)

```mermaid
radar-beta
  title Trail Comparison
  axis view["Scenery"], access["Access"], budget["Budget"], food["Stops"], pace["Ease"]
  curve a["Valley Loop"]{90, 72, 85, 70, 78}
  curve b["Coastal Path"]{82, 92, 74, 88, 90}
  max 100
  min 0
```

### Sankey (`sankey-beta`)

```mermaid
sankey-beta

Farm Harvest,Community Box,460
Farm Harvest,Market Stall,310
Farm Harvest,Bakery,180
Community Box,Fresh Delivery,320
Community Box,Jam Jars,140
```

### Kanban (`kanban`) & Quadrant (`quadrantChart`)

```mermaid
kanban
  todo[To Prep]
    t1[Marinate roast chicken]
  doing[In Kitchen]
    t2[Proof sourdough loaf]
  done[Ready]
    t3[Chill lemon soda]
```

```mermaid
quadrantChart
  title Home Refresh Priorities
  x-axis Low Effort --> High Effort
  y-axis Low Impact --> High Impact
  quadrant-1 Weekend Projects
  quadrant-2 Quick Wins
  quadrant-3 Later
  quadrant-4 Reconsider
  Desk Lamp Upgrade: [0.22, 0.84]
  Kitchen Cabinet Rebuild: [0.80, 0.88]
```

### Requirement (`requirementDiagram`) & Field Layout (`packet-beta`)

```mermaid
requirementDiagram
  requirement "Fresh Berry Cold Chain" {
    id: "REQ-01"
    text: "Keep berries between 2 and 6 C in transit"
    risk: high
    verifymethod: inspection
  }
  element "Insulated Crate" {
    type: "Packaging"
  }
  "Insulated Crate" - satisfies -> "Fresh Berry Cold Chain"
```

```mermaid
packet-beta
  0-7: "Zone"
  8-15: "Route"
  16-31: "Weight (g)"
  32-63: "Parcel Serial"
```

### Block (`block-beta`), Treemap (`treemap-beta`), and Tree View (`treeView-beta`)

```mermaid
block-beta
  columns 3
  mix["Mixing"] proof["Proofing"] oven["Oven"]
  rack["Cooling Rack"]:3
```

```mermaid
treemap-beta
"Produce": 620
  "Fruit": 360
  "Vegetables": 260
"Bakery": 280
  "Bread": 170
  "Pastry": 110
```

```mermaid
treeView-beta
  "Autumn Trip"
    "Packing List"
      "Clothes"
      "Tickets and ID"
    "Itinerary"
      "Day 1 Walk"
```

### Venn (`venn-beta`), Ishikawa (`ishikawa-beta`), Cynefin (`cynefin-beta`), and Wardley (`wardley-beta`)

```mermaid
venn-beta
  title School Club Overlap
  set A["Choir"]: 12
  set B["Drama"]: 10
  union A,B["Musical"]: 4
```

```mermaid
ishikawa-beta
  Dense Sourdough Loaf
    Fermentation
      Under-proofed dough
      Cold mixing water
    Baking
      Oven too cool
      Missing steam
```

```mermaid
cynefin-beta
  title Cafe Rush Handling
  clear
    "Restock napkins"
  complicated
    "Stagger oven batches"
  complex
    "Holiday crowd wave"
  chaotic
    "Sudden patio storm"
```

```mermaid
wardley-beta
  title Coffee Shop Operations
  evolution Novel -> Custom -> Product -> Commodity
  anchor GuestCup [0.95, 0.55]
  component SeasonalRoast [0.72, 0.42] label [-25, -10] (build)
  component FilteredWater [0.22, 0.86] label [-30, -10] (market)
  GuestCup -> SeasonalRoast
  SeasonalRoast -> FilteredWater
```

### Event Modeling (`eventmodeling`), Swimlane (`swimlane`), Use Case (`usecase`), and Flow (`agentflow`)

```mermaid
eventmodeling
  entity Guest
  entity FrontDesk
  tf 01 ui Guest.BookRoom "Book Room"
  tf 02 cmd FrontDesk.ConfirmStay ->> 01 "Confirm Stay"
  tf 03 evt FrontDesk.RoomReserved ->> 02 "Room Reserved"
  tf 04 rmo FrontDesk.ArrivalBoard ->> 03 "Arrival Board"
```

```mermaid
swimlane-beta LR
  subgraph Buyer[Customer]
    a[Pack Return] --> d[Receive Refund]
  end
  subgraph Depot[Warehouse]
    a --> b[Inspect Parcel]
    b --> d
  end
```

```mermaid
usecase-beta
  direction LR
  actor Student(Student)
  systemBoundary Library(Campus Library)
    UC1(Search Catalog)
    UC2(Borrow Book)
  end
  Student --> UC1
  Student --> UC2
```

```mermaid
agentflow
  a[Pick Dinner Recipe] --> b[Check Pantry]
  b --> c{Have Everything?}
  c -->|Yes| d[Start Cooking]
  c -->|No| e[Build Shopping List]
```

### Railroad Grammar (`railroad` / `railroad-ebnf` / `railroad-abnf` / `railroad-peg`)

```mermaid
railroad-beta
  title Ingredient Entry
  Item = sequence(nonterminal("Amount"), choice(terminal("g"), terminal("ml")), nonterminal("Ingredient"));
```
