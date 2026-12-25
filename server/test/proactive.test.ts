import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import type { Approval, Job } from "../../shared/types.ts";
import type { TurnOutcome } from "../src/router.ts";
import { DEFAULT_PROACTIVE, isFollowUpRoutine, proactiveSettings } from "../../shared/proactive.ts";
import { assistantTodos } from "../src/config.ts";
import { writeTodos } from "../src/todos.ts";
import { ProactiveService, intervalCron } from "../src/proactive.ts";
import { defaultSettings, SettingsStore } from "../src/settings.ts";
import { makeHob, call, text, type TestHob } from "./helpers.ts";
import { writeFileSync } from "./stored-files.ts";

const NOW = "2026-11-27T01:30:00.000Z";
const result = (overrides: Partial<TurnOutcome> = {}): TurnOutcome => ({ workDone: true, dispatched: false, silent: true, userInitiated: false, externalDriven: false, bypassBusy: false, delegation: false, ...overrides });
function approval(overrides: Partial<Approval> = {}): Approval {
  return { id: "q-1", assistantId: "hob", title: "确认课程材料", options: [{ key: "A", label: "确认" }], status: "pending", source: "router", createdAt: NOW, ...overrides };
}
export function proactiveJob(overrides: Partial<Job> = {}): Job {
  return { id: "t-1", assistantId: "hob", title: "整理观测资料", instruction: "整理观测资料", origin: "proactive", status: "done", createdAt: NOW, startedAt: NOW, endedAt: NOW, stats: { reads: 0, commands: 0, edits: 0 }, activity: [], ...overrides };
}
function spyEvent(hob: TestHob, outcome = result()) {
  const deliveredTexts: string[] = [];
  const event = vi.spyOn(hob.runtime.router, "event").mockImplementation(async (_id, prefix, details, _place, done) => {
    const body = details?.proactiveFacts ? hob.runtime.proactive.prepareLook(details.proactiveFacts, new Date(), prefix) : prefix;
    if (body === undefined) return false;
    deliveredTexts.push(body);
    done?.(outcome); return true;
  });
  return Object.assign(event, { deliveredTexts });
}
let hob: TestHob;
/** 待确认的提醒变了不会自己触发看一眼：让用户在主对话里说过一句，再过了忙的那一阵。 */
async function talked() {
  vi.setSystemTime(Date.now() + 60_000);
  await hob.runtime.router.addItem("hob", { kind: "user", text: "课程的事帮我记着" });
  vi.setSystemTime(Date.now() + 16 * 60_000);
}
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); hob = makeHob({}, { memory: "off" }); });
afterEach(() => { hob.close(); vi.useRealTimers(); });
const settings = (patch: Record<string, unknown>) => hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { proactive: { ...DEFAULT_PROACTIVE, ...patch } } });

describe("主动联系设置和调度", () => {
  it("默认每天主动做两件；旧设置补默认；合法值能持久化", () => {
    expect(defaultSettings("Asia/Shanghai").general.proactive).toEqual(DEFAULT_PROACTIVE);
    expect(proactiveSettings({})).toEqual(DEFAULT_PROACTIVE);
    for (const actionLimit of [0, 1, 2, 4]) {
      settings({ actionLimit });
      expect(new SettingsStore(hob.home).settings.general.proactive?.actionLimit).toBe(actionLimit);
    }
    expect(() => settings({ actionLimit: 3 })).toThrow(/0、1、2 或 4/);
    expect(() => settings({ intervalMinutes: 45 })).toThrow(/30、60、120、240/);
    expect(() => settings({ dailyLimit: 4 })).toThrow(/每天最多主动联系/);
    expect(() => settings({ quietStart: "晚上" })).toThrow(/安静时段/);
  });
  const minutes = (value: number) => new Date(Date.parse(NOW) + value * 60_000).toISOString();
  const nextLook = () => hob.runtime.proactive.nextLookAt()?.toISOString();

  it("启动排在几分钟后；间隔和开关没变不重排；重启照原来的时刻；关掉就不排", () => {
    hob.runtime.proactive.random = () => 0.5;
    hob.runtime.proactive.reload();
    expect(nextLook()).toBe(minutes(12.5));
    hob.runtime.proactive.random = () => 0;
    settings({ dailyLimit: 5 }); hob.runtime.proactive.reload();
    expect(nextLook()).toBe(minutes(12.5));
    const restarted = new ProactiveService(hob.runtime);
    restarted.reload();
    expect(restarted.nextLookAt()?.toISOString()).toBe(minutes(12.5));
    restarted.stop();
    settings({ intervalMinutes: 30 }); hob.runtime.proactive.reload();
    expect(nextLook()).toBe(minutes(30 * 0.7));
    settings({ enabled: false }); hob.runtime.proactive.reload();
    expect(nextLook()).toBeUndefined();
  });

  it("用户说完话以后再看：刚看过不久只往后推，转交进来的不算", async () => {
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    writeFileSync(join(hob.home, "system/proactive.json"), JSON.stringify({ items: {}, deferred: [], nextLookAt: minutes(300) }));
    hob.runtime.proactive.random = () => 0;
    hob.runtime.proactive.start();
    await hob.runtime.router.addItem("hob", { kind: "user", text: "交接资料", from: { assistantId: "helper", name: "资料助手", delegationId: "d-1" } });
    expect(nextLook()).toBe(minutes(300));
    await hob.runtime.router.addItem("hob", { kind: "user", text: "周末想去爬山" });
    expect(nextLook()).toBe(minutes(15));
    // 半个间隔以内刚看过：不往前拉
    writeFileSync(join(hob.home, "system/proactive.json"), JSON.stringify({ items: {}, deferred: [], lastLookAt: NOW }));
    hob.runtime.proactive.random = () => 1;
    await hob.runtime.router.addItem("hob", { kind: "user", text: "再查下天气" });
    expect(nextLook()).toBe(minutes(40));
    hob.runtime.proactive.random = () => 0;
    await hob.runtime.router.addItem("hob", { kind: "user", text: "还有路线" });
    expect(nextLook()).toBe(minutes(40));
    hob.runtime.proactive.stop();
  });

  it("一个月里看一眼的时刻分散，不落在安静时段", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    let seed = 1;
    hob.runtime.proactive.random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    const times: Date[] = [];
    vi.spyOn(hob.runtime.proactive, "look").mockImplementation(async (now) => { times.push(now!); });
    hob.runtime.proactive.start();
    await vi.advanceTimersByTimeAsync(30 * 24 * 60 * 60_000);
    hob.runtime.proactive.stop();
    expect(times.length).toBeGreaterThan(300);
    expect(times.filter((at) => hob.runtime.proactive.isQuiet(at))).toEqual([]);
    const perMinute = new Map<number, number>();
    for (const at of times) perMinute.set(at.getMinutes(), (perMinute.get(at.getMinutes()) ?? 0) + 1);
    expect(Math.max(...perMinute.values()) / times.length).toBeLessThan(0.1);
  });
  it("旧 seen 记录不冒充成功列过", () => {
    writeFileSync(join(hob.home, "system/proactive.json"), JSON.stringify({ seen: { old: NOW }, deferred: [] }));
    expect(hob.runtime.proactive.state().items).toEqual({});
  });
});

describe("事实输入", () => {
  it("反馈只列一次，新一轮别的事实不夹带旧反馈", async () => {
    hob.runtime.feed.addActionResult({ jobId: "t-1", round: 0, assistantId: "hob", at: NOW, text: "整理了星图对比清单", itemId: "a-1" });
    const post = hob.runtime.feed.posts()[0]!;
    hob.runtime.feed.setReaction(post.id, "useful");
    const bodies: string[] = [];
    vi.spyOn(hob.runtime.router, "event").mockImplementation(async (_id, prefix, details, _place, done) => {
      bodies.push(hob.runtime.proactive.prepareLook(details!.proactiveFacts!, new Date(), prefix)!);
      done?.(result()); return true;
    });
    await hob.runtime.proactive.look();
    expect(bodies[0]?.match(/整理了星图对比清单/g)).toHaveLength(1);
    hob.runtime.store.saveApproval(approval());
    await talked();
    await hob.runtime.proactive.look();
    expect(bodies[1]).not.toContain("整理了星图对比清单");
  });

  it("投递前事实全部失效就不调用模型，且不会锁住下一拍", async () => {
    hob.runtime.store.saveApproval(approval());
    const ready = vi.spyOn(hob.runtime.router, "event").mockImplementation(async (_id, prefix, details, _place, done) => {
      hob.runtime.store.saveApproval(approval({ status: "expired" }));
      ready.mockRestore();
      return hob.runtime.router.event("hob", prefix, details, undefined, done);
    });
    hob.faux.setResponses([text("不该运行")]);
    await talked();
    await hob.runtime.proactive.look(); await hob.runtime.router.waitIdle("hob");
    expect(hob.runtime.router.allItems("hob").some((item) => item.kind === "assistant")).toBe(false);
    expect(hob.runtime.proactive.prepareLook(["approval:q-1"])).toBeUndefined();
    hob.runtime.store.saveApproval(approval({ id: "q-2" }));
    hob.faux.setResponses([text("有效事实")]);
    await hob.runtime.proactive.look(); await hob.runtime.router.waitIdle("hob");
    expect(hob.runtime.router.allItems("hob").some((item) => item.kind === "assistant" && item.text === "有效事实")).toBe(true);
  });

  it("检查交给助手处理期间不重复列，失败后再列", async () => {
    const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    const routine = hob.runtime.routines.create({ assistantId: "hob", name: "材料检查", instruction: "核对新材料", schedules: ["0 9 * * *"], check: { script: "echo 新材料", then: "job" } });
    await hob.runtime.routines.runNow(routine.id);
    expect(hob.runtime.proactive.collectFacts().filter((fact) => fact.group === "checks")).toEqual([]);
    expect(hob.runtime.store.routine(routine.id)?.checks?.history?.[0]?.delivered).toBe(false);
    event.mock.calls[0]?.[4]?.(result({ error: "模型失败" }));
    expect(hob.runtime.proactive.collectFacts().filter((fact) => fact.group === "checks")).toHaveLength(1);
  });
  it("群检查收到回执后仍等整轮结束才记送达", async () => {
    const group = hob.runtime.groups.create({ name: "材料核对", purpose: "协作核对", ownerId: "hob", members: ["hob"] });
    let finish!: () => void;
    const turn = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(hob.runtime.groups, "deliverEvent").mockImplementation(async (_gid, _aid, _text, _trigger, options) => {
      if (typeof options === "object") options.onDelivered?.();
      await turn;
    });
    const routine = hob.runtime.routines.create({ assistantId: "hob", groupId: group.id, name: "群材料检查", instruction: "核对材料", schedules: ["0 9 * * *"], check: { script: "echo 新材料", then: "job" } });
    await hob.runtime.routines.runNow(routine.id);
    expect(hob.runtime.store.routine(routine.id)?.checks?.history?.[0]?.delivered).toBe(false);
    expect(hob.runtime.proactive.collectFacts().filter((fact) => fact.group === "checks")).toEqual([]);
    finish(); await turn; await Promise.resolve(); await Promise.resolve();
    expect(hob.runtime.store.routine(routine.id)?.checks?.history?.[0]?.delivered).toBe(true);
  });

  it("排除助手自己的待办，无论正在做还是久未更新", () => {
    writeTodos(assistantTodos(hob.home, "hob"), [{ text: "查资料", status: "doing" }, { text: "整理结果", status: "todo" }]);
    expect(hob.runtime.proactive.collectFacts(new Date("2026-12-01T01:30:00Z"))).toEqual([]);
  });
  it("已送达且已读的检查命中不列；未读或投递失败保留", async () => {
    const routine = hob.runtime.routines.create({ assistantId: "hob", name: "水位检查", instruction: "看水位", schedules: ["0 9 * * *"] });
    const at = "2026-11-27T00:30:00.000Z";
    const save = (delivered?: boolean) => hob.runtime.store.saveRoutine({ ...routine, checks: { total: 1, hits: 1, history: [{ at, outcome: "hit", tools: [], delivered }] } });
    save(true);
    await hob.runtime.router.addItem("hob", { kind: "note", icon: "routine", text: "检查到新内容", routineId: routine.id });
    expect(hob.runtime.proactive.collectFacts().some((fact) => fact.group === "checks")).toBe(true);
    hob.runtime.store.saveState("hob", { readAt: NOW });
    expect(hob.runtime.proactive.collectFacts().some((fact) => fact.group === "checks")).toBe(false);
    save(false);
    expect(hob.runtime.proactive.collectFacts().some((fact) => fact.group === "checks")).toBe(true);
  });
  it("卡片已答和表单提交都算回复，不再追问，也算最近在忙", async () => {
    await hob.runtime.router.addItem("hob", { kind: "assistant", text: "用蓝色封面吗？" });
    vi.setSystemTime(new Date("2026-11-28T01:30:00Z"));
    expect(hob.runtime.proactive.collectFacts().some((fact) => fact.group === "asked")).toBe(true);
    hob.runtime.store.saveApproval(approval({ status: "answered", answeredAt: new Date().toISOString(), chosen: "A" }));
    expect(hob.runtime.proactive.collectFacts().some((fact) => fact.group === "asked")).toBe(false);
    expect(hob.runtime.proactive.isBusy()).toBe(true);
    hob.runtime.store.saveApproval(approval({ status: "expired" }));
    hob.runtime.store.saveCard({ id: "c-form", owner: { type: "assistant", assistantId: "hob" }, card: { elements: [] }, status: "done", createdAt: NOW, updatedAt: new Date().toISOString(), result: { action: {} } });
    expect(hob.runtime.proactive.collectFacts().some((fact) => fact.group === "asked")).toBe(false);
    expect(hob.runtime.proactive.isBusy()).toBe(true);
  });
  it("事实带 ID；排队后卡片已答、任务已结束，投递前剔除", () => {
    hob.runtime.store.saveApproval(approval());
    hob.runtime.store.saveJob(proactiveJob({ status: "waiting", endedAt: undefined }));
    const keys = hob.runtime.proactive.collectFacts().map((fact) => fact.key);
    expect(hob.runtime.proactive.prepareLook(keys, new Date(), "额外的投递说明")).toContain("额外的投递说明");
    expect(hob.runtime.proactive.prepareLook(keys)).toContain("[approval:q-1]");
    expect(hob.runtime.proactive.prepareLook(keys)).toContain("[job-wait:t-1]");
    hob.runtime.store.saveApproval(approval({ status: "answered", answeredAt: NOW }));
    hob.runtime.store.saveJob(proactiveJob());
    expect(hob.runtime.proactive.prepareLook(keys)).toBeUndefined();
  });
  it("模型报错不丢事实；下一拍重试，成功后才去重", async () => {
    hob.runtime.store.saveApproval(approval());
    const event = spyEvent(hob, result({ error: "502" }));
    await talked();
    await hob.runtime.proactive.look();
    expect(hob.runtime.proactive.state().items).toEqual({});
    await hob.runtime.proactive.look();
    expect(event).toHaveBeenCalledTimes(2);
    event.mockRestore(); const successful = spyEvent(hob);
    await hob.runtime.proactive.look(); await hob.runtime.proactive.look();
    expect(successful).toHaveBeenCalledTimes(1);
    expect(hob.runtime.proactive.state().items["approval:q-1"]).toBeTruthy();
  });
  it("异步结果没回来前不重复排队，投递失败可重试", async () => {
    hob.runtime.store.saveApproval(approval());
    let finish: ((outcome: TurnOutcome) => void) | undefined;
    const event = vi.spyOn(hob.runtime.router, "event").mockImplementation(async (_id, _text, _details, _place, done) => { finish = done; return true; });
    await talked();
    await hob.runtime.proactive.look(); await hob.runtime.proactive.look();
    expect(event).toHaveBeenCalledTimes(1);
    finish?.(result({ error: "模型失败" }));
    event.mockResolvedValue(false);
    await hob.runtime.proactive.look(); await hob.runtime.proactive.look();
    expect(event).toHaveBeenCalledTimes(3);
  });
  it("没变不列、时间跨档带上次状态、已答记录清掉", async () => {
    hob.runtime.store.saveApproval(approval()); const event = spyEvent(hob);
    await talked();
    await hob.runtime.proactive.look(); await hob.runtime.proactive.look();
    expect(event).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-11-28T01:30:00Z"));
    await talked();
    await hob.runtime.proactive.look();
    expect(event.deliveredTexts[1]).toContain("上次提到时：等你确认，等了不到半天；现在：等你确认，已等一天");
    hob.runtime.store.saveApproval(approval({ status: "answered" }));
    await hob.runtime.proactive.look(); expect(hob.runtime.proactive.state().items).toEqual({});
  });
  it("受阻任务与临近定时仍列出，已读的任务排除", () => {
    hob.runtime.store.saveJob(proactiveJob({ status: "failed", statusReason: "材料缺失" }));
    hob.runtime.routines.create({ assistantId: "hob", name: "交材料", instruction: "提醒", schedules: ["2026-11-28T18:00"], once: true, instructionBy: "user" });
    expect(hob.runtime.proactive.collectFacts().map((fact) => fact.group)).toEqual(["blocked", "scheduled"]);
    hob.runtime.store.saveState("hob", { readAt: NOW });
    expect(hob.runtime.proactive.collectFacts().map((fact) => fact.group)).toEqual(["scheduled"]);
  });
});

describe("看一眼的材料", () => {
  it("先给别处最近聊的，主对话不放；看得到提醒的放最后，只有它们变了不看", async () => {
    const base = hob.runtime.store.assistant("hob")!;
    hob.runtime.store.saveAssistant({ ...base, id: "tutor", name: "课程助手", duty: "课程", primary: false, pinned: false });
    const event = spyEvent(hob);
    hob.runtime.store.saveApproval(approval());
    await hob.runtime.proactive.look();
    expect(event).not.toHaveBeenCalled();
    await hob.runtime.router.addItem("hob", { kind: "user", text: "主对话里的话" });
    await hob.runtime.router.addItem("tutor", { kind: "user", text: `下周想试试手冲${"豆".repeat(300)}` });
    hob.runtime.store.saveJob(proactiveJob({ status: "failed", statusReason: "材料缺失" }));
    vi.setSystemTime(new Date(Date.parse(NOW) + 16 * 60_000));
    await hob.runtime.proactive.look();
    const body = event.deliveredTexts[0]!;
    expect(body).toContain("最近聊的：\n### 课程助手 的单聊\n");
    expect(body).not.toContain("主对话里的话");
    expect(body).not.toContain("豆".repeat(241));
    expect(body.indexOf("最近聊的")).toBeLessThan(body.indexOf("受阻或失败"));
    expect(body.indexOf("受阻或失败")).toBeLessThan(body.indexOf("用户在 Hob 里已经看得到提醒的："));
    expect(body).toContain("一件最多 30 分钟");
    // 看完以后没有新话，提醒只是跨了时间档：不调模型
    vi.setSystemTime(new Date("2026-11-28T03:00:00Z"));
    await hob.runtime.proactive.look();
    expect(event).toHaveBeenCalledTimes(1);
  });
});

describe("主动做的额度与消息额度", () => {
  it("当天上限、跨天、同时一件以及并发预留", () => {
    const release = hob.runtime.proactive.reserveAction();
    expect(() => hob.runtime.proactive.reserveAction()).toThrow(/已经有一件/); release();
    hob.runtime.store.saveJob(proactiveJob({ status: "queued", startedAt: undefined }));
    expect(hob.runtime.proactive.actionUnavailable()).toContain("已经有一件");
    hob.runtime.store.saveJob(proactiveJob({ startedAt: undefined }));
    hob.runtime.proactive.actionStarted("t-1");
    hob.runtime.store.saveJob(proactiveJob({ id: "t-2", startedAt: undefined }));
    hob.runtime.proactive.actionStarted("t-2");
    expect(hob.runtime.proactive.actionUnavailable()).toContain("额度已用完");
    vi.setSystemTime(new Date("2026-11-28T01:30:00Z"));
    expect(hob.runtime.proactive.actionUnavailable()).toBeUndefined();
  });
  it("按任务去重能跨服务重建和日期切换保留", () => {
    hob.runtime.store.saveJob(proactiveJob({ startedAt: undefined }));
    hob.runtime.proactive.actionStarted("t-1");
    new ProactiveService(hob.runtime).actionStarted("t-1");
    expect(hob.runtime.proactive.state().actions?.count).toBe(1);
    hob.runtime.store.saveJob(proactiveJob());
    vi.setSystemTime(new Date("2026-11-28T01:30:00Z"));
    new ProactiveService(hob.runtime).actionStarted("t-1");
    expect(hob.runtime.proactive.state().actions?.date).toBe("2026-11-27");
    expect(hob.runtime.proactive.actionUnavailable()).toBeUndefined();
    hob.runtime.store.saveJob(proactiveJob({ id: "t-new", startedAt: undefined }));
    hob.runtime.proactive.actionStarted("t-new");
    expect(hob.runtime.proactive.state().actions).toMatchObject({ date: "2026-11-28", count: 1 });
  });

  it("关闭、安静时段、最近聊天都不开始；转交不当作用户聊天", async () => {
    settings({ actionLimit: 0 }); expect(() => hob.runtime.proactive.reserveAction()).toThrow(/关闭/);
    settings({}); vi.setSystemTime(new Date("2026-11-27T14:30:00Z"));
    expect(() => hob.runtime.proactive.reserveAction()).toThrow(/安静/);
    vi.setSystemTime(new Date(NOW));
    await hob.runtime.router.addItem("hob", { kind: "user", text: "交接资料", from: { assistantId: "helper", name: "资料助手", delegationId: "d-1" } });
    expect(hob.runtime.proactive.isBusy()).toBe(false);
    await hob.runtime.router.addItem("hob", { kind: "user", text: "帮我看材料" });
    expect(() => hob.runtime.proactive.reserveAction()).toThrow(/15 分钟/);
  });
  it("确实发话才计数，NO_REPLY 和派任务不占消息额度", async () => {
    hob.runtime.store.saveApproval(approval());
    hob.faux.setResponses([text("课程材料还在等确认。")]);
    await talked();
    await hob.runtime.proactive.look(); await hob.runtime.router.waitIdle("hob");
    expect(hob.runtime.proactive.state().spoken?.count).toBe(1);
    hob.runtime.store.saveApproval(approval({ id: "q-2" }));
    hob.faux.setResponses([text("NO_REPLY")]);
    await talked();
    await hob.runtime.proactive.look(); await hob.runtime.router.waitIdle("hob");
    expect(hob.runtime.proactive.state().spoken?.count).toBe(1);
  });
  it("消息额度用完仍可判断主动做，超额文字实时和刷新后都不展示", async () => {
    writeFileSync(join(hob.home, "system/proactive.json"), JSON.stringify({ items: {}, deferred: [], spoken: { date: "2026-11-27", count: 3 } }));
    hob.runtime.store.saveApproval(approval());
    hob.faux.setResponses([call("ask_user", { title: "额度外的问题", options: [{ label: "甲" }, { label: "乙" }] }), text("这句超额消息不应显示")]);
    await talked();
    await hob.runtime.proactive.look(); await hob.runtime.router.waitIdle("hob");
    expect(hob.runtime.router.allItems("hob").some((item) => item.kind === "assistant" && item.text.includes("超额消息"))).toBe(false);
    expect(hob.runtime.store.approvals()).toHaveLength(1);
    expect(hob.runtime.proactive.state().spoken?.count).toBe(3);
    expect(hob.runtime.proactive.actionUnavailable()).toBeUndefined();
  });

  it("没有事实也没有近期对话不调模型，开关关了也不调", async () => {
    const event = spyEvent(hob); await hob.runtime.proactive.look(); expect(event).not.toHaveBeenCalled();
    settings({ enabled: false }); hob.runtime.store.saveApproval(approval()); await hob.runtime.proactive.look(); expect(event).not.toHaveBeenCalled();
  });
});

describe("跟进与安静时段", () => {
  it("只有助手设的单次跟进推迟；重启后按时补送", async () => {
    expect(isFollowUpRoutine({ once: true, instructionBy: "hob" })).toBe(true);
    expect(isFollowUpRoutine({ once: true, instructionBy: "user" })).toBe(false);
    expect(isFollowUpRoutine({ instructionBy: "hob" })).toBe(false);
    vi.setSystemTime(new Date("2026-11-27T14:30:00Z"));
    const event = spyEvent(hob);
    const routine = hob.runtime.routines.create({ assistantId: "hob", name: "材料跟进", instruction: "问问准备情况", schedules: ["0 9 * * *"], once: true, instructionBy: "hob" });
    hob.runtime.proactive.random = () => 0.5;
    await hob.runtime.routines.fire(routine.id); expect(event).not.toHaveBeenCalled();
    // 安静时段 8 点结束（上海），推到之后 20～90 分钟里的一刻
    expect(hob.runtime.proactive.state().deferred[0]?.dueAt).toBe("2026-11-28T00:55:00.000Z");
    vi.setSystemTime(new Date("2026-11-28T00:55:01Z"));
    const restarted = new ProactiveService(hob.runtime); await restarted.releaseDeferred(); restarted.stop();
    expect(event).toHaveBeenCalledTimes(1); expect(hob.runtime.proactive.state().deferred).toEqual([]);
  });
  it("用户定时不推迟，主动看的轮次则跳过不补送", async () => {
    vi.setSystemTime(new Date("2026-11-27T14:30:00Z"));
    const event = spyEvent(hob);
    const routine = hob.runtime.routines.create({ assistantId: "hob", name: "交材料", instruction: "提醒", schedules: ["0 9 * * *"], once: true, instructionBy: "user" });
    await hob.runtime.routines.fire(routine.id); expect(event).toHaveBeenCalledTimes(1);
    hob.runtime.store.saveApproval(approval()); await hob.runtime.proactive.look(); expect(event).toHaveBeenCalledTimes(1);
    expect(hob.runtime.proactive.state().deferred).toEqual([]);
  });
});
