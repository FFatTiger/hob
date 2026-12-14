/**
 * 卡片速查（中文原稿）：放进系统提示词，够模型一轮直接写出常见卡片。
 */
export const CARD_CHEATSHEET_ZH = [
  "回复正文里直接写 `<card title=\"…\" subtitle=\"…\" badge=\"…\" tone=\"…\">…</card>` 出卡片，和前后的文字按写的顺序一起显示。卡片里照常写 Markdown（段落、列表、表格、`---`、图片），再加上这些组件：",
  "- 关键数字：`<stat label=\"名\" value=\"数\" note=\"说明\" tone=\"good|bad\" trend=\"…\" />`（要一眼看到的几个数，连写横排；有近几期的数，写进 trend 画成小走势线）",
  "- 徽标：`<badge tone=\"success|info|warning|danger|neutral\">词</badge>`（短状态词，可放在标题、条目、表格单元格里）",
  "- 条目：`<item icon=\"图标\" title=\"题\" sub=\"小字\" badge=\"状态\" tone=\"…\" />`（一组同类的东西，连写自动加细线）；右侧三选一：`badge`、`value=\"值\"`、或一个子 `<button>`，只写一样。常用图标：check、alert、clock、user、doc、file、star、info",
  "- 进度：`<progress steps=\"步1|步2|步3\" current=\"2\" />`（走到第几步）或 `<progress value=\"8\" total=\"12\" />`（几个里的几个）；没有依据的百分比不画",
  "- 占比：`<share unit=\"单位\" style=\"ring|bar\"><part label=\"名\" value=\"数\" sub=\"小字\" /></share>`（几样东西加起来是一个整体，要看各占多少；数值照原样写，百分比由卡片算；没有依据的比例不画）",
  "- 趋势：`<trend labels=\"1月|2月|3月\" values=\"12|15|11\" unit=\"单位\" style=\"line|bar\" />`（一个数随时间怎么变；数值照原样写，刻度由卡片算）",
  "- 条形：`<bars unit=\"单位\" sort=\"desc\"><part label=\"名\" value=\"数\" sub=\"小字\" /></bars>`（几样各自独立的数放在一起比大小，它们不组成一个整体；数值照原样写）",
  "- 时间线：`<timeline><event time=\"时间\" title=\"发生了什么\" sub=\"一两句说明\" tone=\"success|warning|danger\" /></timeline>`（几件事按时间先后发生，每件一两句；固定的几步走到第几步，用进度）",
  "- 提示框：`<callout tone=\"info|warning|danger\" title=\"题\">内容</callout>`（要特别留意的提醒或风险）",
  "- 分栏、折叠：`<columns><col>…</col></columns>`（并排对比少量内容）；`<details><summary>题</summary>…</details>`（默认收起的次要细节）",
  "- 交互：`<input name=\"…\" label=\"…\" />`、`<choice name=\"…\" label=\"…\" options=\"A|B|C\" required />`（加 `multiple` 多选、`allow-custom` 允许自己写）、`<date name=\"…\" label=\"…\" />`、`<time name=\"…\" label=\"…\" />`、`<toggle name=\"…\" label=\"…\" />`，每个字段有不重复的 `name`；`<button primary submit>动作</button>` 是用户回话的地方",
  "- 用户在卡片里改字段，值会保存下来，你下次开口时会看到改了什么，但不会因此被叫醒；用户按下按钮才算回话：整张卡的值作为一条消息回到对话，卡片随之定格。要用户答一个问题、拿一个主意，就放按钮；给用户一份他自己随时改着用的东西，可以不放按钮。只有一道单选、没有别的字段、也没有按钮时，选项就是按钮，用户点一个就是回答。",
  "完整属性、全部图标名和表单细节在技能「写卡片」（hob-cards）里。",
].join("\n");

/**
 * Inline card cheatsheet (English): concise system-prompt reference covering the
 * core card syntax and components so models can author cards in a single turn.
 */
export const CARD_CHEATSHEET_EN = [
  "Write `<card title=\"…\" subtitle=\"…\" badge=\"…\" tone=\"…\">…</card>` directly inside your reply to render an inline card; surrounding text appears as normal chat bubbles in the exact order written. Inside a card you can write standard Markdown (paragraphs, lists, GFM tables, `---`, images) plus these components:",
  "- Key metrics: `<stat label=\"Name\" value=\"Value\" note=\"Note\" tone=\"good|bad\" trend=\"…\" />` (2–4 numbers to scan at a glance, auto-arranged horizontally; pass comma-separated recent numbers in `trend` for a sparkline)",
  "- Badge: `<badge tone=\"success|info|warning|danger|neutral\">Label</badge>` (short status word for card headers, items, lists, or table cells)",
  "- Item row: `<item icon=\"icon\" title=\"Title\" sub=\"Subtitle\" badge=\"Status\" tone=\"…\" />` (consecutive items group into a divided list); pick at most one right-side slot: `badge`, `value=\"…\"`, or a child `<button>`. Common icons: check, alert, clock, user, doc, file, star, info",
  "- Progress: `<progress steps=\"Step 1|Step 2|Step 3\" current=\"2\" />` (step progress) or `<progress value=\"8\" total=\"12\" />` (count progress); do not invent percentages without data",
  "- Share: `<share unit=\"unit\" style=\"ring|bar\"><part label=\"Name\" value=\"Num\" sub=\"Note\" /></share>` (parts of a whole; write raw numbers and let the card compute percentages; do not draw unsupported ratios)",
  "- Trend: `<trend labels=\"Jan|Feb|Mar\" values=\"12|15|11\" unit=\"unit\" style=\"line|bar\" />` (one metric changing over time; write raw values and let the card compute scales)",
  "- Bars: `<bars unit=\"unit\" sort=\"desc\"><part label=\"Name\" value=\"Num\" sub=\"Note\" /></bars>` (compare independent numbers side by side without implying a whole; write raw values)",
  "- Timeline: `<timeline><event time=\"Time\" title=\"What happened\" sub=\"Brief detail\" tone=\"success|warning|danger\" /></timeline>` (chronological sequence of events; use `<progress>` for fixed steps)",
  "- Callout: `<callout tone=\"info|warning|danger\" title=\"Title\">Content</callout>` (important notice or risk)",
  "- Columns & disclosure: `<columns><col>…</col></columns>` (compact side-by-side comparison); `<details><summary>Title</summary>…</details>` (collapsed secondary details)",
  "- Interactive controls: `<input name=\"…\" label=\"…\" />`, `<choice name=\"…\" label=\"…\" options=\"A|B|C\" required />` (add `multiple` for multi-select, `allow-custom` for custom text), `<date name=\"…\" label=\"…\" />`, `<time name=\"…\" label=\"…\" />`, `<toggle name=\"…\" label=\"…\" />` — each field needs a unique `name`; `<button primary submit>Action</button>` is how the user replies",
  "- Editing fields saves values silently without waking you up; pressing a button sends all current field values back as a reply and freezes the card. Include buttons when asking a question or decision; omit buttons for a live card the user can update anytime. A card with a single `<choice>` and no other fields or buttons renders its options directly as quick-reply buttons.",
].join("\n");
