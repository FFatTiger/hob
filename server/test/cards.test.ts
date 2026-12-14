import { describe, expect, it } from "vitest";
import { cardTitle, validateCard } from "../../packages/simple-intelligent-ui/src/index.ts";

describe("card JSON validation", () => {
  it("accepts the supported display and interaction elements", () => {
    const result = validateCard({
      schema: "2.0",
      config: { summary: { content: "旅行安排" } },
      header: { title: "旅行安排", subtitle: { content: "先收集偏好" } },
      body: {
        elements: [
          { tag: "markdown", content: "请填写下面几项" },
          { tag: "img", src: "data:image/png;base64,AA==", alt: "示意图" },
          { tag: "form", name: "trip", elements: [
            { tag: "input", name: "place", label: "目的地", required: true },
            { tag: "select_static", name: "style", label: "风格", options: [{ text: "舒适", value: "comfort" }], initial_option: "comfort" },
            { tag: "button", text: "提交", form_action_type: "submit", behaviors: [{ type: "callback", value: { action: "submit" } }] },
          ] },
          { tag: "table", columns: [{ name: "name", display_name: "名称" }], rows: [{ name: "第一项" }] },
        ],
      },
    });
    expect(result).toMatchObject({ ok: true, value: { interactive: true, componentCount: 7, title: "旅行安排" } });
    if (result.ok) expect(cardTitle(result.value.card)).toBe("旅行安排");
  });

  it("reports the exact form component for a missing or duplicate name", () => {
    expect(validateCard({ body: { elements: [{ tag: "form", name: "profile", elements: [{ tag: "input", label: "用户名" }] }] } })).toMatchObject({
      ok: false,
      error: { error: "卡片 body里的第 1 个组件「profile」里的第 1 个组件缺 name" },
    });
    expect(validateCard({ body: { elements: [{ tag: "form", name: "profile", elements: [{ tag: "input", name: "user" }, { tag: "checker", name: "user", text: "启用" }] }] } })).toMatchObject({
      ok: false,
      error: { error: "卡片 body里的第 1 个组件「profile」里的第 2 个组件的 name「user」重复" },
    });
  });

  it("rejects unsupported tags, unsafe URLs, bad ids, and assistant passwords", () => {
    expect(validateCard({ body: { elements: [{ tag: "slider" }] } })).toMatchObject({ ok: false, error: { error: "卡片 body里的第 1 个组件的 tag「slider」不支持" } });
    expect(validateCard({ body: { elements: [{ tag: "img", src: "javascript:alert(1)", alt: "x" }] } })).toMatchObject({ ok: false, error: { error: "卡片 body里的第 1 个组件的 src 只支持 https:// 或 data:image/" } });
    expect(validateCard({ body: { elements: [{ tag: "button", element_id: "1bad", text: "点我" }] } })).toMatchObject({ ok: false, error: { error: expect.stringContaining("element_id 无效") } });
    expect(validateCard({ body: { elements: [{ tag: "input", input_type: "password" }] } })).toMatchObject({ ok: false, error: { error: "卡片不能有 input_type 为 password 的输入框：密码这类值要交给插件的卡片，不经过你。" } });
    expect(validateCard({ body: { elements: [{ tag: "button", text: "打开", behaviors: [{ type: "open_url", default_url: "javascript:alert(1)" }] }] } })).toMatchObject({ ok: false, error: { error: expect.stringContaining("只支持 http:// 或 https://") } });
    expect(validateCard({ body: { elements: [{ tag: "select_static", name: "s", options: [{ text: "甲", value: "a" }], display: "list" }] } })).toMatchObject({ ok: false, error: { error: "卡片 body里的第 1 个组件的 display 无效" } });
  });

  it("accepts the Hob extensions on select_static and div", () => {
    expect(validateCard({ body: { elements: [{ tag: "select_static", name: "s", options: [{ text: "甲", value: "a" }], display: "dropdown" }, { tag: "div", icon: "check", text: "已保存" }] } })).toMatchObject({ ok: true, value: { componentCount: 2 } });
    expect(validateCard({ body: { elements: [{ tag: "select_static", name: "s", options: [{ text: "甲", value: "a" }], display: "chips" }] } })).toMatchObject({ ok: true });
  });

  it("allows plugin cards to omit unknown components and reports how many were hidden", () => {
    const result = validateCard({ body: { elements: [{ tag: "unknown_widget" }, { tag: "div", text: "仍然显示" }] } }, { mode: "plugin" });
    expect(result).toMatchObject({ ok: true, value: { unsupportedCount: 1, componentCount: 1, card: { body: { elements: [{ tag: "div" }] } } } });
  });

  it("rejects nested forms", () => {
    expect(validateCard({ body: { elements: [{ tag: "form", name: "outer", elements: [{ tag: "form", name: "inner", elements: [] }] }] } })).toMatchObject({ ok: false, error: { error: "卡片 body里的第 1 个组件「outer」里的第 1 个组件里不能嵌套 form" } });
  });
  it("enforces the card and component limits", () => {
    const tooLarge = validateCard({ body: { elements: [{ tag: "div", text: "x".repeat(110_000) }] } });
    expect(tooLarge).toMatchObject({ ok: false, error: { error: "卡片不能超过 100 KB" } });
    const tooMany = validateCard({ body: { elements: Array.from({ length: 201 }, () => ({ tag: "hr" })) } });
    expect(tooMany).toMatchObject({ ok: false, error: { error: expect.stringContaining("超过 200 个组件") } });
  });

  it("accepts the semantic v2 components (stat, badge, item, progress, callout) and text button", () => {
    const result = validateCard({
      schema: "2.0",
      header: { title: "本周汇总", badge: { text: "进行中", tone: "active" } },
      body: {
        elements: [
          { tag: "stat", label: "支出", value: "14,860", unit: "元", note: "比上月多 620 元", tone: "bad" },
          { tag: "badge", text: "已核对", tone: "success" },
          { tag: "item", icon: "doc", title: "月度预算表", description: "昨天更新", badge: { text: "已定", tone: "success" } },
          { tag: "item", thumb: "https://example.com/a.png", title: "路线图", value: "4.2 km" },
          { tag: "item", title: "退款申请", button: { tag: "button", text: "查看", type: "text" } },
          { tag: "progress", label: "发布流程", steps: [{ label: "构建", status: "done" }, { label: "灰度", status: "current" }, { label: "全量", status: "todo" }] },
          { tag: "progress", label: "迁移条目", current: 8, total: 12, unit: "项" },
          { tag: "callout", tone: "warning", title: "注意", content: "切换前请先备份配置。" },
          { tag: "table", columns: [{ name: "a", display_name: "事项" }, { name: "b", display_name: "状态" }], rows: [{ a: "接口", b: { tag: "badge", text: "通过", tone: "success" } }] },
        ],
      },
    });
    expect(result).toMatchObject({ ok: true, value: { interactive: true, componentCount: 9 } });
  });

  it("rejects invalid shapes on semantic v2 components with clear errors", () => {
    expect(validateCard({ header: { title: "卡", badge: { text: "好", tone: "purple" } }, body: { elements: [] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("tone 只能是") },
    });
    expect(validateCard({ body: { elements: [{ tag: "stat", label: "支出", value: "100", tone: "great" }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("tone 只能是 good、bad、neutral") },
    });
    expect(validateCard({ body: { elements: [{ tag: "stat", label: "缺值" }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("value 无效") },
    });
    expect(validateCard({ body: { elements: [{ tag: "item", title: "条目", badge: { text: "ok" }, value: "10" }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("右侧只能放一样") },
    });
    expect(validateCard({ body: { elements: [{ tag: "item", title: "条目", thumb: "javascript:alert(1)" }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("thumb 只支持 https:// 或 data:image/") },
    });
    expect(validateCard({ body: { elements: [{ tag: "item", title: "条目", icon: "../bad" }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("icon 无效") },
    });
    expect(validateCard({ body: { elements: [{ tag: "progress", steps: [{ label: "A", status: "current" }, { label: "B", status: "current" }] }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("最多只能有一步是 current") },
    });
    expect(validateCard({ body: { elements: [{ tag: "progress", current: 15, total: 12 }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("current 不能大于 total") },
    });
    expect(validateCard({ body: { elements: [{ tag: "progress", current: 0, total: 0 }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("total 至少为 1") },
    });
    expect(validateCard({ body: { elements: [{ tag: "progress" }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("要么写 steps") },
    });
    expect(validateCard({ body: { elements: [{ tag: "callout", tone: "fatal", content: "x" }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("tone 只能是 info、warning、danger") },
    });
    expect(validateCard({ body: { elements: [{ tag: "table", columns: [{ name: "s", display_name: "状态" }], rows: [{ s: { tag: "badge", text: "坏", tone: "nope" } }] }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("tone 只能是") },
    });
  });

  it("validates share elements (ring/bar) and rejects bad shapes", () => {
    const ok = validateCard({
      schema: "2.0",
      header: { title: "年度开支结构" },
      body: {
        elements: [
          {
            tag: "share",
            title: "主要分项",
            unit: "元",
            total_label: "全年合计",
            style: "ring",
            items: [
              { label: "房租", value: 48000, raw_value: "48,000", note: "含物业" },
              { label: "餐饮", value: 24000, raw_value: "24,000" },
              { label: "交通", value: 8000, raw_value: "8,000" },
            ],
          },
          {
            tag: "share",
            style: "bar",
            items: [
              { label: "甲", value: 60, raw_value: "60%" },
              { label: "乙", value: 40, raw_value: "40%" },
            ],
          },
        ],
      },
    });
    expect(ok).toMatchObject({ ok: true, value: { interactive: false, componentCount: 2 } });

    expect(validateCard({ body: { elements: [{ tag: "share", style: "line", items: [{ label: "A", value: 1 }] }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("style 只能是 ring 或 bar") },
    });
    expect(validateCard({ body: { elements: [{ tag: "share", items: [] }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("items 无效") },
    });
    expect(validateCard({ body: { elements: [{ tag: "share", items: [{ label: "A", value: -2 }] }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("非负数字") },
    });
    expect(validateCard({ body: { elements: [{ tag: "share", items: [{ label: "A", value: 0 }, { label: "B", value: 0 }] }] } })).toMatchObject({
      ok: false,
      error: { error: expect.stringContaining("之和必须大于 0") },
    });
  });
});
