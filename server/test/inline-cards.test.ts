import { describe, expect, it } from "vitest";
import { validateCard } from "../../packages/simple-intelligent-ui/src/index.ts";
import {
  cardIsInteractive,
  cardIsLive,
  cardIsQuickChoice,
  cardNeedsRecord,
  cardHistorySummary,
  cardPlainText,
  cardRecordPlainText,
  computeSharePercentages,
  formatCardIssues,
  parseReply,
  prepareShareItems,
  prepareBarItems,
  prepareTrendSeries,
  trendDomain,
  trendLabelIndices,
  trendXPositions,
  tidyTrendDomain,
  replyCards,
  replyPlainText,
  type ReplySegment,
} from "../../packages/simple-intelligent-ui/src/index.ts";

function cards(segments: ReplySegment[]) {
  return segments.filter((s): s is Extract<ReplySegment, { type: "card" }> => s.type === "card");
}

describe("正文里的卡片：切分和标题", () => {
  it("文字 → 卡片 → 文字按顺序切开，卡片直接是卡片 JSON", () => {
    const reply = [
      "本月核对已经完成，核心数字如下：",
      "",
      '<card title="11 月账单" subtitle="共 28 笔" badge="3 笔异常" tone="warning">',
      '<stat label="总金额" value="186,420 元" note="28 笔" />',
      '<stat label="异常差额" value="2,250 元" note="3 笔多计" tone="bad" />',
      "</card>",
      "",
      "建议先暂停这 3 笔付款。",
    ].join("\n");
    const res = parseReply(reply);
    expect(res.issues).toEqual([]);
    expect(res.pending).toBe(false);
    expect(res.segments).toHaveLength(3);
    expect(res.segments[0]).toEqual({ type: "text", text: "本月核对已经完成，核心数字如下：" });
    expect(res.segments[2]).toEqual({ type: "text", text: "建议先暂停这 3 笔付款。" });
    const seg = cards(res.segments)[0]!;
    expect(seg.streaming).toBe(false);
    expect(seg.card).toEqual({
      schema: "2.0",
      header: { title: "11 月账单", subtitle: "共 28 笔", badge: { text: "3 笔异常", tone: "warning" } },
      body: { elements: [
        { tag: "stat", label: "总金额", value: "186,420 元", note: "28 笔", tone: "neutral" },
        { tag: "stat", label: "异常差额", value: "2,250 元", note: "3 笔多计", tone: "bad" },
      ] },
    });
    expect(validateCard(seg.card).ok).toBe(true);
    expect(cardIsInteractive(seg.card)).toBe(false);
  });

  it("没写 title 时第一行 `# 标题`（可带一行副标题）当标题", () => {
    const res = parseReply('<card>\n# 备选方案\n按月成本测算\n\n| 方案 | 月费 | 状态 |\n|---|---:|---|\n| 甲 | 1,200 | <badge tone="success">推荐</badge> |\n</card>');
    expect(res.issues).toEqual([]);
    const seg = cards(res.segments)[0]!;
    expect(seg.card.header).toEqual({ title: "备选方案", subtitle: "按月成本测算" });
    expect(seg.card.body.elements).toEqual([
      { tag: "table", columns: [{ name: "c0", display_name: "方案" }, { name: "c1", display_name: "月费", align: "right" }, { name: "c2", display_name: "状态" }], rows: [{ c0: "甲", c1: "1,200", c2: { tag: "badge", text: "推荐", tone: "success" } }] },
    ]);
    expect(validateCard(seg.card).ok).toBe(true);
  });

  it("代码块和行内反引号里的 <card> 不算卡片", () => {
    const reply = ["你可以写 `<card title=\"示例\">` 来测试，比如下面代码：", "", "```xml", '<card title="不是真的卡片">', '<stat label="A" value="1" />', "</card>", "", "别的代码", "```"].join("\n");
    const res = parseReply(reply);
    expect(res.segments).toHaveLength(1);
    expect(res.segments[0]?.type).toBe("text");
  });

  it("代码块里只有一张卡片（```xml / ```html / 无语言）时当卡片；夹着别的代码照旧是代码", () => {
    const wrapped = ['```xml', '<card title="温室汇总">', '<stat label="平均棚温" value="24.6°C" />', "</card>", "```"].join("\n");
    const res = parseReply(`汇总出来了。\n\n${wrapped}\n\n建议先放风降湿。`);
    expect(res.issues).toEqual([]);
    expect(res.segments.map((s) => s.type)).toEqual(["text", "card", "text"]);
    expect(cards(res.segments)[0]!.card.header?.title).toBe("温室汇总");
    for (const lang of ["html", "", "XML"]) {
      const res2 = parseReply(["```" + lang, "<card>", "<badge tone=\"info\">进行中</badge>", "</card>", "```"].join("\n"));
      expect(cards(res2.segments), lang).toHaveLength(1);
    }
    const mixed = parseReply(["```xml", '<card title="x"><stat label="a" value="1" /></card>', '<stat label="b" value="2" />', "```"].join("\n"));
    expect(mixed.segments).toHaveLength(1);
    expect(mixed.segments[0]).toMatchObject({ type: "text" });
    // 卡片里的普通代码块照旧留在卡片里
    const inner = parseReply('<card title="版本说明">\n```html\n<stat label="不应该被解析" value="0" />\n```\n<button url="https://example.com/release">查看公告</button>\n</card>');
    expect(inner.issues).toEqual([]);
    expect(cards(inner.segments)[0]!.card.body.elements[0]).toEqual({ tag: "markdown", content: '```html\n<stat label="不应该被解析" value="0" />\n```' });
  });

  it("自闭合的空卡片和同一行里的卡片都能切出来", () => {
    const res = parseReply('前文 <card title="空" /> 后文');
    expect(res.segments.map((s) => s.type)).toEqual(["text", "card", "text"]);
    expect(cards(res.segments)[0]!.card.header?.title).toBe("空");
  });
});

describe("正文里的卡片：组件", () => {
  it("progress（步骤 / 计数）、callout、columns、details、hr、图片、带按钮的 item", () => {
    const reply = `
<card title="发版进度">
<progress label="上线阶段" steps="构建|冒烟测试|灰度|全量" current="冒烟测试" />
<progress label="用例通过" value="42" total="50" />
<callout tone="warning" title="灰度提示">
流量切到 10% 后观察 15 分钟。
</callout>
<item icon="alert" title="订单回调校验" sub="2 条超时重试">
  <button action="retry_cb">重试</button>
</item>
---
<columns weights="2 1">
<col>
左侧说明
</col>
<col>
右侧备注
</col>
</columns>
<details open>
<summary>查看产物</summary>
![架构图](https://example.com/arch.png)
</details>
</card>
`;
    const res = parseReply(reply);
    expect(res.issues).toEqual([]);
    const card = cards(res.segments)[0]!.card;
    expect(validateCard(card).ok).toBe(true);
    expect(cardIsInteractive(card)).toBe(true);
    const byTag = (tag: string) => card.body.elements.filter((e) => e.tag === tag);
    expect(byTag("progress")).toEqual([
      { tag: "progress", label: "上线阶段", steps: [{ label: "构建", status: "done" }, { label: "冒烟测试", status: "current" }, { label: "灰度", status: "todo" }, { label: "全量", status: "todo" }] },
      { tag: "progress", label: "用例通过", current: 42, total: 50 },
    ]);
    expect(byTag("callout")).toEqual([{ tag: "callout", tone: "warning", title: "灰度提示", content: "流量切到 10% 后观察 15 分钟。" }]);
    expect(byTag("item")).toEqual([{ tag: "item", icon: "alert", title: "订单回调校验", description: "2 条超时重试", button: { tag: "button", text: "重试", behaviors: [{ type: "callback", value: { action: "retry_cb" } }] } }]);
    expect(byTag("hr")).toEqual([{ tag: "hr" }]);
    expect(byTag("column_set")).toEqual([{ tag: "column_set", columns: [{ weight: 2, elements: [{ tag: "markdown", content: "左侧说明" }] }, { weight: 1, elements: [{ tag: "markdown", content: "右侧备注" }] }] }]);
    expect(byTag("collapsible_panel")).toEqual([{ tag: "collapsible_panel", header: { title: "查看产物" }, expanded: true, elements: [{ tag: "img", src: "https://example.com/arch.png", alt: "架构图" }] }]);
  });

  it("表单控件直接写在卡片里，不用包 <form>", () => {
    const reply = `
<card title="出差登记">
<input name="city" label="目的地" placeholder="如：成都" required />
<input name="days" label="天数" type="number" default="3" min="1" max="30" />
<input name="note" label="备注" type="multiline" placeholder="可选" />
<choice name="hotel" label="住宿标准" options="经济型|舒适型|高档" default="舒适型" display="chips" />
<choice name="needs" label="附加需求" options="接机|发票|早班机" default="发票|早班机" multiple />
<choice name="other" label="其他" options="无|有" allow-custom placeholder="写一句" />
<date name="depart" label="出发日期" default="2026-12-22" required />
<time name="arrive" label="预计到达" default="15:00" />
<datetime name="deadline" label="截止" />
<toggle name="notify" label="出票后发提醒" checked />
<button primary submit>提交登记</button>
<button ghost>暂不安排</button>
<button danger>取消</button>
<button url="https://example.com/order">查看详情</button>
</card>
`;
    const res = parseReply(reply);
    expect(res.issues).toEqual([]);
    const card = cards(res.segments)[0]!.card;
    expect(validateCard(card).ok).toBe(true);
    expect(cardIsInteractive(card)).toBe(true);
    expect(card.body.elements).toEqual([
      { tag: "input", name: "city", label: "目的地", placeholder: "如：成都", required: true },
      { tag: "input", name: "days", label: "天数", default_value: 3, min: 1, max: 30, input_type: "number" },
      { tag: "input", name: "note", label: "备注", placeholder: "可选", input_type: "multiline_text" },
      { tag: "select_static", name: "hotel", label: "住宿标准", options: [{ text: "经济型", value: "经济型" }, { text: "舒适型", value: "舒适型" }, { text: "高档", value: "高档" }], initial_option: "舒适型", display: "chips" },
      { tag: "multi_select_static", name: "needs", label: "附加需求", options: [{ text: "接机", value: "接机" }, { text: "发票", value: "发票" }, { text: "早班机", value: "早班机" }], initial_options: ["发票", "早班机"] },
      { tag: "select_static", name: "other", label: "其他", options: [{ text: "无", value: "无" }, { text: "有", value: "有" }], placeholder: "写一句", allow_custom: true, custom_placeholder: "写一句" },
      { tag: "date_picker", name: "depart", label: "出发日期", initial_date: "2026-12-22", required: true },
      { tag: "picker_time", name: "arrive", label: "预计到达", initial_time: "15:00" },
      { tag: "picker_datetime", name: "deadline", label: "截止" },
      { tag: "checker", name: "notify", text: "出票后发提醒", checked: true },
      { tag: "button", text: "提交登记", type: "primary_filled", form_action_type: "submit" },
      { tag: "button", text: "暂不安排", type: "text" },
      { tag: "button", text: "取消", type: "danger" },
      { tag: "button", text: "查看详情", behaviors: [{ type: "open_url", default_url: "https://example.com/order" }] },
    ]);
  });

  it("<form> 包着的写法、<option> 子标签、<select>/<multiselect>/<checkbox> 别名都兼容", () => {
    const reply = `
<card title="账号配置">
<form name="account">
<select label="地区"><option value="cn">中国</option><option value="jp">日本</option></select>
<checkbox label="自动续期" checked />
<multiselect name="tags" label="标签" options="a|b|c" />
</form>
</card>
`;
    const res = parseReply(reply);
    const card = cards(res.segments)[0]!.card;
    expect(validateCard(card).ok).toBe(true);
    expect(card.body.elements[0]).toMatchObject({ tag: "form", name: "account" });
    const form = card.body.elements[0] as { elements: unknown[] };
    expect(form.elements[0]).toMatchObject({ tag: "select_static", name: "f1", options: [{ text: "中国", value: "cn" }, { text: "日本", value: "jp" }] });
    expect(form.elements[1]).toMatchObject({ tag: "checker", name: "f2", text: "自动续期", checked: true });
    expect(form.elements[2]).toMatchObject({ tag: "multi_select_static", name: "tags" });
    expect(res.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["tag_alias", "missing_field_name"]));
  });

  it("stat 也能把 note 写在标签正文里；badge 自闭合写 text；item 的 title 写在正文里", () => {
    const res = parseReply('<card title="t"><stat label="在线率" value="99.8%">较上周 +0.3%</stat><badge text="已完成" tone="success" /><item icon="doc">构建日志</item></card>');
    expect(res.issues).toEqual([]);
    expect(cards(res.segments)[0]!.card.body.elements).toEqual([
      { tag: "stat", label: "在线率", value: "99.8%", note: "较上周 +0.3%", tone: "neutral" },
      { tag: "badge", text: "已完成", tone: "success" },
      { tag: "item", icon: "doc", title: "构建日志" },
    ]);
  });
});

describe("正文里的卡片：表格和行内徽标", () => {
  const tableReply = [
    '<card title="年度体检档案">',
    "| 检查项 | 橘座 | 煤球 |",
    "| --- | --- | --- |",
    "| 体重 | 5.6 kg <badge tone=\"warning\">建议控食</badge> | <badge tone=\"success\">标准</badge> |",
    "| 常规指标 | 血常规 <badge tone=\"success\">正常</badge> 其余待查 | 各项全绿 |",
    "| 狂犬疫苗 | 下月到期 | <badge>已续</badge> |",
    "</card>",
  ].join("\n");

  it("单元格里文字和徽标混写的，照样画成徽标；整格只有一颗徽标的还是徽标", () => {
    const res = parseReply(tableReply);
    expect(res.issues).toEqual([]);
    const card = cards(res.segments)[0]!.card;
    expect(validateCard(card).ok).toBe(true);
    const table = card.body.elements[0] as { tag: string; rows: Record<string, unknown>[] };
    expect(table.tag).toBe("table");
    expect(table.rows[0]).toEqual({
      c0: "体重",
      c1: { tag: "text_with_badges", parts: ["5.6 kg", { tag: "badge", text: "建议控食", tone: "warning" }] },
      c2: { tag: "badge", text: "标准", tone: "success" },
    });
    expect(table.rows[1]!.c1).toEqual({
      tag: "text_with_badges",
      parts: ["血常规", { tag: "badge", text: "正常", tone: "success" }, "其余待查"],
    });
    expect(table.rows[1]!.c2).toBe("各项全绿");
    expect(table.rows[2]!.c2).toEqual({ tag: "badge", text: "已续", tone: "neutral" });
    // 文字版：徽标写成 [词]
    expect(cardPlainText(card)).toContain("体重 | 5.6 kg [建议控食] | [标准]");
  });

  it("单元格里的徽标写坏了当文字显示，不吃亏", () => {
    const res = parseReply('<card title="t">\n| a | b |\n| --- | --- |\n| 1 | <badge tone="neon">待定</badge> |\n| 2 | 5.6 kg <badge tone="warning" |\n</card>');
    const table = cards(res.segments)[0]!.card.body.elements[0] as { rows: Record<string, unknown>[] };
    expect(table.rows[0]!.c1).toEqual({ tag: "badge", text: "待定", tone: "neutral" });
    expect(table.rows[1]!.c1).toBe('5.6 kg <badge tone="warning"');
    expect(res.issues.some((i) => i.code === "invalid_tone")).toBe(true);
  });

  it("写在列表、段落里的行内徽标留在那一行里，不单独占一块", () => {
    const reply = [
      '<card title="两只猫体检">',
      "- 血常规：<badge tone=\"success\">正常</badge>",
      "- 狂犬疫苗：<badge tone=\"warning\">下月到期</badge>",
      "",
      "整体状态 <badge>良好</badge>，下月复诊。",
      "",
      "<badge>单独一行</badge>",
      "</card>",
    ].join("\n");
    const res = parseReply(reply);
    const elements = cards(res.segments)[0]!.card.body.elements;
    // 前两行列表和下面那句都留在同一个 markdown 段里，徽标不拆出来
    expect(elements[0]).toEqual({ tag: "markdown", content: "- 血常规：<badge tone=\"success\">正常</badge>\n- 狂犬疫苗：<badge tone=\"warning\">下月到期</badge>\n\n整体状态 <badge>良好</badge>，下月复诊。" });
    // 单独占一行的还是块级徽标
    expect(elements[1]).toEqual({ tag: "badge", text: "单独一行", tone: "neutral" });
  });
});

describe("正文里的卡片：宽松规则", () => {
  it("不认识的属性忽略、语气按同义词归一、不认识的标签当文字、漏了结束标签补上", () => {
    const reply = [
      '<card title="巡检摘要" theme="dark" padding="16">',
      '<stat label="在线率" value="99.8%" color="green" tone="ok" />',
      '<metric label="延迟" value="32ms" />',
      '<chart>月度折线图说明</chart>',
      '<callout tone="warn">请注意磁盘水位',
    ].join("\n");
    const res = parseReply(reply);
    const seg = cards(res.segments)[0]!;
    expect(seg.streaming).toBe(false);
    expect(seg.card.body.elements).toEqual([
      { tag: "stat", label: "在线率", value: "99.8%", tone: "good" },
      { tag: "markdown", content: "延迟：32ms\n月度折线图说明" },
      { tag: "callout", tone: "warning", content: "请注意磁盘水位" },
    ]);
    const codes = res.issues.map((x) => x.code);
    for (const code of ["unclosed_card", "unknown_attr", "unknown_tag", "missing_close_tag"]) expect(codes).toContain(code);
    const feedback = formatCardIssues(res.issues);
    expect(feedback).toContain("缺少结束标签 </card>");
    expect(feedback).toContain("<metric>");
    expect(feedback.split("\n")[0]).toContain("已经尽量显示给用户");
  });

  it("生造的图标名忽略并告诉模型常用的有哪些；item 右侧写了两样只显示第一样", () => {
    const res = parseReply('<card title="t"><item icon="siren" title="A" badge="延期" value="3 天" /><item icon="check" title="B" value="ok" /></card>');
    const seg = cards(res.segments)[0]!;
    expect(seg.card.body.elements).toEqual([
      { tag: "item", title: "A", badge: { text: "延期", tone: "neutral" } },
      { tag: "item", icon: "check", title: "B", value: "ok" },
    ]);
    const icon = res.issues.find((i) => i.code === "unknown_icon")!;
    expect(icon.message).toContain("siren");
    expect(icon.message).toContain("check");
    const aside = res.issues.find((i) => i.code === "item_aside_conflict")!;
    expect(aside.message).toContain("三选一");
    expect(validateCard(seg.card).ok).toBe(true);
  });

  it("密码框去掉并记 error；name 重复改名；缺提交按钮补一个；多个主按钮留第一个", () => {
    const reply = `
<card title="账号配置">
<input name="user" label="用户名" />
<input name="user" label="备用用户名" />
<input name="pwd" label="密码" type="password" />
<button primary>第一步</button>
<button primary>第二步</button>
</card>
`;
    const res = parseReply(reply);
    const card = cards(res.segments)[0]!.card;
    const inputs = card.body.elements.filter((e) => e.tag === "input");
    expect(inputs.map((x) => (x as { name: string }).name)).toEqual(["user", "user_2"]);
    expect(res.issues.some((i) => i.code === "assistant_password_forbidden" && i.severity === "error")).toBe(true);
    expect(card.body.elements.filter((e) => e.tag === "button")).toEqual([
      { tag: "button", text: "第一步", type: "primary_filled", form_action_type: "submit" },
      { tag: "button", text: "第二步", type: "default" },
    ]);
    expect(res.issues.some((i) => i.code === "multiple_primary_buttons")).toBe(true);
    expect(validateCard(card).ok).toBe(true);
  });

  it("有字段没写按钮是活卡片，不补提交按钮、不报 missing_submit_button；一道单选没按钮是快捷提问", () => {
    const res = parseReply(`
<card title="信息补充">
<progress label="完成度" percent="60" />
<choice name="empty" label="空选项" />
<input name="a" label="字段A" />
<input name="b" label="字段B" />
</card>
`);
    const card = cards(res.segments)[0]!.card;
    expect(res.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["unknown_attr", "progress_invalid", "choice_missing_options"]));
    expect(res.issues.map((i) => i.code)).not.toContain("missing_submit_button");
    expect(card.body.elements.some((el) => el.tag === "button")).toBe(false);
    expect(cardIsLive(card)).toBe(true);
    expect(cardIsQuickChoice(card)).toBe(false);
    expect(cardIsInteractive(card)).toBe(false);
    expect(cardNeedsRecord(card)).toBe(true);
    expect(card.body.elements.slice(0, 2)).toEqual([{ tag: "markdown", content: "完成度" }, { tag: "markdown", content: "空选项" }]);

    // 一份纯开关清单也是活卡片
    const checklist = parseReply('<card title="出发清单"><toggle name="passport" label="护照" /><toggle name="charger" label="充电器" /></card>');
    const checklistCard = cards(checklist.segments)[0]!.card;
    expect(checklist.issues).toEqual([]);
    expect(cardIsLive(checklistCard)).toBe(true);
    expect(cardIsInteractive(checklistCard)).toBe(false);
    expect(cardNeedsRecord(checklistCard)).toBe(true);

    // 一道单选、没别的字段、没按钮 = 快捷提问
    const lone = parseReply('<card title="选一个"><choice name="plan" label="方案" options="甲|乙" /></card>');
    const loneCard = cards(lone.segments)[0]!.card;
    expect(loneCard.body.elements).toEqual([{ tag: "select_static", name: "plan", label: "方案", options: [{ text: "甲", value: "甲" }, { text: "乙", value: "乙" }] }]);
    expect(lone.issues).toEqual([]);
    expect(cardIsQuickChoice(loneCard)).toBe(true);
    expect(cardIsLive(loneCard)).toBe(false);
    expect(cardIsInteractive(loneCard)).toBe(true);
    expect(cardNeedsRecord(loneCard)).toBe(true);

    // 一道单选但带了按钮 = 问题卡，不是快捷提问
    const choiceWithBtn = parseReply('<card title="选一个"><choice name="plan" label="方案" options="甲|乙" /><button primary submit>确认</button></card>');
    const choiceWithBtnCard = cards(choiceWithBtn.segments)[0]!.card;
    expect(cardIsQuickChoice(choiceWithBtnCard)).toBe(false);
    expect(cardIsLive(choiceWithBtnCard)).toBe(false);
    expect(cardIsInteractive(choiceWithBtnCard)).toBe(true);
    expect(cardNeedsRecord(choiceWithBtnCard)).toBe(true);
  });

  it("第一张卡片没闭合时在下一张卡片前补上", () => {
    const res = parseReply('<card title="卡一">\n<stat label="A" value="1" />\n<card title="卡二">\n<stat label="B" value="2" />\n</card>');
    expect(res.segments).toHaveLength(2);
    expect(res.segments[0]).toMatchObject({ type: "card", card: { header: { title: "卡一" } } });
    expect(res.segments[1]).toMatchObject({ type: "card", card: { header: { title: "卡二" } } });
    expect(res.issues.some((i) => i.code === "unclosed_card")).toBe(true);
  });

  it("属性值支持单引号、中文引号、裸值；坏链接保留链接意图不当动作按钮；只有网址按钮的卡片不算交互", () => {
    const res = parseReply('<card title=“版本说明” badge=已发布 tone=success><button url="https://example.com/a">查看公告</button><button url=\'javascript:alert(1)\'>坏链接</button></card>');
    const card = cards(res.segments)[0]!.card;
    expect(card.header).toEqual({ title: "版本说明", badge: { text: "已发布", tone: "success" } });
    expect(card.body.elements[0]).toEqual({ tag: "button", text: "查看公告", behaviors: [{ type: "open_url", default_url: "https://example.com/a" }] });
    expect(card.body.elements[1]).toEqual({ tag: "button", text: "坏链接", invalid_url: "javascript:alert(1)" });
    expect(cardIsInteractive(card)).toBe(false);
    expect(cardNeedsRecord(card)).toBe(false);
    expect(res.issues.some((i) => i.code === "invalid_url")).toBe(true);
    const urlOnly = parseReply('<card title="文档"><button url="https://example.com">打开</button></card>');
    expect(urlOnly.issues).toEqual([]);
    expect(cardIsInteractive(cards(urlOnly.segments)[0]!.card)).toBe(false);
  });
});

describe("正文里的卡片：只写了一半的回复", () => {
  it("写完的卡片照常出，正在写的那张先出写完的部分，末尾半截标签不显示也不报错", () => {
    const partial = [
      "先看第一部分：",
      '<card title="已完成卡">',
      '<stat label="通过" value="12" tone="good" />',
      "</card>",
      "接着看第二部分：",
      '<card title="生成中卡">',
      '<stat label="已完成" value="8" />',
      '<stat label="进行中" val',
    ].join("\n");
    const res = parseReply(partial, { streaming: true });
    expect(res.issues).toEqual([]);
    expect(res.pending).toBe(false);
    expect(res.segments).toHaveLength(4);
    const [c1, c2] = cards(res.segments) as [Extract<ReplySegment, { type: "card" }>, Extract<ReplySegment, { type: "card" }>];
    expect(c1.streaming).toBe(false);
    expect(c2.streaming).toBe(true);
    expect(c2.card.header?.title).toBe("生成中卡");
    expect(c2.card.body.elements).toEqual([{ tag: "stat", label: "已完成", value: "8", tone: "neutral" }]);
    // 写完以后同样内容不再当流式
    const done = parseReply(`${partial}ue="3" />\n</card>`);
    expect(cards(done.segments)[1]!.card.body.elements).toHaveLength(2);
  });

  it("正文末尾是半截卡片开头（<ca、<card title=\"月度、```xm）时先不进气泡", () => {
    for (const tail of ['<card title="月度', "<ca", "<", "```xm", "```"]) {
      const res = parseReply(`先给结论。\n\n${tail}`, { streaming: true });
      expect(res.pending, tail).toBe(true);
      expect(res.segments, tail).toEqual([{ type: "text", text: "先给结论。" }]);
    }
    // 不是卡片开头的 `<` 照常进气泡；行内代码里的也不扣
    expect(parseReply("如果 a < b 请", { streaming: true })).toMatchObject({ pending: false, segments: [{ type: "text", text: "如果 a < b 请" }] });
    expect(parseReply("变量 `<card` 的意思", { streaming: true })).toMatchObject({ pending: false, segments: [{ type: "text", text: "变量 `<card` 的意思" }] });
    // 流式结束：半截开头按普通文字显示
    expect(parseReply("先给结论。\n\n<card title=\"月度", {})).toMatchObject({ pending: false, segments: [{ type: "text", text: '先给结论。\n\n<card title="月度' }] });
  });

  it("流式里没闭合的容器不报缺结束标签，里面的内容照常解析；代码块包着的卡片等闭合再出", () => {
    const res = parseReply('摘要如下：\n<card title="任务清单">\n<callout tone="warning">注意\n<item icon="check" title="步骤一" badge="完成" tone="success" />\n', { streaming: true });
    expect(res.issues).toEqual([]);
    const seg = cards(res.segments)[0]!;
    expect(seg.streaming).toBe(true);
    expect(seg.card.body.elements).toEqual([
      { tag: "callout", tone: "warning", content: "注意" },
      { tag: "item", icon: "check", title: "步骤一", badge: { text: "完成", tone: "success" } },
    ]);
    const fenced = parseReply('摘要如下：\n```xml\n<card title="任务清单">\n<item icon="check" title="步骤一" />\n``', { streaming: true });
    expect(cards(fenced.segments)).toHaveLength(0);
    expect(fenced.segments[0]).toEqual({ type: "text", text: "摘要如下：" });
    const fencedDone = parseReply('摘要如下：\n```xml\n<card title="任务清单">\n<item icon="check" title="步骤一" />\n</card>\n```', { streaming: true });
    expect(cards(fencedDone.segments)).toHaveLength(1);
  });
});

describe("正文里的卡片：文字版和给模型的摘要", () => {
  const reply = [
    "四棚这周整体正常。",
    "",
    '<card title="本周四棚汇总" badge="需关注" tone="warning">',
    '<stat label="平均棚温" value="24.6°C" note="达标" tone="good" />',
    '<item icon="check" title="赛道许可" sub="已批复" badge="已批复" tone="success" />',
    '<callout tone="warning" title="湿度偏高">78% 超出上限。</callout>',
    '<choice name="vent" label="通风方案" options="加风机|延长通风" required />',
    "<button primary submit>锁定方案</button>",
    "</card>",
    "",
    "建议这两天先放风降湿。",
  ].join("\n");

  it("复制、收藏、搜索历史用的文字版：卡片换成文字", () => {
    const plain = replyPlainText(reply);
    expect(plain).toContain("四棚这周整体正常。");
    expect(plain).toContain("本周四棚汇总");
    expect(plain).toContain("平均棚温：24.6°C（达标）");
    expect(plain).toContain("- 赛道许可：已批复 [已批复]");
    expect(plain).toContain("湿度偏高：78% 超出上限。");
    expect(plain).toContain("通风方案：加风机 / 延长通风");
    expect(plain).not.toContain("<card");
    expect(plain).not.toContain("锁定方案");
    expect(plain.endsWith("建议这两天先放风降湿。")).toBe(true);
  });

  it("给模型看的历史：一行标题加最要紧的一两句", () => {
    const history = parseReply(reply);
    const summary = cardHistorySummary(cards(history.segments)[0]!.card);
    expect(summary.startsWith("（卡片「本周四棚汇总」：")).toBe(true);
    expect(summary).toContain("平均棚温：24.6°C（达标）");
    expect(summary.endsWith("）")).toBe(true);
    expect(summary).not.toContain("<");
  });

  it("replyCards 列出回复里的卡片和哪张要用户操作", () => {
    const list = replyCards(reply);
    expect(list).toHaveLength(1);
    expect(list[0]!.interactive).toBe(true);
    expect(replyCards('<card title="只看"><stat label="a" value="1" /></card>')[0]!.interactive).toBe(false);
    expect(replyCards("没有卡片")).toEqual([]);
  });
});

describe("正文里的卡片：占比组件 <share>", () => {
  it("支持默认环形和分段横条，保留原样数值与单位，百分比直接当数值写也能画", () => {
    const reply = [
      '<card title="展览预算分配">',
      '<share title="场馆预算" unit="万元" total-label="总预算">',
      '<part label="布展施工" value="18" sub="含灯光与展柜" />',
      '<part label="展品运输" value="9.5" />',
      '<part label="宣传物料" value="4.5" />',
      "</share>",
      '<share style="bar" unit="分">',
      '<part label="结构" value="90" sub="承重与稳固" />',
      '<part label="工艺" value="45" sub="打磨和漆面" />',
      '<part label="外观" value="15" />',
      "</share>",
      '<share style="bar">',
      '<part label="国内客群" value="68%" />',
      '<part label="海外客群" value="32%" />',
      "</share>",
      "</card>",
    ].join("\n");
    const res = parseReply(reply);
    expect(res.issues).toEqual([]);
    const card = cards(res.segments)[0]!.card;
    expect(validateCard(card).ok).toBe(true);
    expect(cardIsInteractive(card)).toBe(false);
    expect(card.body.elements).toEqual([
      {
        tag: "share",
        title: "场馆预算",
        unit: "万元",
        total_label: "总预算",
        items: [
          { label: "布展施工", value: 18, raw_value: "18", note: "含灯光与展柜" },
          { label: "展品运输", value: 9.5, raw_value: "9.5" },
          { label: "宣传物料", value: 4.5, raw_value: "4.5" },
        ],
      },
      {
        tag: "share",
        unit: "分",
        style: "bar",
        items: [
          { label: "结构", value: 90, raw_value: "90", note: "承重与稳固" },
          { label: "工艺", value: 45, raw_value: "45", note: "打磨和漆面" },
          { label: "外观", value: 15, raw_value: "15" },
        ],
      },
      {
        tag: "share",
        style: "bar",
        items: [
          { label: "国内客群", value: 68, raw_value: "68%" },
          { label: "海外客群", value: 32, raw_value: "32%" },
        ],
      },
    ]);
  });

  it("兼容 <chart>、<pie>、<donut> 别名并提示规范写法", () => {
    for (const alias of ["chart", "pie", "donut"]) {
      const res = parseReply(`<card title="t"><${alias} unit="GB"><part label="照片" value="120" /><part label="视频" value="80" /></${alias}></card>`);
      const card = cards(res.segments)[0]!.card;
      expect(card.body.elements[0]).toMatchObject({
        tag: "share",
        unit: "GB",
        items: [
          { label: "照片", value: 120, raw_value: "120" },
          { label: "视频", value: 80, raw_value: "80" },
        ],
      });
      expect(res.issues.some((i) => i.code === "tag_alias" && i.message.includes("<share>"))).toBe(true);
      expect(validateCard(card).ok).toBe(true);
    }
  });

  it("坏数值（非数字、负数、全为 0）不画图，按条目列出并记 issue", () => {
    const nonNum = parseReply('<card title="t"><share unit="元"><part label="房租" value="约三千" sub="估数" /><part label="水电" value="400" /></share></card>');
    expect(cards(nonNum.segments)[0]!.card.body.elements).toEqual([
      { tag: "item", title: "房租", description: "估数", value: "约三千 元" },
      { tag: "item", title: "水电", value: "400 元" },
    ]);
    expect(nonNum.issues.some((i) => i.code === "share_invalid_values")).toBe(true);
    expect(validateCard(cards(nonNum.segments)[0]!.card).ok).toBe(true);

    const negative = parseReply('<card title="t"><share><part label="收入" value="100" /><part label="退款" value="-20" /></share></card>');
    expect(cards(negative.segments)[0]!.card.body.elements.every((e) => e.tag === "item")).toBe(true);
    expect(negative.issues.some((i) => i.code === "share_invalid_values" && i.message.includes("负数"))).toBe(true);

    const allZero = parseReply('<card title="t"><share><part label="甲" value="0" /><part label="乙" value="0" /></share></card>');
    expect(cards(allZero.segments)[0]!.card.body.elements.every((e) => e.tag === "item")).toBe(true);
    expect(allZero.issues.some((i) => i.code === "share_invalid_values" && i.message.includes("为 0"))).toBe(true);
  });

  it("流式只写了一半的 <share> 不闪出标签原文、不报缺结束标签", () => {
    const partial1 = '如下：\n\n<card title="成本占比">\n<share unit="元">\n<part label="材料" value="1200" />\n<part label="人';
    const r1 = parseReply(partial1, { streaming: true });
    expect(r1.issues).toEqual([]);
    const c1 = cards(r1.segments)[0]!;
    expect(c1.streaming).toBe(true);
    expect(c1.card.body.elements).toEqual([
      { tag: "share", unit: "元", items: [{ label: "材料", value: 1200, raw_value: "1200" }] },
    ]);

    const partial2 = '如下：\n\n<card title="成本占比">\n<share unit="元">\n<part lab';
    const r2 = parseReply(partial2, { streaming: true });
    expect(r2.issues).toEqual([]);
    expect(cards(r2.segments)[0]!.card.body.elements).toEqual([]);
  });

  it("百分比按最大余数法合计 100%，超 8 项合并为其他，文字摘要按「名字 数值（百分比）」输出", () => {
    expect(computeSharePercentages([90, 24, 18, 9, 9])).toEqual([60, 16, 12, 6, 6]);
    expect(computeSharePercentages([1, 1, 1])).toEqual([34, 33, 33]);
    expect(computeSharePercentages([95, 3, 2])).toEqual([95, 3, 2]);
    expect(computeSharePercentages([95, 3.2, 1.4, 0.4])).toEqual([95, 3, 2, 0]);

    const tenItems = Array.from({ length: 10 }, (_, idx) => ({
      label: `分类${idx + 1}`,
      value: 10 - idx,
      raw_value: String(10 - idx),
    }));
    const prepared = prepareShareItems(tenItems, "件", "其他");
    expect(prepared.display).toHaveLength(8);
    expect(prepared.display[7]).toMatchObject({ label: "其他", value: 6, merged: true, mergedCount: 3 });
    expect(prepared.display.reduce((sum, item) => sum + item.pct, 0)).toBe(100);

    const parsed = parseReply([
      '<card title="展馆面积">',
      '<share unit="㎡">',
      '<part label="主展厅" value="90" />',
      '<part label="特展室" value="45" />',
      '<part label="互动区" value="15" />',
      "</share>",
      "</card>",
    ].join("\n"));
    const plain = cardPlainText(cards(parsed.segments)[0]!.card);
    expect(plain).toBe(["展馆面积", "主展厅 90 ㎡（60%）", "特展室 45 ㎡（30%）", "互动区 15 ㎡（10%）"].join("\n"));
  });

  it("环形中间的总数带上写的单位，百分比还是百分比", () => {
    const money = prepareShareItems([{ label: "花盆", value: 150, raw_value: "150" }, { label: "营养土", value: 120, raw_value: "120" }], "元", "其他");
    expect(money.totalText).toBe("270 元");
    const plainNumber = prepareShareItems([{ label: "甲", value: 6 }, { label: "乙", value: 4 }], undefined, "其他");
    expect(plainNumber.totalText).toBe("10");
    const percent = prepareShareItems([{ label: "甲", value: 60, raw_value: "60%" }, { label: "乙", value: 40, raw_value: "40%" }], undefined, "其他");
    expect(percent.totalText).toBe("100%");
    const percentUnit = prepareShareItems([{ label: "甲", value: 60, raw_value: "60" }, { label: "乙", value: 40, raw_value: "40" }], "%", "其他");
    expect(percentUnit.totalText).toBe("100%");
  });
});

describe("正文里的卡片：趋势组件 <trend>", () => {
  const trendReply = [
    '<card title="订单走势">',
    '<trend title="近四周订单" unit="单" labels="第1周|第2周|第3周|第4周" values="980|1,100|1,160|1,240" />',
    '<trend style="bar" labels="6月|7月|8月" unit="℃">',
    '<series label="室内" values="21|23|24" />',
    '<series label="室外" values="14|18|17.5" />',
    "</trend>",
    "</card>",
  ].join("\n");

  it("一条线用 labels + values，几条线用 series，数值照原样保留", () => {
    const res = parseReply(trendReply);
    expect(res.issues).toEqual([]);
    const card = cards(res.segments)[0]!.card;
    expect(validateCard(card).ok).toBe(true);
    expect(card.body.elements).toEqual([
      {
        tag: "trend",
        title: "近四周订单",
        unit: "单",
        style: "line",
        series: [{
          points: [
            { label: "第1周", value: 980, raw_value: "980" },
            { label: "第2周", value: 1100, raw_value: "1,100" },
            { label: "第3周", value: 1160, raw_value: "1,160" },
            { label: "第4周", value: 1240, raw_value: "1,240" },
          ],
        }],
      },
      {
        tag: "trend",
        unit: "℃",
        style: "bar",
        series: [
          { label: "室内", points: [{ label: "6月", value: 21, raw_value: "21" }, { label: "7月", value: 23, raw_value: "23" }, { label: "8月", value: 24, raw_value: "24" }] },
          { label: "室外", points: [{ label: "6月", value: 14, raw_value: "14" }, { label: "7月", value: 18, raw_value: "18" }, { label: "8月", value: 17.5, raw_value: "17.5" }] },
        ],
      },
    ]);
  });

  it("兼容 <line>、<chart type=\"line\"> 和 <point> 列表，并提示规范写法；没有时间轴的 <chart> 照旧是占比", () => {
    for (const src of [
      '<line labels="一|二|三" values="1|2|3" />',
      '<trendline labels="一|二|三" values="1|2|3" />',
      '<chart type="line" labels="一|二|三" values="1|2|3" />',
      '<chart><series label="甲" values="1|2|3" /></chart>',
      '<chart><point label="一" value="1" /><point label="二" value="2" /><point label="三" value="3" /></chart>',
    ]) {
      const res = parseReply(`<card title="t">${src}</card>`);
      expect(cards(res.segments)[0]!.card.body.elements[0]).toMatchObject({ tag: "trend", style: "line" });
      expect(res.issues.some((i) => i.code === "tag_alias" && i.message.includes("<trend>"))).toBe(true);
      expect(validateCard(cards(res.segments)[0]!.card).ok).toBe(true);
    }
    const share = parseReply('<card title="t"><chart unit="GB"><part label="照片" value="120" /><part label="视频" value="80" /></chart></card>');
    expect(cards(share.segments)[0]!.card.body.elements[0]).toMatchObject({ tag: "share", unit: "GB" });
  });

  it("点太少、数值写坏了、没写 labels 都不画图：照条目列出来并记 issue", () => {
    const two = parseReply('<card title="t"><trend labels="周初|周末" values="3|9" unit="件" /></card>');
    expect(cards(two.segments)[0]!.card.body.elements).toEqual([
      { tag: "item", title: "周初", value: "3 件" },
      { tag: "item", title: "周末", value: "9 件" },
    ]);
    expect(validateCard(cards(two.segments)[0]!.card).ok).toBe(true);

    const bad = parseReply('<card title="t"><trend title="走势" unit="元" labels="一|二|三" values="12|约三十|18" /></card>');
    expect(cards(bad.segments)[0]!.card.body.elements).toEqual([
      { tag: "div", text: "走势" },
      { tag: "item", title: "一", value: "12 元" },
      { tag: "item", title: "二", value: "约三十 元" },
      { tag: "item", title: "三", value: "18 元" },
    ]);
    expect(bad.issues.some((i) => i.code === "trend_invalid_values")).toBe(true);

    const shortLabels = parseReply('<card title="t"><trend labels="一月|二月" values="1|2|3" /></card>');
    expect(shortLabels.issues.some((i) => i.code === "trend_labels_short")).toBe(true);
    const noLabels = parseReply('<card title="t"><trend values="1|2|3" /></card>');
    expect(noLabels.issues.some((i) => i.code === "trend_labels_missing")).toBe(true);
    expect(cards(noLabels.segments)[0]!.card.body.elements[0]).toMatchObject({ tag: "trend", series: [{ points: [{ label: "1" }, { label: "2" }, { label: "3" }] }] });

    const empty = parseReply('<card title="t"><trend labels="一|二" /></card>');
    expect(empty.issues.some((i) => i.code === "trend_empty")).toBe(true);
  });

  it("流式只写了一半的 <trend> 不闪出标签原文、不报缺结束标签", () => {
    const partial = '如下：\n\n<card title="走势">\n<trend labels="一|二|三" values="1|2|3" />\n<trend labels="一月|二月" values="4|';
    const res = parseReply(partial, { streaming: true });
    expect(res.issues).toEqual([]);
    const card = cards(res.segments)[0]!;
    expect(card.streaming).toBe(true);
    expect(card.card.body.elements.map((el) => el.tag)).toEqual(["trend"]);
  });
});

describe("正文里的卡片：条形组件 <bars>", () => {
  it("一组各自独立的数，可以排序、可以有负数", () => {
    const reply = [
      '<card title="各仓出库量">',
      '<bars title="本周出库" unit="箱" sort="desc">',
      '<part label="华东仓" value="420" sub="含两笔加急" />',
      '<part label="华南仓" value="310" />',
      '<part label="西北仓" value="-40" sub="退货冲抵" />',
      "</bars>",
      "</card>",
    ].join("\n");
    const res = parseReply(reply);
    expect(res.issues).toEqual([]);
    const card = cards(res.segments)[0]!.card;
    expect(validateCard(card).ok).toBe(true);
    expect(card.body.elements[0]).toEqual({
      tag: "bars",
      title: "本周出库",
      unit: "箱",
      sort: "desc",
      items: [
        { label: "华东仓", value: 420, raw_value: "420", note: "含两笔加急" },
        { label: "华南仓", value: 310, raw_value: "310" },
        { label: "西北仓", value: -40, raw_value: "-40", note: "退货冲抵" },
      ],
    });
  });

  it("兼容 <bar>、<ranking> 别名；一项、坏数值和全是 0 不画图", () => {
    for (const tag of ["bar", "ranking"]) {
      const res = parseReply(`<card title="t"><${tag} unit="件"><part label="甲" value="3" /><part label="乙" value="2" /></${tag}></card>`);
      expect(cards(res.segments)[0]!.card.body.elements[0]).toMatchObject({ tag: "bars", unit: "件" });
      expect(res.issues.some((i) => i.code === "tag_alias" && i.message.includes("<bars>"))).toBe(true);
    }
    const single = parseReply('<card title="t"><bars><part label="甲" value="3" /></bars></card>');
    expect(cards(single.segments)[0]!.card.body.elements).toEqual([{ tag: "item", title: "甲", value: "3" }]);
    const bad = parseReply('<card title="t"><bars unit="件"><part label="甲" value="3" /><part label="乙" value="不少" /></bars></card>');
    expect(cards(bad.segments)[0]!.card.body.elements.every((el) => el.tag === "item")).toBe(true);
    expect(bad.issues.some((i) => i.code === "bars_invalid_values" && i.message.includes("不是数字"))).toBe(true);
    const zero = parseReply('<card title="t"><bars><part label="甲" value="0" /><part label="乙" value="0" /></bars></card>');
    expect(zero.issues.some((i) => i.code === "bars_invalid_values" && i.message.includes("都是 0"))).toBe(true);
    const invalidSort = parseReply('<card title="t"><bars sort="big"><part label="甲" value="3" /><part label="乙" value="2" /></bars></card>');
    expect(invalidSort.issues.some((i) => i.code === "invalid_sort")).toBe(true);
  });

  it("流式只写了一半的 <bars> 不闪出标签原文", () => {
    const res = parseReply('如下：\n\n<card title="出库">\n<bars unit="箱">\n<part label="华东仓" value="420" />\n<part lab', { streaming: true });
    expect(res.issues).toEqual([]);
    expect(cards(res.segments)[0]!.card.body.elements).toEqual([
      { tag: "bars", unit: "箱", items: [{ label: "华东仓", value: 420, raw_value: "420" }] },
    ]);
  });
});

describe("正文里的卡片：时间线组件 <timeline>", () => {
  it("时间 + 标题 + 说明 + 状态色，竖排按写的先后", () => {
    const reply = [
      '<card title="一次扩容的经过">',
      '<timeline title="发生了什么">',
      '<event time="12-12 10:20" title="监控告警" sub="磁盘占用升到 92%" tone="warning" />',
      '<event time="12-12 10:42" title="扩容完成" tone="success" />',
      '<event time="12-12 11:05" title="复核通过">回滚方案也补齐了</event>',
      "</timeline>",
      "</card>",
    ].join("\n");
    const res = parseReply(reply);
    expect(res.issues).toEqual([]);
    const card = cards(res.segments)[0]!.card;
    expect(validateCard(card).ok).toBe(true);
    expect(card.body.elements[0]).toEqual({
      tag: "timeline",
      title: "发生了什么",
      events: [
        { time: "12-12 10:20", title: "监控告警", note: "磁盘占用升到 92%", tone: "warning" },
        { time: "12-12 10:42", title: "扩容完成", tone: "success" },
        { time: "12-12 11:05", title: "复核通过", note: "回滚方案也补齐了" },
      ],
    });
  });

  it("兼容 <events>、when 属性；缺时间记一条；没有事件就忽略", () => {
    const alias = parseReply('<card title="t"><events><event when="3-1" title="开工" /><event when="3-5" title="收尾" /></events></card>');
    expect(cards(alias.segments)[0]!.card.body.elements[0]).toMatchObject({
      tag: "timeline",
      events: [{ time: "3-1", title: "开工" }, { time: "3-5", title: "收尾" }],
    });
    expect(alias.issues.some((i) => i.code === "tag_alias" && i.message.includes("<timeline>"))).toBe(true);

    const noTime = parseReply('<card title="t"><timeline><event title="开工" /></timeline></card>');
    expect(noTime.issues.some((i) => i.code === "event_missing_time")).toBe(true);
    expect(cards(noTime.segments)[0]!.card.body.elements[0]).toMatchObject({ tag: "timeline", events: [{ time: "", title: "开工" }] });

    const missingTitle = parseReply('<card title="t"><timeline><event time="10:20" /></timeline></card>');
    expect(missingTitle.issues.some((i) => i.code === "event_missing_title")).toBe(true);

    const empty = parseReply('<card title="t"><timeline title="空" /></card>');
    expect(empty.issues.some((i) => i.code === "timeline_empty")).toBe(true);
  });

  it("流式只写了一半的 <timeline> 不闪出标签原文", () => {
    const res = parseReply('如下：\n\n<card title="经过">\n<timeline>\n<event time="10:20" title="告警" />\n<event ti', { streaming: true });
    expect(res.issues).toEqual([]);
    expect(cards(res.segments)[0]!.card.body.elements).toEqual([
      { tag: "timeline", events: [{ time: "10:20", title: "告警" }] },
    ]);
  });
});

describe("正文里的卡片：关键数字的小走势线 <stat trend>", () => {
  it("trend 属性画成点数；少于 3 个点、写坏了就忽略并记一条", () => {
    const ok = parseReply('<card title="t"><stat label="本周订单" value="1,240" trend="1120,1180,1200,1240" /></card>');
    expect(ok.issues).toEqual([]);
    expect(cards(ok.segments)[0]!.card.body.elements[0]).toMatchObject({ tag: "stat", label: "本周订单", trend: [1120, 1180, 1200, 1240] });
    expect(validateCard(cards(ok.segments)[0]!.card).ok).toBe(true);

    const withUnit = parseReply('<card title="t"><stat label="a" value="1" unit="次" /></card>');
    expect(cards(withUnit.segments)[0]!.card.body.elements[0]).toEqual({ tag: "stat", label: "a", value: "1", unit: "次", tone: "neutral" });

    const short = parseReply('<card title="t"><stat label="a" value="1" trend="12,15" /></card>');
    expect(short.issues.some((i) => i.code === "stat_trend_short")).toBe(true);
    expect(cards(short.segments)[0]!.card.body.elements[0]).toEqual({ tag: "stat", label: "a", value: "1", tone: "neutral" });

    const bad = parseReply('<card title="t"><stat label="a" value="1" trend="12,约十五,11" /></card>');
    expect(bad.issues.some((i) => i.code === "stat_trend_invalid")).toBe(true);
  });
});

describe("正文里的卡片：趋势、条形、时间线的文字摘要和刻度", () => {
  it("文字摘要按「标签 数值」逐项写出来", () => {
    const reply = [
      '<card title="一周概览">',
      '<trend title="订单走势" unit="单" labels="周一|周二|周三">',
      '<series label="堂食" values="12|15|11" />',
      '<series label="外卖" values="20|18|24" />',
      "</trend>",
      '<bars title="各店出杯" unit="杯"><part label="湖滨店" value="420" /><part label="山塘店" value="310" /></bars>',
      '<timeline><event time="12-12 10:20" title="告警" note="磁盘到 92%" /><event time="12-12 10:42" title="扩容完成" /></timeline>',
      "</card>",
    ].join("\n");
    const card = cards(parseReply(reply).segments)[0]!.card;
    expect(cardPlainText(card)).toBe([
      "一周概览",
      "订单走势",
      "堂食：周一 12 单、周二 15 单、周三 11 单",
      "外卖：周一 20 单、周二 18 单、周三 24 单",
      "各店出杯",
      "湖滨店 420 杯",
      "山塘店 310 杯",
      "12-12 10:20 告警：磁盘到 92%",
      "12-12 10:42 扩容完成",
    ].join("\n"));
    expect(cardHistorySummary(card)).toBe("（卡片「一周概览」：订单走势；堂食：周一 12 单、周二 15 单、周三 11 单）");
  });

  it("纵轴范围按数据上下留空，标签点多了隔几个显示一个", () => {
    expect(trendDomain([{ points: [{ value: 20 }, { value: 26 }] }])).toEqual({ min: 19.28, max: 26.72 });
    expect(trendDomain([{ points: [{ value: 5 }] }])).toEqual({ min: 4.5, max: 5.5 });
    expect(trendDomain([{ points: [] }])).toEqual({ min: 0, max: 1 });
    expect(tidyTrendDomain({ min: 19.28, max: 26.72 })).toEqual({ min: 18, max: 28 });
    expect(tidyTrendDomain({ min: 948.8, max: 1271.2 })).toEqual({ min: 900, max: 1300 });
    expect(tidyTrendDomain({ min: 0, max: 6 })).toEqual({ min: 0, max: 6 });
    expect(trendLabelIndices(5)).toEqual([0, 1, 2, 3, 4]);
    expect(trendLabelIndices(7)).toEqual([0, 2, 4, 6]);
    expect(trendLabelIndices(30)).toEqual([0, 6, 12, 18, 24, 29]);
    expect(trendLabelIndices(0)).toEqual([]);
  });

  it("横轴标签对着柱子中心；折线还是对着点", () => {
    // 折线：第一个点在左边、最后一个在右边
    expect(trendXPositions(4, 300, "line")).toEqual([0, 100, 200, 300]);
    expect(trendXPositions(1, 300, "line")).toEqual([150]);
    // 柱子：等宽槽位（槽位之间 2px），标签对着槽位中心
    const bar = trendXPositions(6, 500, "bar");
    const slot = (500 - 5 * 2) / 6;
    bar.forEach((px, index) => expect(px).toBeCloseTo(index * (slot + 2) + slot / 2, 6));
    // 柱子中心在槽位正中：离槽位左右边一样远
    bar.forEach((px, index) => {
      const left = index * (slot + 2);
      expect(px - left).toBeCloseTo(left + slot - px, 6);
    });
    expect(trendXPositions(0, 500, "bar")).toEqual([]);
  });

  it("条形长度按绝对值最大的那一项算满格，负数从零轴往左，可按大小排序", () => {
    const { display, span, zeroAt } = prepareBarItems([
      { label: "甲", value: 10, raw_value: "10" },
      { label: "乙", value: -5, raw_value: "-5" },
      { label: "丙", value: 5, raw_value: "5" },
    ], "件", "desc");
    expect(span).toBe(15);
    expect(zeroAt).toBeCloseTo(1 / 3);
    expect(display.map((item) => item.label)).toEqual(["甲", "丙", "乙"]);
    expect(display[0]).toMatchObject({ valueText: "10 件", ratio: 2 / 3, start: 1 / 3 });
    expect(display[2]).toMatchObject({ valueText: "-5 件", ratio: 1 / 3 });
    expect(display[2]!.start).toBeCloseTo(0);
    const asc = prepareBarItems([{ label: "甲", value: 10 }, { label: "乙", value: 2 }], undefined, "asc");
    expect(asc.display.map((item) => item.label)).toEqual(["乙", "甲"]);
  });

  it("427-1：缺测位置保留空位，多条线按标签对齐，点数和标签数对不上记 issue", () => {
    const gap = parseReply('<card title="t"><trend labels="一|二|三|四" values="10||20|30" unit="单" /></card>');
    expect(gap.issues).toEqual([]);
    const gapCard = cards(gap.segments)[0]!.card;
    expect(validateCard(gapCard).ok).toBe(true);
    expect(gapCard.body.elements[0]).toEqual({
      tag: "trend",
      unit: "单",
      style: "line",
      series: [{
        points: [
          { label: "一", value: 10, raw_value: "10" },
          { label: "二", value: null },
          { label: "三", value: 20, raw_value: "20" },
          { label: "四", value: 30, raw_value: "30" },
        ],
      }],
    });
    expect(cardPlainText(gapCard)).toBe("t\n一 10 单、二 —、三 20 单、四 30 单");

    // 标签比点多：记 issue，缺的尾部留空
    const moreLabels = parseReply('<card title="t"><trend labels="一|二|三|四" values="10|20|30" /></card>');
    expect(moreLabels.issues.some((i) => i.code === "trend_labels_mismatch")).toBe(true);
    expect(cards(moreLabels.segments)[0]!.card.body.elements[0]).toMatchObject({
      tag: "trend",
      series: [{
        points: [
          { label: "一", value: 10 },
          { label: "二", value: 20 },
          { label: "三", value: 30 },
          { label: "四", value: null },
        ],
      }],
    });

    // 多条线按各自标签合并对齐
    const multi = parseReply([
      '<card title="t">',
      '<trend title="双线对比">',
      '<series label="甲" labels="1月|3月|4月" values="10|30|40" />',
      '<series label="乙" labels="1月|2月|3月" values="12|20|28" />',
      "</trend>",
      "</card>",
    ].join("\n"));
    expect(multi.issues).toEqual([]);
    const multiCard = cards(multi.segments)[0]!.card;
    expect(validateCard(multiCard).ok).toBe(true);
    expect(multiCard.body.elements[0]).toEqual({
      tag: "trend",
      title: "双线对比",
      style: "line",
      series: [
        {
          label: "甲",
          points: [
            { label: "1月", value: 10, raw_value: "10" },
            { label: "2月", value: null },
            { label: "3月", value: 30, raw_value: "30" },
            { label: "4月", value: 40, raw_value: "40" },
          ],
        },
        {
          label: "乙",
          points: [
            { label: "1月", value: 12, raw_value: "12" },
            { label: "2月", value: 20, raw_value: "20" },
            { label: "3月", value: 28, raw_value: "28" },
            { label: "4月", value: null },
          ],
        },
      ],
    });

    // 直接传给 prepareTrendSeries 的未对齐多序列也会按标签对齐
    const aligned = prepareTrendSeries([
      { label: "甲", points: [{ label: "1月", value: 10 }, { label: "3月", value: 30 }] },
      { label: "乙", points: [{ label: "1月", value: 12 }, { label: "2月", value: 20 }, { label: "3月", value: 28 }] },
    ], "单");
    expect(aligned[0]!.points.map((p) => [p.label, p.value, p.valueText])).toEqual([
      ["1月", 10, "10 单"],
      ["2月", null, "—"],
      ["3月", 30, "30 单"],
    ]);
  });

  it("427-1：柱状模式的上下界一定包含 0（全负、正负混合、全零），折线保留局部范围", () => {
    // 全负柱状
    const allNegBar = tidyTrendDomain(trendDomain([{ points: [{ value: -101 }, { value: -102 }, { value: -103 }] }], "bar"));
    expect(allNegBar.min).toBeLessThanOrEqual(-103);
    expect(allNegBar.max).toBe(0);

    // 正负混合柱状
    const mixedBar = tidyTrendDomain(trendDomain([{ points: [{ value: -20 }, { value: 10 }, { value: 30 }] }], "bar"));
    expect(mixedBar.min).toBeLessThanOrEqual(-20);
    expect(mixedBar.max).toBeGreaterThanOrEqual(30);
    expect(mixedBar.min).toBeLessThan(0);
    expect(mixedBar.max).toBeGreaterThan(0);

    // 全零柱状
    const allZeroBar = tidyTrendDomain(trendDomain([{ points: [{ value: 0 }, { value: 0 }, { value: 0 }] }], "bar"));
    expect(allZeroBar.min).toBeLessThanOrEqual(0);
    expect(allZeroBar.max).toBeGreaterThan(0);

    // 折线全负仍保留按数据定的局部范围，不强制拉到 0
    const allNegLine = tidyTrendDomain(trendDomain([{ points: [{ value: -101 }, { value: -102 }, { value: -103 }] }], "line"));
    expect(allNegLine.max).toBeLessThan(0);
    expect(allNegLine.min).toBeLessThanOrEqual(-103);
  });

  it("427-5：文字版保留开关勾选、副标题和标题状态；复制时显式区分原始、当前值与定格快照", () => {
    const src = [
      "排班表如下：",
      "",
      '<card title="值班排班" subtitle="下周一至周三" badge="待确认" tone="warning">',
      '<toggle name="night" checked label="夜班" />',
      '<toggle name="backup" label="备勤" />',
      '<choice name="room" label="值班室" options="东楼|西楼" />',
      '<input name="note" label="备注" default="无" />',
      "<button primary submit>确认排班</button>",
      "</card>",
    ].join("\n");
    const parsedCard = cards(parseReply(src).segments)[0]!.card;

    // 原始模式（用于历史搜索/收藏）：保留标题状态、副标题、checked 状态，不混入后来答案
    const original = cardPlainText(parsedCard);
    expect(original).toBe([
      "值班排班 [待确认]",
      "下周一至周三",
      "☑ 夜班",
      "☐ 备勤",
      "值班室：东楼 / 西楼",
      "备注：无",
    ].join("\n"));

    // 活卡当前值模式：使用当前 values
    const liveRecord = {
      id: "c-live",
      owner: { type: "assistant" as const, assistantId: "hob" },
      card: parsedCard,
      status: "open" as const,
      values: { night: false, backup: true, room: "西楼", note: "提前交接" },
      createdAt: "2026-01-01T00:00:00Z",
    };
    const currentText = cardRecordPlainText(liveRecord);
    expect(currentText).toBe([
      "值班排班 [待确认]",
      "下周一至周三",
      "☐ 夜班",
      "☑ 备勤",
      "值班室：西楼",
      "备注：提前交接",
    ].join("\n"));

    // 定格快照模式：使用 result.values 快照和已提交标记，不采纳外部的 values 变动
    const doneRecord = {
      ...liveRecord,
      id: "c-done",
      status: "done" as const,
      values: { night: true, backup: false, room: "东楼", note: "后来改动不应污染快照" },
      result: {
        action: { tag: "button" },
        buttonText: "确认排班",
        values: { night: false, backup: true, room: "西楼", note: "提交时备注" },
      },
    };
    const snapshotText = cardRecordPlainText(doneRecord);
    expect(snapshotText).toBe([
      "值班排班 [已提交]",
      "下周一至周三",
      "☐ 夜班",
      "☑ 备勤",
      "值班室：西楼",
      "备注：提交时备注",
      "［确认排班］",
    ].join("\n"));

    // replyPlainText 不传 records 时保持原始历史；传入 records 时使用对应记录的当前/快照值
    expect(replyPlainText(src)).toContain("值班排班 [待确认]\n下周一至周三\n☑ 夜班");
    expect(replyPlainText(src, [doneRecord])).toContain("值班排班 [已提交]\n下周一至周三\n☐ 夜班\n☑ 备勤\n值班室：西楼\n备注：提交时备注\n［确认排班］");
  });
});
