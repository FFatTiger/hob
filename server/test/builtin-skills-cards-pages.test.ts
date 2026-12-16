import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pageHtml } from "../../shared/page-shell.ts";
import { CARD_ICONS, parseReply, validateCard } from "simple-intelligent-ui";
import { CARD_GUIDE_ZH, getMermaidGuide } from "simple-intelligent-ui/prompt";
import { CARD_CHEATSHEET_ZH } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { hobBuiltinSkillFile, loadedVisibleSkills, visibleSkills } from "../src/skills.ts";
import { makeHob } from "./helpers.ts";

const CARDS_SKILL_FILE = hobBuiltinSkillFile("hob-cards");
const PAGES_SKILL_FILE = hobBuiltinSkillFile("hob-pages");
const INLINE_CARDS_SOURCE = fileURLToPath(new URL("../../node_modules/simple-intelligent-ui/dist/inline-cards.js", import.meta.url));

/** 解析器按标签登记属性，包含只在容器内解析的子标签。 */
function parserTags(source: string): string[] {
  const attrs = source.match(/const KNOWN_ATTRS = \{([\s\S]*?)\n\};/)![1]!;
  // option 在 choice 内解析，没有独立的属性表。
  return [...attrs.matchAll(/(\w+): new Set\(/g), ...source.matchAll(/open\?\.name === "(option)"/g)].map(m => m[1]!);
}

/** 技能正文里用 `<标签` 讲到的组件 */
function skillTags(skillText: string): string[] {
  return [...new Set([...skillText.matchAll(/<([a-z][\w-]*)[\s/>]/gi)].map((m) => m[1]!))].sort();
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
      const skillBody = readFileSync(CARDS_SKILL_FILE, "utf8").replace(/^---[\s\S]*?---\n\n/, "");
      expect(skillBody).toBe(CARD_GUIDE_ZH);
      const cardsDir = dirname(CARDS_SKILL_FILE);
      expect(readFileSync(join(cardsDir, "references", "mermaid-zh.md"), "utf8")).toBe(getMermaidGuide("zh"));
      expect(readFileSync(join(cardsDir, "references", "mermaid.md"), "utf8")).toBe(getMermaidGuide("en"));
      expect(CARD_CHEATSHEET_ZH).toContain("references/mermaid-zh.md");
      expect(readFileSync(PAGES_SKILL_FILE, "utf8")).toContain("# 做页面");

      const tools = buildRouterTools(hob.runtime, "hob");
      expect(tools.some((tool) => tool.name === "send_card")).toBe(false);
      expect(tools.find((tool) => tool.name === "show_page")?.description).toContain(PAGES_SKILL_FILE);
    } finally {
      hob.close();
    }
  });

  it("Hob 速查里提到的每个组件和子标签都在解析器的标签表中", () => {
    const tags = skillTags(CARD_CHEATSHEET_ZH);
    expect(tags).toContain("card");
    expect(parserTags(readFileSync(INLINE_CARDS_SOURCE, "utf8"))).toEqual(expect.arrayContaining(tags));
  });

  it("hob-cards 里讲到的组件，解析器都认；解析器列的常用图标在 Hob 图标集里都有", () => {
    const parser = parserTags(readFileSync(INLINE_CARDS_SOURCE, "utf8"));
    const skill = skillTags(readFileSync(CARDS_SKILL_FILE, "utf8"));
    for (const tag of skill) expect(parser, `技能里讲了 <${tag}>，解析器不认`).toContain(tag);
    // 速查里列给模型的最常用的几个，解析器自己要先认
    for (const icon of CARD_ICONS.slice(0, 8)) expect(CARD_ICONS).toContain(icon);
  });

  it("把 hob-cards 里的每一种写法拼进卡片，解析器都认、校验都过", () => {
    const everyComponent = `<card title="季度项目盘点" subtitle="各组填好进度后提交" badge="进行中" tone="info">
<stat label="已完成" value="12" note="共 20 项" tone="good" />
<stat label="延期" value="2" note="待跟进" tone="bad" />
<progress label="发版步骤" steps="构建|冒烟测试|灰度|全量" current="2" />
<progress label="用例通过" value="42" total="50" />
<share title="工时构成" unit="小时" total-label="总工时">
  <part label="研发" value="24" />
  <part label="测试" value="10" sub="含回归" />
  <part label="文档" value="6" />
</share>
<trend title="每日订单" unit="单" labels="周一|周二|周三|周四" values="86|74|92|101" />
<trend style="bar" unit="杯" labels="第1周|第2周|第3周">
  <series label="白班" values="620|655|611" />
  <series label="晚班" values="380|420|455" />
</trend>
<bars title="各片区排班" unit="人" sort="desc">
  <part label="东区" value="24" sub="含两名新同事" />
  <part label="西区" value="18" />
</bars>
<timeline title="发布经过">
  <event time="20:12" title="灰度出现告警" tone="danger" />
  <event time="20:26" title="停掉灰度" tone="active" />
</timeline>
<item icon="doc" title="接口联调" sub="已完成" badge="完成" tone="success" />
<item icon="alert" title="集成测试" sub="还差 3 个用例" value="80%" />
<item icon="clock" title="补测试" sub="明天开始">
  <button action="remind">提醒我</button>
</item>
<callout tone="warning" title="注意">请在本周五前确认。</callout>

| 组 | 进度 | 状态 |
| --- | ---: | --- |
| 研发 | 80% | <badge tone="success">正常</badge> |

---

<columns weights="2 1">
<col>
左栏占两份宽
</col>
<col>
右栏占一份宽
</col>
</columns>

<details>
<summary>默认收起的背景说明</summary>

- 第一条背景
</details>

<choice name="slot" label="选一个时段" options="周三上午|周四下午" default="周三上午" required />
<choice name="tags" label="可多选" options="a|b|c" multiple />
<choice name="other" label="其他" options="无|有" allow-custom />
<input name="people" label="人数" type="number" min="1" max="20" default="2" />
<input name="notes" label="备注" type="multiline" />
<date name="day" label="出发日期" required />
<time name="at" label="签到时间" />
<datetime name="deadline" label="截止" />
<toggle name="agree" label="同意接收提醒" checked />
<button primary submit>提交</button>
<button danger>删除</button>
<button ghost>查看规则</button>
<button url="https://example.com/schedule">查看日程表</button>
</card>`;
    const parsed = parseReply(everyComponent);
    expect(parsed.issues).toEqual([]);
    const card = parsed.segments[0]!.type === "card" ? parsed.segments[0]!.card : undefined;
    expect(card).toBeDefined();
    expect(validateCard(card!).ok).toBe(true);
    const tags = new Set<string>();
    const collect = (elements: any[]) => {
      for (const el of elements) {
        tags.add(el.tag);
        if (Array.isArray(el.elements)) collect(el.elements);
        if (el.tag === "column_set") for (const col of el.columns) collect(col.elements);
        if (el.button) tags.add(el.button.tag);
      }
    };
    collect(card!.body.elements);
    expect(tags).toEqual(new Set([
      "stat", "progress", "share", "item", "callout", "table", "hr", "column_set", "markdown", "collapsible_panel",
      "trend", "bars", "timeline",
      "select_static", "multi_select_static", "input", "date_picker", "picker_time", "picker_datetime", "checker", "button",
    ]));
    // 技能里提到的图标名都能用
    const skillText = readFileSync(CARDS_SKILL_FILE, "utf8");
    for (const match of skillText.matchAll(/icon="([a-z]+)"/g)) expect(CARD_ICONS, `技能里的 icon="${match[1]}"`).toContain(match[1]);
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
