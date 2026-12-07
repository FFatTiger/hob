import { afterEach, describe, expect, it, vi } from "vitest";
import type { Approval, Job, ProactiveSettings } from "../../shared/types.ts";
import { assistantTodosPath, groupTodosPath } from "../src/config.ts";
import { writeTodos } from "../src/todos.ts";
import { defaultSettings, SettingsStore } from "../src/settings.ts";
import { ProactiveService, intervalCron } from "../src/proactive.ts";
import type { TurnOutcome } from "../src/router.ts";
import { isFollowUpRoutine, proactiveSettings } from "../../shared/proactive.ts";
import { makeHob, text, type TestHob } from "./helpers.ts";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function setNow(iso: string): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

afterEach(() => vi.useRealTimers());

/** 待办文件的时间是文件系统的 mtime，假时钟管不到：写完再按假时间戳一下，多久没动才算得对。 */
function writeTodosAt(path: string, items: Parameters<typeof writeTodos>[1], at: Date): void {
  writeTodos(path, items);
  utimesSync(path, at, at);
}

function approval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: "q-1",
    assistantId: "hob",
    title: "确认报名材料",
    options: [{ key: "A", label: "确认" }],
    status: "pending",
    source: "router",
    createdAt: "2026-11-26T08:00:00.000Z",
    ...overrides,
  };
}

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "t-1",
    assistantId: "hob",
    title: "整理报价",
    instruction: "整理报价",
    status: "failed",
    statusReason: "缺少材料",
    createdAt: "2026-11-27T00:00:00.000Z",
    endedAt: "2026-11-27T01:00:00.000Z",
    stats: { reads: 0, commands: 0, edits: 0 },
    activity: [],
    ...overrides,
  };
}

function quiet(hob: TestHob): ProactiveSettings {
  return hob.runtime.settings.settings.general.proactive!;
}

describe("主动联系设置", () => {
  it("新设置有一组默认值：开、每小时看一次、每天最多 3 次、安静时段 22:00–08:00", () => {
    const settings = defaultSettings("Asia/Shanghai");
    expect(settings.general.proactive).toEqual({ enabled: true, intervalMinutes: 60, dailyLimit: 3, quietStart: "22:00", quietEnd: "08:00" });
  });

  it("保存后读回来，旧设置缺这一节时补默认值", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-proactive-settings-"));
    try {
      const store = new SettingsStore(home);
      const saved = store.patch(store.get().revision, { general: { proactive: { enabled: false, intervalMinutes: 120, dailyLimit: 5, quietStart: "23:00", quietEnd: "07:30" } } })!;
      expect(saved.settings.general.proactive).toEqual({ enabled: false, intervalMinutes: 120, dailyLimit: 5, quietStart: "23:00", quietEnd: "07:30" });
      const reread = new SettingsStore(home);
      expect(reread.settings.general.proactive).toEqual({ enabled: false, intervalMinutes: 120, dailyLimit: 5, quietStart: "23:00", quietEnd: "07:30" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("旧设置里的 times 读的时候丢掉，用默认间隔", () => {
    const legacy = { enabled: true, times: ["09:00", "15:00"], quietStart: "22:00", quietEnd: "08:00" };
    const settings = proactiveSettings({ proactive: legacy as unknown as ProactiveSettings });
    expect(settings).toEqual({ enabled: true, intervalMinutes: 60, dailyLimit: 3, quietStart: "22:00", quietEnd: "08:00" });
  });

  it("间隔和每天上限只认可选值，写错直接报错", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const revision = hob.runtime.settings.get().revision;
      expect(() => hob.runtime.settings.patch(revision, { general: { proactive: { enabled: true, intervalMinutes: 45, dailyLimit: 3, quietStart: "22:00", quietEnd: "08:00" } } })).toThrow(/30、60、120、240/);
      expect(() => hob.runtime.settings.patch(revision, { general: { proactive: { enabled: true, intervalMinutes: 60, dailyLimit: 4, quietStart: "22:00", quietEnd: "08:00" } } })).toThrow(/每天最多主动联系/);
      expect(() => hob.runtime.settings.patch(revision, { general: { proactive: { enabled: true, intervalMinutes: 60, dailyLimit: 3, quietStart: "晚上", quietEnd: "08:00" } } })).toThrow(/安静时段的开始时间/);
    } finally {
      hob.close();
    }
  });

  it("跟进只认助手自己设的单次定时", () => {
    expect(isFollowUpRoutine({ once: true, instructionBy: "hob" })).toBe(true);
    expect(isFollowUpRoutine({ once: true, instructionBy: "user" })).toBe(false);
    expect(isFollowUpRoutine({ once: false, instructionBy: "hob" })).toBe(false);
    expect(isFollowUpRoutine({ instructionBy: "hob" })).toBe(false);
  });
});

describe("主动看一眼：事实清单", () => {
  it("待办、等你确认、受阻任务、今明两天的定时和追问、检查命中都收得到，并带所在对话", async () => {
    setNow("2026-11-27T01:30:00Z"); // 上海 09:30
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date();
      const store = hob.runtime.store;
      const base = store.assistant("hob")!;
      store.saveAssistant({ ...base, id: "tutor", name: "课程助手", duty: "课程报名", primary: false });
      const group = hob.runtime.groups.create({ name: "家里维修", purpose: "维修协调", ownerId: "hob", members: ["hob"] });

      writeTodosAt(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }], now);
      writeTodosAt(groupTodosPath(hob.home, group.id), [{ text: "等师傅回电", status: "doing" }], now);
      store.saveApproval(approval({ groupId: group.id, title: "确认是否更换整机", createdAt: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString() }));
      store.saveJob(job({ endedAt: new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString() }));
      store.saveJob(job({ id: "t-wait", title: "核对材料", status: "waiting", endedAt: undefined, startedAt: new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString() }));

      const followUp = hob.runtime.routines.create({ assistantId: "hob", name: "周四面签", instruction: "问一句结果", schedules: ["2026-11-27T18:00"], once: true, instructionBy: "hob" });
      hob.runtime.routines.create({ assistantId: "hob", name: "月底对账", instruction: "核对账单", schedules: ["2026-11-28T09:00"], once: true, instructionBy: "user" });
      const watched = hob.runtime.routines.create({ assistantId: "hob", name: "价格监测", instruction: "看价格", schedules: ["0 9 * * *"] });
      store.saveRoutine({ ...watched, checks: { total: 1, hits: 1, history: [{ at: new Date(now.getTime() - 30 * 60 * 1000).toISOString(), outcome: "hit", tools: [] }] } });

      const facts = new ProactiveService(hob.runtime).collectFacts(now, new Date(now.getTime() - 60 * 60 * 1000).toISOString());
      const all = facts.map((fact) => `${fact.where}：${fact.body}（${fact.label}）`).join("\n");
      expect(all).toContain("你的单聊：确认报名材料（还没开始，半天以内没动）");
      expect(all).toContain("群「家里维修」：等师傅回电（做到一半，半天以内没动）");
      expect(all).toContain("群「家里维修」：等你答复「确认是否更换整机」（等你确认，已等一天）");
      expect(all).toContain("任务「核对材料」在等你回复（在等你回复，等了不到半天）");
      expect(all).toContain("任务「整理报价」（失败——缺少材料，用户还没看到）");
      expect(all).toContain("你的单聊：周四面签（跟进）（今天 18:00 到点）");
      expect(all).toContain("你的单聊：月底对账（定时）（明天 09:00 到点）");
      expect(all).toContain("定时「价格监测」检查到新内容（30 分钟前命中）");
      expect(followUp.id).toBeTruthy();
      expect(facts.length).toBeGreaterThanOrEqual(8);
    } finally {
      hob.close();
    }
  });

  it("助手问过用户、超过半天没回才列出来", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date();
      hob.faux.setResponses([text("需要我先帮你占位吗？")]);
      await hob.runtime.router.send("hob", { text: "帮我看看课程报名" });
      await hob.runtime.router.waitIdle("hob");
      const fresh = new ProactiveService(hob.runtime).collectFacts(now);
      expect(fresh.map((fact) => fact.body).join("\n")).not.toContain("还没回");

      const later = new Date(now.getTime() + 13 * 60 * 60 * 1000);
      const facts = new ProactiveService(hob.runtime).collectFacts(later);
      expect(facts.map((fact) => fact.body).join("\n")).toContain("需要我先帮你占位吗？");
    } finally {
      hob.close();
    }
  });
});

describe("主动看一眼：什么时候不打扰", () => {
  it("清单是空的就不调用模型，也不写对话", async () => {
    setNow("2026-11-27T01:30:00Z"); // 上海 09:30
    const hob = makeHob({}, { memory: "off" });
    try {
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      const before = hob.runtime.router.items("hob").items.length;
      await hob.runtime.proactive.look();
      expect(event).not.toHaveBeenCalled();
      expect(hob.runtime.router.items("hob").items.length).toBe(before);
      expect(hob.runtime.proactive.state().lastLookAt).toBeTruthy();
    } finally {
      hob.close();
    }
  });

  it("有事实就作为事件送进主助手；没变的不再列，变了才再列并写明上次的样子", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      writeTodosAt(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }], new Date());
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(1);
      expect(event.mock.calls[0]![0]).toBe("hob");
      expect(event.mock.calls[0]![1]).toContain("主动看一眼：");
      expect(event.mock.calls[0]![1]).toContain("确认报名材料（还没开始，半天以内没动）");

      // 同一件事、等待时长 5 小时变 6 小时：同一档，不算变
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(1);
      setNow("2026-11-27T07:30:00Z");
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(1);

      // 跨过一天：变了，带上上次的样子
      setNow("2026-11-28T07:30:00Z");
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(2);
      expect(event.mock.calls[1]![1]).toContain("上次提到时：还没开始，半天以内没动");
      expect(event.mock.calls[1]![1]).toContain("现在：还没开始，一天没动");

      // 状态变了：再列，照样写明上次的样子
      writeTodosAt(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "doing" }], new Date());
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(3);
      expect(event.mock.calls[2]![1]).toContain("上次提到时：还没开始，一天没动");
      expect(event.mock.calls[2]![1]).toContain("现在：做到一半，半天以内没动");
    } finally {
      hob.close();
    }
  });

  it("条目不在时把记录删掉", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }]);
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      await hob.runtime.proactive.look();
      expect(Object.keys(hob.runtime.proactive.state().items)).toHaveLength(1);

      writeTodos(assistantTodosPath(hob.home, "hob"), []);
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(1);
      expect(hob.runtime.proactive.state().items).toEqual({});
    } finally {
      hob.close();
    }
  });

  it("关掉开关就不跑", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      const revision = hob.runtime.settings.get().revision;
      hob.runtime.settings.patch(revision, { general: { proactive: { enabled: false, intervalMinutes: 60, dailyLimit: 3, quietStart: "22:00", quietEnd: "08:00" } } });
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }]);
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      await hob.runtime.proactive.look();
      expect(event).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });
});

describe("忙时跳过和每天上限", () => {
  function outcome(overrides: Partial<TurnOutcome> = {}): TurnOutcome {
    return { text: "说一句", workDone: true, dispatched: false, silent: false, userInitiated: false, bypassBusy: false, delegation: false, ...overrides };
  }

  /** 不真的开模型，直接把这一轮的结果告诉主动看一眼。 */
  function spyEvent(hob: TestHob, result: TurnOutcome | undefined) {
    return vi.spyOn(hob.runtime.router, "event").mockImplementation(async (_assistantId, _text, _details, _place, onOutcome) => {
      if (result) onOutcome?.(result);
      return true;
    });
  }

  it("用户最近 15 分钟里说过话：这一轮跳过，条目也不记成说过，下一轮照样列出", async () => {
    setNow("2026-11-27T01:30:00Z"); // 上海 09:30
    const hob = makeHob({}, { memory: "off" });
    try {
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }]);
      hob.faux.setResponses([text("在的")]);
      await hob.runtime.router.send("hob", { text: "帮我看一眼" });
      await hob.runtime.router.waitIdle("hob");
      // 一轮结束后待办会被释放，所以发完消息再写入事实
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }]);
      const event = spyEvent(hob, outcome());

      await hob.runtime.proactive.look();
      expect(event).not.toHaveBeenCalled();
      expect(hob.runtime.proactive.state().items).toEqual({});

      setNow("2026-11-27T01:46:00Z"); // 过了 15 分钟
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(1);
      expect(event.mock.calls[0]![1]).toContain("确认报名材料");
    } finally {
      hob.close();
    }
  });

  it("真的说出了话才算一次，NO_REPLY 不算（走真实事件那一轮）", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }]);
      hob.faux.setResponses([text("报名材料还在等你确认。")]);
      await hob.runtime.proactive.look();
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.proactive.state().spoken).toEqual({ date: "2026-11-27", count: 1 });

      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }, { text: "整理发票", status: "todo" }]);
      hob.faux.setResponses([text("NO_REPLY")]);
      await hob.runtime.proactive.look();
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.proactive.state().spoken).toEqual({ date: "2026-11-27", count: 1 });
    } finally {
      hob.close();
    }
  });

  it("助手转进群里的交接不算用户自己在说话", () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "论文投稿", purpose: "排版和投稿跟进", ownerId: "hob", members: ["hob"] });
      hob.runtime.groups.handOver(group.id, "排版确认", "hob", { text: "先核对作者顺序，再交排版稿。", files: [] });
      expect(hob.runtime.proactive.isBusy()).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("用户刚在另一个助手的对话里说过话，也算在忙；和助手的顺序无关", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      const store = hob.runtime.store;
      store.saveAssistant({ ...store.assistant("hob")!, id: "other", name: "园艺助手", primary: false, pinned: false });
      // 主助手那边的话是一小时前说的，最近 15 分钟只在另一个助手那里说过
      setNow("2026-11-27T00:30:00Z");
      hob.faux.setResponses([text("好")]);
      await hob.runtime.router.send("hob", { text: "早" });
      await hob.runtime.router.waitIdle("hob");
      setNow("2026-11-27T01:25:00Z");
      hob.faux.setResponses([text("好")]);
      await hob.runtime.router.send("other", { text: "这周的浇水排期排好了吗" });
      await hob.runtime.router.waitIdle("other");
      setNow("2026-11-27T01:30:00Z");
      expect(hob.runtime.proactive.isBusy()).toBe(true);
      setNow("2026-11-27T01:45:00Z");
      expect(hob.runtime.proactive.isBusy()).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("回了 NO_REPLY 的一轮不占上限", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      const event = spyEvent(hob, outcome({ text: undefined, silent: true }));
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }]);
      await hob.runtime.proactive.look();
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }, { text: "整理发票", status: "todo" }]);
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(2);
      expect(hob.runtime.proactive.state().spoken).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("到了每天上限：当天剩下的轮次不调用模型；第二天重新算", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off", settings: { general: { proactive: { enabled: true, intervalMinutes: 60, dailyLimit: 2, quietStart: "22:00", quietEnd: "08:00" } } } });
    try {
      const event = spyEvent(hob, outcome());
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }]);
      await hob.runtime.proactive.look();
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }, { text: "整理发票", status: "todo" }]);
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(2);
      expect(hob.runtime.proactive.state().spoken).toEqual({ date: "2026-11-27", count: 2 });

      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }, { text: "整理发票", status: "todo" }, { text: "预约体检", status: "todo" }]);
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(2);
      // 跳过的一轮连收集都没做：新条目没记成说过
      expect(Object.keys(hob.runtime.proactive.state().items).some((key) => key.endsWith("预约体检"))).toBe(false);

      setNow("2026-11-28T01:30:00Z");
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(3);
      expect(hob.runtime.proactive.state().spoken).toEqual({ date: "2026-11-28", count: 1 });
    } finally {
      hob.close();
    }
  });

  it("每天上限写 0 就是不限", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off", settings: { general: { proactive: { enabled: true, intervalMinutes: 60, dailyLimit: 0, quietStart: "22:00", quietEnd: "08:00" } } } });
    try {
      const event = spyEvent(hob, outcome());
      for (const count of [1, 2, 3]) {
        writeTodos(assistantTodosPath(hob.home, "hob"), Array.from({ length: count }, (_, index) => ({ text: `待办${index + 1}`, status: "todo" as const })));
        await hob.runtime.proactive.look();
      }
      expect(event).toHaveBeenCalledTimes(3);
      expect(hob.runtime.proactive.state().spoken).toEqual({ date: "2026-11-27", count: 3 });
    } finally {
      hob.close();
    }
  });
});

describe("说过的，变了才再列", () => {
  it("等确认的卡片从半天跨到一天：再列，带上上次的样子", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date();
      hob.runtime.store.saveApproval(approval({ createdAt: new Date(now.getTime() - 13 * 60 * 60 * 1000).toISOString() }));
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(1);
      expect(event.mock.calls[0]![1]).toContain("（等你确认，已等半天）");

      setNow("2026-11-27T13:00:00Z"); // 又过了 12 小时：跨过一天
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(2);
      expect(event.mock.calls[1]![1]).toContain("上次提到时：等你确认，已等半天");
      expect(event.mock.calls[1]![1]).toContain("现在：等你确认，已等一天");
    } finally {
      hob.close();
    }
  });

  it("任务从受阻变成失败：再列，写明上次是受阻", async () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date();
      const endedAt = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
      hob.runtime.store.saveJob(job({ status: "stuck", statusReason: undefined, endedAt }));
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      await hob.runtime.proactive.look();
      expect(event.mock.calls[0]![1]).toContain("（受阻，用户还没看到）");

      hob.runtime.store.saveJob(job({ status: "failed", statusReason: "接口一直报错", endedAt }));
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(2);
      expect(event.mock.calls[1]![1]).toContain("上次提到时：受阻，用户还没看到");
      expect(event.mock.calls[1]![1]).toContain("现在：失败——接口一直报错，用户还没看到");
    } finally {
      hob.close();
    }
  });
  it("定时的日期从明天变成今天：再列，带上上次的样子", async () => {
    setNow("2026-11-27T01:30:00Z"); // 上海 09:30
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.runtime.routines.create({ assistantId: "hob", name: "提交保修单", instruction: "记得交", schedules: ["2026-11-28T18:00"], once: true, instructionBy: "user" });
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      await hob.runtime.proactive.look();
      expect(event.mock.calls[0]![1]).toContain("（明天 18:00 到点）");

      setNow("2026-11-28T01:30:00Z"); // 到了那一天
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(2);
      expect(event.mock.calls[1]![1]).toContain("上次提到时：明天 18:00 到点");
      expect(event.mock.calls[1]![1]).toContain("现在：今天 18:00 到点");
    } finally {
      hob.close();
    }
  });

  it("旧文件里只有按天记的 seen：当作还没列过", () => {
    setNow("2026-11-27T01:30:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      writeFileSync(join(hob.home, "system", "proactive.json"), JSON.stringify({ lastLookAt: "2026-11-27T01:00:00.000Z", seen: { "todo:hob:main:确认报名材料": "2026-11-27" }, deferred: [] }));
      const state = hob.runtime.proactive.state();
      expect(state.items).toEqual({});
      expect(state.lastLookAt).toBe("2026-11-27T01:00:00.000Z");
    } finally {
      hob.close();
    }
  });
});

describe("主动看的间隔调度", () => {  it("间隔换成整点对齐的 cron", () => {
    expect(intervalCron(30)).toBe("*/30 * * * *");
    expect(intervalCron(60)).toBe("0 */1 * * *");
    expect(intervalCron(120)).toBe("0 */2 * * *");
    expect(intervalCron(240)).toBe("0 */4 * * *");
  });

  it("按间隔排在整点或半点，换间隔后重新排", () => {
    setNow("2026-11-27T01:10:00Z"); // 上海 09:10
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.runtime.proactive.reload();
      expect(hob.runtime.proactive.nextLookAt()?.toISOString()).toBe("2026-11-27T02:00:00.000Z"); // 上海 10:00

      const revision = hob.runtime.settings.get().revision;
      hob.runtime.settings.patch(revision, { general: { proactive: { enabled: true, intervalMinutes: 30, dailyLimit: 3, quietStart: "22:00", quietEnd: "08:00" } } });
      hob.runtime.proactive.reload();
      expect(hob.runtime.proactive.nextLookAt()?.toISOString()).toBe("2026-11-27T01:30:00.000Z"); // 上海 09:30
    } finally {
      hob.close();
    }
  });

  it("关掉开关就没有排好的轮次", () => {
    setNow("2026-11-27T01:10:00Z");
    const hob = makeHob({}, { memory: "off" });
    try {
      const revision = hob.runtime.settings.get().revision;
      hob.runtime.settings.patch(revision, { general: { proactive: { enabled: false, intervalMinutes: 60, dailyLimit: 3, quietStart: "22:00", quietEnd: "08:00" } } });
      hob.runtime.proactive.reload();
      expect(hob.runtime.proactive.nextLookAt()).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});

describe("安静时段推迟", () => {
  it("助手自己设的跟进在安静时段到点：先记下，结束时再送，重启后照样补送", async () => {
    setNow("2026-11-27T14:30:00Z"); // 上海 22:30
    const hob = makeHob({}, { memory: "off" });
    try {
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      const routine = hob.runtime.routines.create({ assistantId: "hob", name: "周四面签", instruction: "问一句结果", schedules: ["0 9 * * *"], once: true, instructionBy: "hob" });
      await hob.runtime.routines.fire(routine.id);
      expect(event).not.toHaveBeenCalled();
      expect(hob.runtime.store.routine(routine.id)).toMatchObject({ active: true });
      const deferred = hob.runtime.proactive.state().deferred;
      expect(deferred).toHaveLength(1);
      expect(deferred[0]).toMatchObject({ kind: "routine", routineId: routine.id, dueAt: "2026-11-28T00:00:00.000Z" });

      // 重启：新的服务从文件里读出来，安静时段结束后补送
      const restarted = new ProactiveService(hob.runtime);
      setNow("2026-11-28T00:00:01Z"); // 上海 08:00:01
      await restarted.releaseDeferred();
      expect(event).toHaveBeenCalledTimes(1);
      expect(hob.runtime.store.routine(routine.id)).toMatchObject({ active: false, stopReason: "hit" });
      expect(hob.runtime.proactive.state().deferred).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("用户自己设的定时不推迟", async () => {
    setNow("2026-11-27T14:30:00Z"); // 上海 22:30
    const hob = makeHob({}, { memory: "off" });
    try {
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      const routine = hob.runtime.routines.create({ assistantId: "hob", name: "交房租", instruction: "提醒我交房租", schedules: ["0 9 * * *"], once: true, instructionBy: "user" });
      await hob.runtime.routines.fire(routine.id);
      expect(event).toHaveBeenCalledTimes(1);
      expect(hob.runtime.proactive.state().deferred).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("安静时段里的轮次直接跳过，不推迟也不补送；结束后的第一轮再列", async () => {
    setNow("2026-11-27T14:30:00Z"); // 上海 22:30
    const hob = makeHob({}, { memory: "off" });
    try {
      writeTodos(assistantTodosPath(hob.home, "hob"), [{ text: "确认报名材料", status: "todo" }]);
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      await hob.runtime.proactive.look();
      expect(event).not.toHaveBeenCalled();
      expect(hob.runtime.proactive.state().deferred).toEqual([]);

      // 安静时段结束后的第一轮自然把事列出来
      setNow("2026-11-28T00:00:01Z"); // 上海 08:00:01
      await hob.runtime.proactive.look();
      expect(event).toHaveBeenCalledTimes(1);
      expect(event.mock.calls[0]![1]).toContain("确认报名材料");
    } finally {
      hob.close();
    }
  });
});
