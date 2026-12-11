import type { Card, CardRecord } from "../../shared/types.ts";

/**
 * ?mock=1&scene=cards-v2 / cards-v2-dark（配合 &cardshell=a|b|c）：
 * 覆盖全部新语义组件（stat、badge、item、progress、callout）和升级后的表格/表单/按钮，
 * 并包含「气泡 → 卡片 → 气泡」连在一起的回复效果。所有内容均现编、跨多个领域。
 */
const opts = (...texts: string[]) => texts.map((text) => ({ text, value: text }));

const SIGN_THUMB =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><rect width="80" height="80" rx="14" fill="#f3ebe0"/><rect x="16" y="18" width="48" height="36" rx="6" fill="#fff" stroke="#d8c3a5" stroke-width="2"/><path d="M24 30h32M24 38h22M24 46h16" stroke="#8d6e63" stroke-width="3" stroke-linecap="round"/><path d="M32 54l-6 14M48 54l6 14" stroke="#b08968" stroke-width="3" stroke-linecap="round"/></svg>',
  );

export interface V2CardEntry {
  id: string;
  card: Card;
  patch?: Partial<CardRecord>;
  userBefore?: string;
  bubbleBefore?: string;
  bubbleAfter?: string;
}

export const CARDS_V2_ENTRIES: V2CardEntry[] = [
  {
    id: "v2-stats",
    userBefore: "帮我看一下 10 月家里水电燃气加起来的开销，顺便说说哪里涨了。",
    bubbleBefore: "把 10 月的账单汇总好了，整体比预算略高一点，主要增量在下旬的燃气采暖：",
    card: {
      schema: "2.0",
      header: {
        title: "10 月居家能耗",
        subtitle: "10 月 1 日至 31 日 · 水电燃气合并",
        badge: { text: "略超预算", tone: "warning" },
      },
      body: {
        elements: [
          { tag: "stat", label: "总支出", value: "684", unit: "元", note: "比上月 +78 元", tone: "bad" },
          { tag: "stat", label: "月度预算", value: "620", unit: "元", note: "近 6 月均值 590", tone: "neutral" },
          { tag: "stat", label: "峰谷节省", value: "46", unit: "元", note: "夜间洗烘生效", tone: "good" },
          { tag: "markdown", content: "下旬连续降温后燃气采暖多用了约 18 立方，水费和日常用电与上月基本持平。" },
        ],
      },
    },
    bubbleAfter: "要是 11 月想把总额压回 600 元以内，可以把夜间采暖温控调低 1°C，或者让我每周日发一次累计用量提醒。",
  },
  {
    id: "v2-items",
    userBefore: "周末烘焙市集要带的原料和包装都核对完了吗？",
    card: {
      schema: "2.0",
      header: {
        title: "周末市集备货清单",
        subtitle: "周六 08:30 装车 · 共 4 项",
        badge: { text: "待确认 1 项", tone: "active" },
      },
      body: {
        elements: [
          { tag: "item", icon: "check", title: "日式吐司粉 25 kg", description: "已入库，生产日期 10 月 18 日", badge: { text: "已备齐", tone: "success" } },
          { tag: "item", icon: "clock", title: "冷链鲜奶油 12 盒", description: "供应商预计周五 16:00 送达", badge: { text: "配送中", tone: "active" } },
          { tag: "item", icon: "alert", title: "牛皮纸提袋 300 个", description: "库存只剩 110 个，需临时补订", button: { tag: "button", text: "补订", type: "default" } },
          { tag: "item", thumb: SIGN_THUMB, title: "手绘价目牌（3 块）", description: "亚克力支架 + 防水覆膜", value: "¥135" },
          { tag: "button", text: "稍后处理", type: "text" },
          { tag: "button", text: "确认出车清单", type: "primary_filled" },
        ],
      },
    },
  },
  {
    id: "v2-table",
    userBefore: "我打算给照片库找个冷备存储，帮我横比一下常见档位。",
    card: {
      schema: "2.0",
      header: {
        title: "照片冷备存储对比",
        subtitle: "按 2 TB 静态素材、每年整库恢复 1 次估算",
      },
      body: {
        elements: [
          {
            tag: "table",
            columns: [
              { name: "plan", display_name: "档位" },
              { name: "monthly", display_name: "月费" },
              { name: "restore", display_name: "单次取回" },
              { name: "copy", display_name: "冗余方式" },
              { name: "verdict", display_name: "建议" },
            ],
            rows: [
              { plan: "标准归档", monthly: "¥42", restore: "¥18", copy: "三副本", verdict: { tag: "badge", text: "推荐", tone: "success" } },
              { plan: "深度冷备", monthly: "¥19", restore: "¥65", copy: "纠删码", verdict: { tag: "badge", text: "低频适用", tone: "neutral" } },
              { plan: "同城热备", monthly: "¥118", restore: "¥0", copy: "多可用区", verdict: { tag: "badge", text: "偏贵", tone: "warning" } },
              { plan: "异地双活", monthly: "¥210", restore: "¥0", copy: "跨区双写", verdict: { tag: "badge", text: "超预算", tone: "danger" } },
            ],
          },
          { tag: "markdown", content: "如果一年只整库恢复 1–2 次，**标准归档**综合成本最低，取回等待约 15 分钟。" },
        ],
      },
    },
  },
  {
    id: "v2-form",
    userBefore: "帮我发起一份社区科普分享会的场地预约表，我填完你直接登记。",
    card: {
      schema: "2.0",
      header: {
        title: "科普分享会场地预约",
        subtitle: "填写后同步至社区活动室排期",
      },
      body: {
        elements: [
          {
            tag: "form",
            name: "venue_booking",
            elements: [
              { tag: "input", name: "topic", label: "分享主题", placeholder: "例如：城市观鸟入门", required: true },
              { tag: "select_static", name: "duration", label: "活动时长", options: opts("60 分钟", "90 分钟", "120 分钟"), initial_option: "90 分钟", required: true },
              {
                tag: "select_static",
                name: "room",
                label: "活动室",
                hint: "决定投影设备与座位排布",
                options: opts(
                  "南馆多功能厅 · 40 座 · 带双屏投影",
                  "东馆阶梯教室 · 28 座 · 带无线麦",
                  "北馆阅览角 · 16 座 · 围坐圆桌",
                ),
                initial_option: "南馆多功能厅 · 40 座 · 带双屏投影",
              },
              {
                tag: "select_static",
                name: "slot",
                label: "可选时段（8 个）",
                options: opts("周六 09:30", "周六 11:00", "周六 14:00", "周六 16:00", "周日 09:30", "周日 11:00", "周日 14:00", "周日 16:00"),
                placeholder: "选择开始时间",
              },
              {
                tag: "multi_select_static",
                name: "equipment",
                label: "配套器材（7 项）",
                options: opts("翻页激光笔", "桌面三脚架", "无线领夹麦", "白板与彩笔", "活动签到桌", "茶水保温桶", "备用电源排插"),
                initial_options: ["无线领夹麦", "白板与彩笔"],
              },
              { tag: "date_picker", name: "date", label: "举办日期", initial_date: "2026-11-21", required: true },
              { tag: "checker", name: "public", text: "对外开放社区居民报名", checked: true },
              { tag: "button", text: "重置", type: "text", form_action_type: "reset" },
              { tag: "button", text: "提交预约", type: "primary_filled", form_action_type: "submit" },
            ],
          },
        ],
      },
    },
  },
  {
    id: "v2-progress",
    userBefore: "旧标本目录迁到新检索库跑得怎么样了？",
    card: {
      schema: "2.0",
      header: {
        title: "标本目录迁移状态",
        subtitle: "批次 #2026-Q4 · 自动校验中",
        badge: { text: "执行中", tone: "active" },
      },
      body: {
        elements: [
          {
            tag: "progress",
            label: "迁移阶段",
            steps: [
              { label: "导出归档", status: "done" },
              { label: "清洗字段", status: "done" },
              { label: "写入检索", status: "current" },
              { label: "抽样核对", status: "todo" },
            ],
          },
          { tag: "progress", label: "已完成分卷", current: 8, total: 12, unit: "卷" },
          { tag: "callout", tone: "warning", title: "发现 3 条重复编号", content: "第 6 卷中有 3 条拉丁学名编号冲突，已暂存到待复核列表，不会覆盖原记录。" },
          { tag: "callout", tone: "danger", title: "归档盘空间偏紧", content: "当前剩余空间不足 12%，迁移结束后建议及时清理旧临时包。" },
          { tag: "callout", tone: "info", content: "整个迁移支持断点续传，随时可以暂停后继续。" },
          { tag: "button", text: "查看冲突列表", type: "default" },
          { tag: "button", text: "暂停迁移", type: "danger" },
        ],
      },
    },
  },
  {
    id: "v2-submitted",
    card: {
      schema: "2.0",
      header: {
        title: "周末志愿排班确认",
        subtitle: "城市公园导览 · 11 月 22 日",
      },
      body: {
        elements: [
          {
            tag: "form",
            name: "volunteer_shift",
            elements: [
              { tag: "select_static", name: "shift", label: "班次", options: [{ text: "上午场（09:00–12:00）", value: "morning" }, { text: "下午场（13:30–16:30）", value: "afternoon" }] },
              { tag: "multi_select_static", name: "role", label: "岗位", options: [{ text: "引导签到", value: "checkin" }, { text: "器材整理", value: "gear" }, { text: "路线讲解", value: "guide" }] },
              { tag: "input", name: "note", label: "备注" },
              { tag: "button", text: "确认排班", type: "primary_filled", form_action_type: "submit" },
            ],
          },
        ],
      },
    },
    patch: {
      status: "done",
      result: {
        action: { tag: "button" },
        buttonText: "确认排班",
        fields: { shift: "上午场（09:00–12:00）", role: ["引导签到", "器材整理"], note: "提前 15 分钟到场" },
        values: { shift: "morning", role: ["checkin", "gear"], note: "提前 15 分钟到场" },
      },
    },
  },
];

export function cardsV2Records(now: string, groupId?: string): CardRecord[] {
  return CARDS_V2_ENTRIES.map((entry) => ({
    id: entry.id,
    owner: { type: "assistant", assistantId: "hob" },
    ...(groupId ? { groupId } : {}),
    card: entry.card,
    status: "open",
    createdAt: now,
    ...entry.patch,
  }) as CardRecord);
}
