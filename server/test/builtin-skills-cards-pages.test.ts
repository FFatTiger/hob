import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pageHtml } from "../../shared/page-shell.ts";
import { markdownToCard } from "../src/card-markdown.ts";
import { validateCard } from "../src/cards.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { hobBuiltinSkillFile, loadedVisibleSkills, visibleSkills } from "../src/skills.ts";
import { makeHob } from "./helpers.ts";

const CARDS_SKILL_FILE = hobBuiltinSkillFile("hob-cards");
const PAGES_SKILL_FILE = hobBuiltinSkillFile("hob-pages");
const CARD_MARKDOWN_SOURCE = fileURLToPath(new URL("../src/card-markdown.ts", import.meta.url));

function parseCardParserComponents(source: string): string[] {
  const names = new Set<string>();
  const fieldKinds = source.match(/const\s+FIELD_KINDS\s*=\s*new\s+Set\(\[([^\]]+)\]\)/);
  if (fieldKinds) {
    for (const match of fieldKinds[1]!.matchAll(/"(\w+)"/g)) names.add(match[1]!);
  }
  for (const match of source.matchAll(/\bkind\s*===\s*"(\w+)"/g)) names.add(match[1]!);
  for (const match of source.matchAll(/containerMatch\[1\]\s*===\s*"(\w+)"/g)) names.add(match[1]!);
  return [...names].sort();
}

function parseSkillComponents(skillText: string): string[] {
  const names = new Set<string>();
  for (const match of skillText.matchAll(/(?<!:)::([a-z]+)\b/g)) names.add(match[1]!);
  for (const match of skillText.matchAll(/:::\s*([a-z]+)\b/g)) names.add(match[1]!);
  return [...names].sort();
}

describe("自带技能 hob-cards 与 hob-pages", () => {
  it("两份技能在可见与已加载清单中，只读且文件可读", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const visible = visibleSkills(hob.runtime, "hob");
      const cardsSkill = visible.find((skill) => skill.name === "hob-cards");
      const pagesSkill = visible.find((skill) => skill.name === "hob-pages");
      expect(cardsSkill).toMatchObject({ name: "hob-cards", title: "写卡片", scope: "general", editable: false, source: "builtin", path: CARDS_SKILL_FILE });
      expect(pagesSkill).toMatchObject({ name: "hob-pages", title: "做页面", scope: "general", editable: false, source: "builtin", path: PAGES_SKILL_FILE });

      const loaded = loadedVisibleSkills(visible);
      expect(loaded.map((skill) => skill.name)).toContain("hob-cards");
      expect(loaded.map((skill) => skill.name)).toContain("hob-pages");

      expect(readFileSync(CARDS_SKILL_FILE, "utf8")).toContain("# 写卡片");
      expect(readFileSync(PAGES_SKILL_FILE, "utf8")).toContain("# 做页面");

      const tools = buildRouterTools(hob.runtime, "hob");
      expect(tools.find((tool) => tool.name === "send_card")?.description).toContain(CARDS_SKILL_FILE);
      expect(tools.find((tool) => tool.name === "show_page")?.description).toContain(PAGES_SKILL_FILE);
    } finally {
      hob.close();
    }
  });

  it("hob-cards 里的组件清单与 card-markdown 解析器保持一致", () => {
    const parserComponents = parseCardParserComponents(readFileSync(CARD_MARKDOWN_SOURCE, "utf8"));
    const skillComponents = parseSkillComponents(readFileSync(CARDS_SKILL_FILE, "utf8"));
    const expected = ["button", "checkbox", "columns", "date", "datetime", "form", "input", "multiselect", "select", "time"];

    expect(parserComponents).toEqual(expected);
    expect(skillComponents).toEqual(parserComponents);
  });

  it("把 hob-cards 里的每一种写法拼进卡片，解析器都认且无报错", () => {
    const basicAndLayout = `# 季度项目盘点
各组填好进度后提交

---

![进度示意图](https://example.com/progress.png)

::: columns
**本周重点**
- 完成接口联调
+++
**下周计划**
- 补充集成测试
:::

::: columns{weights="2 1"}
左栏占两份宽
+++
右栏占一份宽
:::

<details><summary>默认收起的背景说明</summary>

- 第一条背景
- 第二条背景
</details>

<details open><summary>默认展开的注意事项</summary>

请在本周五前确认。
</details>`;

    const componentsAndForm = `# 报名与偏好填写

:::form{name=signup}
::input[姓名]{name=user placeholder="请输入姓名" default="张三" required}
::input[补充说明]{name=notes type=multiline placeholder="写几句说明"}
::input[人数]{name=people type=number min=1 max=20 default=2}
::select[组别]{name=group options="研发|产品|设计" default="研发" required}
::multiselect[可参加时段]{name=slots options="周三上午|周四下午|周五全天" default="周三上午|周五全天"}
::date[出发日期]{name=depart_date required}
::time[签到时间]{name=checkin_time}
::datetime[截止确认]{name=deadline}
::checkbox[同意接收日程提醒]{name=agree checked}
::button[提交报名]{submit primary}
:::

::button[主按钮操作]{primary}
::button[删除草稿]{danger}
::button[查看日程表]{url=https://example.com/schedule}`;

    for (const markdown of [basicAndLayout, componentsAndForm]) {
      const parsed = markdownToCard(markdown);
      expect(parsed.errors).toEqual([]);
      expect(parsed.warnings).toEqual([]);
      expect(validateCard(parsed.card).ok).toBe(true);
    }

    const tags = new Set<string>();
    const collectTags = (elements: { tag: string; elements?: any[]; columns?: { elements: any[] }[] }[]) => {
      for (const el of elements) {
        tags.add(el.tag);
        if (el.elements) collectTags(el.elements);
        if (el.columns) for (const col of el.columns) collectTags(col.elements);
      }
    };
    collectTags(markdownToCard(basicAndLayout).card.body.elements as any[]);
    collectTags(markdownToCard(componentsAndForm).card.body.elements as any[]);
    expect(tags).toEqual(new Set([
      "hr",
      "img",
      "column_set",
      "markdown",
      "collapsible_panel",
      "form",
      "input",
      "select_static",
      "multi_select_static",
      "date_picker",
      "picker_time",
      "picker_datetime",
      "checker",
      "button",
    ]));
  });

  it("hob-pages 里出现的类名和颜色变量在页面样式表里都有", () => {
    const skillText = readFileSync(PAGES_SKILL_FILE, "utf8");
    const html = pageHtml("测试页", "摘要", "<p>正文</p>");
    const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    expect(style).not.toBe("");

    const classes = ["cards", "card", "cols", "steps", "kpis", "kpi", "note", "tag", "ok", "warn", "bad", "box", "hl", "line", "muted"];
    for (const cls of classes) {
      expect(skillText, `hob-pages 缺少类名 ${cls}`).toMatch(new RegExp(`\\b${cls}\\b`));
      expect(style, `页面样式表缺少 .${cls}`).toMatch(new RegExp(`\\.${cls}(?=[\\s.{,:>+~]|$)`));
    }

    const vars = ["--ink", "--muted", "--faint", "--line", "--soft", "--accent", "--accent-soft", "--ok", "--warn", "--bad"];
    const lightRoot = style.match(/:root\{([^}]+)\}/)?.[1] ?? "";
    const darkRoot = style.match(/:root\.dark\{([^}]+)\}/)?.[1] ?? "";
    for (const cssVar of vars) {
      expect(skillText, `hob-pages 缺少变量 ${cssVar}`).toContain(cssVar);
      expect(lightRoot, `亮色样式缺少 ${cssVar}`).toContain(`${cssVar}:`);
      expect(darkRoot, `暗色样式缺少 ${cssVar}`).toContain(`${cssVar}:`);
    }
  });
});
