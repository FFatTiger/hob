import { describe, expect, it } from "vitest";
import type { AppSummary, Approval, AssistantSummary, GroupSummary, Job, Routine } from "../../shared/types.ts";
import { addModule, DEFAULT_HOME_LAYOUT, firstLine, hiddenModules, homeFeed, homeLayout, homeSuggestions, moveModule, nextToday, placeText, removeModule } from "../src/home.ts";

// 用本地时间造时间点：首页按当地时区算「今天」，测试也一样
const NOW = new Date(2026, 10, 2, 12, 0, 0);
const NOW_MS = NOW.getTime();
const clock = (hour: number, minute = 0) => new Date(2026, 10, 2, hour, minute, 0).getTime();
const iso = (hoursAgo: number) => new Date(NOW_MS - hoursAgo * 3600_000).toISOString();

function approval(id: string, extra: Partial<Approval> = {}): Approval {
  return { id, assistantId: "hob", title: id, options: [{ key: "A", label: "好" }], status: "pending", source: "router", createdAt: iso(1), ...extra };
}

function job(id: string, status: Job["status"], extra: Partial<Job> = {}): Job {
  return { id, assistantId: "hob", title: id, instruction: "", status, createdAt: iso(3), stats: { reads: 0, commands: 0, edits: 0 }, activity: [], ...extra };
}

function routine(id: string, schedule: string, extra: Partial<Routine> = {}): Routine {
  return { id, assistantId: "hob", name: id, instruction: "", schedules: [schedule], active: true, createdAt: iso(240), runs: [], ...extra };
}

function app(id: string, status: AppSummary["status"] = "running"): AppSummary {
  return { id, name: id, summary: "", assistantId: "hob", status, since: iso(2), autostart: true };
}

function feed(input: { approvals?: Approval[]; jobs?: Job[]; routines?: Routine[]; apps?: AppSummary[] }) {
  const index = <T extends { id: string }>(list: T[]) => Object.fromEntries(list.map((item) => [item.id, item]));
  return homeFeed({
    assistants: [],
    groups: [],
    jobs: index(input.jobs ?? []),
    approvals: index(input.approvals ?? []),
    routines: input.routines ?? [],
    query: "",
    apps: input.apps ?? [],
  }, NOW_MS);
}

describe("今天下一次什么时候跑", () => {
  it("每天的钟点还没到算今天，过了就不算", () => {
    expect(nextToday("0 20 * * *", NOW)).toBe(clock(20));
    expect(nextToday("0 9 * * *", NOW)).toBeNull();
  });

  it("每周、每月只在今天该跑的时候算", () => {
    const weekly = `0 13 * * ${NOW.getDay()}`;
    expect(nextToday(weekly, NOW)).toBe(clock(13));
    expect(nextToday(`0 13 * * ${(NOW.getDay() + 1) % 7}`, NOW)).toBeNull();
    const monthly = `0 13 ${NOW.getDate()} * *`;
    expect(nextToday(monthly, NOW)).toBe(clock(13));
    expect(nextToday(`0 13 ${NOW.getDate() + 1 > 28 ? 1 : NOW.getDate() + 1} * *`, NOW)).toBeNull();
  });

  it("具体时间点和每 N 分钟也能算出来", () => {
    expect(nextToday("2026-11-02T20:50", NOW)).toBe(clock(20, 50));
    expect(nextToday("2026-11-02T09:00", NOW)).toBeNull();
    expect(nextToday("2026-11-03T09:00", NOW)).toBeNull();
    expect(nextToday("*/10 * * * *", new Date(2026, 10, 2, 12, 3))).toBe(clock(12, 10));
  });

  it("算不出钟点的 cron 不猜", () => {
    expect(nextToday("0 9 * * 1,3", NOW)).toBeNull();
    expect(nextToday("0 9 1,15 * *", NOW)).toBeNull();
  });
});

describe("首页四块的取数", () => {
  it("等你处理只要还没答的、不是任务提问的，新的在前", () => {
    const result = feed({
      approvals: [
        approval("old", { createdAt: iso(4) }),
        approval("new", { createdAt: iso(1) }),
        approval("done", { status: "answered" }),
        approval("from-job", { source: "job", jobId: "t-1" }),
      ],
    });
    expect(result.asks.map((item) => item.id)).toEqual(["new", "old"]);
  });

  it("正在做只要在跑的（进行中、排队、等助手回复），结束的不算", () => {
    const result = feed({
      jobs: [
        job("running", "running", { startedAt: iso(1) }),
        job("queued", "queued", { createdAt: iso(2) }),
        job("waiting", "waiting", { startedAt: iso(0.5) }),
        job("done", "done", { endedAt: iso(0.2) }),
        job("stuck", "stuck", { endedAt: iso(0.2) }),
      ],
    });
    expect(result.live.map((item) => item.id)).toEqual(["waiting", "running", "queued"]);
  });

  it("今天只列今天做完的，按结束时间倒序，全部交给模块（大数字要的是总数）", () => {
    const done = Array.from({ length: 7 }, (_, i) => job(`t-${i}`, "done", { endedAt: iso(i + 1) }));
    const result = feed({ jobs: [...done, job("yesterday", "done", { endedAt: new Date(NOW_MS - 26 * 3600_000).toISOString() }), job("live", "running", { startedAt: iso(1) })] });
    expect(result.done.map((item) => item.id)).toEqual(done.map((item) => item.id));
  });

  it("今天还会跑的定时：只算启用的、今天还到得了点的，按钟点排", () => {
    const result = feed({
      routines: [
        routine("late", "0 20 * * *"),
        routine("soon", `0 13 * * ${NOW.getDay()}`),
        routine("past", "0 9 * * *"),
        routine("paused", "0 16 * * *", { active: false }),
        routine("weird", "0 9 * * 1,3"),
      ],
    });
    expect(result.routines.map((item) => [item.routine.id, new Date(item.at).getHours()])).toEqual([["soon", 13], ["late", 20]]);
  });

  it("应用只要在跑的，停下的和出错的都不上首页", () => {
    const result = feed({ apps: [app("work"), app("off", "stopped"), app("broken", "failed")] });
    expect(result.apps.map((item) => item.id)).toEqual(["work"]);
    expect(result.asks).toEqual([]);
    expect(result.live).toEqual([]);
    expect(result.done).toEqual([]);
    expect(result.routines).toEqual([]);
    expect(result.empty).toBe(false);
  });

  it("只有一块有内容时就只出那一块", () => {
    const onlyAsk = feed({ approvals: [approval("a")] });
    expect([onlyAsk.asks.length, onlyAsk.live.length, onlyAsk.done.length, onlyAsk.routines.length, onlyAsk.apps.length]).toEqual([1, 0, 0, 0, 0]);
    const onlyLive = feed({ jobs: [job("live", "running", { startedAt: iso(1) })] });
    expect([onlyLive.asks.length, onlyLive.live.length, onlyLive.done.length, onlyLive.routines.length, onlyLive.apps.length]).toEqual([0, 1, 0, 0, 0]);
    const onlyDone = feed({ jobs: [job("done", "done", { endedAt: iso(1) })] });
    expect([onlyDone.asks.length, onlyDone.live.length, onlyDone.done.length, onlyDone.routines.length, onlyDone.apps.length]).toEqual([0, 0, 1, 0, 0]);
    const onlyRoutine = feed({ routines: [routine("r", "0 20 * * *")] });
    expect([onlyRoutine.asks.length, onlyRoutine.live.length, onlyRoutine.done.length, onlyRoutine.routines.length, onlyRoutine.apps.length]).toEqual([0, 0, 0, 1, 0]);
  });

  it("四块都没内容才算空", () => {
    expect(feed({}).empty).toBe(true);
    expect(feed({ apps: [app("work")] }).empty).toBe(false);
    expect(feed({ jobs: [job("done", "done", { endedAt: iso(1) })] }).empty).toBe(false);
    expect(feed({ routines: [routine("r", "0 20 * * *")] }).empty).toBe(false);
    expect(feed({ approvals: [approval("a")] }).empty).toBe(false);
    expect(feed({ jobs: [job("live", "running", { startedAt: iso(1) })] }).empty).toBe(false);
  });
});

describe("首页上写给用户的那几句", () => {
  it("没有文件时写结果的第一句，太长就截断", () => {
    expect(firstLine("第一句。第二句。")).toBe("第一句。");
    expect(firstLine("没有句号的一句话")).toBe("没有句号的一句话");
    expect(firstLine("")).toBe("");
    expect(firstLine("长".repeat(120))).toHaveLength(87);
  });

  it("推荐：首页推荐在前，再补各助手最近一轮的推荐提问（一个助手一句、最近说过话的在前）；不再按职责拼「帮我看看」", () => {
    const say = (at: string) => ({ text: "", at });
    const list = [
      { id: "hob", name: "Hob", duty: "主助手", primary: true, hidden: false, last: say(iso(5)) },
      { id: "page", name: "写作", duty: "周报和文章", primary: false, hidden: false, last: say(iso(3)), suggestions: ["提纲先给我看", "再短一点"] },
      { id: "coin", name: "记账", duty: "账单和预算", primary: false, hidden: true, last: say(iso(1)), suggestions: ["哪类开销涨了？"] },
      { id: "server", name: "服务器", duty: "线上和机器", primary: false, hidden: false, last: say(iso(2)) },
      { id: "book", name: "读书", duty: "读书笔记", primary: false, hidden: true },
    ] as AssistantSummary[];
    expect(homeSuggestions(list, ["通用的"], [
      { assistantId: "server", text: "备份校验的结果发我" },
      { assistantId: "page", text: "初稿里引用的数据核对一遍" },
    ])).toEqual([
      { assistantId: "server", text: "备份校验的结果发我" },
      { assistantId: "page", text: "初稿里引用的数据核对一遍" },
      { assistantId: "coin", text: "哪类开销涨了？" },
      { assistantId: "page", text: "提纲先给我看" },
    ]);
    // 没有首页推荐时只剩各助手最近一轮的推荐提问，不按职责拼一句
    expect(homeSuggestions(list, ["通用的"])).toEqual([
      { assistantId: "coin", text: "哪类开销涨了？" },
      { assistantId: "page", text: "提纲先给我看" },
    ]);
    // 凑不满四颗就少放，不凑数
    expect(homeSuggestions([list[0]!, list[3]!], ["甲", "乙", "丙", "丁", "戊"])).toEqual([]);
    expect(homeSuggestions([], ["甲"])).toEqual([]);
  });

  it("只有完全新的用户（哪个助手都没说过话）才用主助手的通用例子，最多四颗", () => {
    const fresh = [
      { id: "hob", name: "Hob", duty: "主助手", primary: true, hidden: false },
      { id: "page", name: "写作", duty: "周报和文章", primary: false, hidden: false },
    ] as AssistantSummary[];
    expect(homeSuggestions(fresh, ["甲", "乙", "丙", "丁", "戊"])).toEqual([
      { assistantId: "hob", text: "甲" },
      { assistantId: "hob", text: "乙" },
      { assistantId: "hob", text: "丙" },
      { assistantId: "hob", text: "丁" },
    ]);
    // 首页推荐来了就不再用通用例子
    expect(homeSuggestions(fresh, ["甲"], [{ assistantId: "page", text: "提纲先给我看" }])).toEqual([{ assistantId: "page", text: "提纲先给我看" }]);
  });

  it("同样的句子只说一次：首页推荐和推荐提问撞了，留前一颗", () => {
    const list = [{ id: "page", name: "写作", duty: "周报和文章", primary: false, hidden: false, last: { text: "", at: iso(1) }, suggestions: ["提纲先给我看"] }] as AssistantSummary[];
    expect(homeSuggestions(list, [], [{ assistantId: "page", text: "提纲先给我看" }])).toEqual([{ assistantId: "page", text: "提纲先给我看" }]);
  });

  it("群里派的任务写群名，群话题写群名加话题名", () => {
    const groups: GroupSummary[] = [
      { id: "g", name: "家里机器", purpose: "", ownerId: "hob", members: ["hob"], createdAt: iso(1), unread: 0, busy: [] },
      { id: "t", name: "备份", purpose: "", ownerId: "hob", members: ["hob"], parentId: "g", createdAt: iso(1), unread: 0, busy: [] },
    ];
    expect(placeText(groups, "g")).toBe("家里机器");
    expect(placeText(groups, "t")).toBe("家里机器 · 备份");
    expect(placeText(groups, "gone")).toBe("");
  });
});

describe("首页模块的排布", () => {
  it("存下来的排布坏了就用默认的；认不出的模块丢掉，重复的只留第一次", () => {
    expect(homeLayout(undefined)).toBe(DEFAULT_HOME_LAYOUT);
    expect(homeLayout({ main: "asks" })).toBe(DEFAULT_HOME_LAYOUT);
    expect(homeLayout({ main: ["today", "nope", "asks"], side: ["asks", "feed", 3] })).toEqual({ main: ["today", "asks"], side: [] });
  });

  it("旧排布里还带着已经搬走的「推荐」「动态」，读的时候直接忽略，不报错", () => {
    expect(DEFAULT_HOME_LAYOUT).toEqual({ main: ["asks", "live"], side: ["today", "apps"] });
    expect(homeLayout({ main: ["asks", "suggest", "live"], side: ["today", "feed", "suggest", "apps"] })).toEqual({ main: ["asks", "live"], side: ["today", "apps"] });
  });

  it("挪到别的模块前面、挪到一栏最后，两栏之间也能挪；位置没变就原样返回", () => {
    const layout = { main: ["asks", "live"], side: ["today", "apps"] } as const;
    const start = { main: [...layout.main], side: [...layout.side] };
    expect(moveModule(start, "live", "main", "asks")).toEqual({ main: ["live", "asks"], side: ["today", "apps"] });
    expect(moveModule(start, "asks", "main", null)).toEqual({ main: ["live", "asks"], side: ["today", "apps"] });
    expect(moveModule(start, "today", "main", "live")).toEqual({ main: ["asks", "today", "live"], side: ["apps"] });
    expect(moveModule(start, "live", "side", null)).toEqual({ main: ["asks"], side: ["today", "apps", "live"] });
    expect(moveModule(start, "live", "main", "live")).toBe(start);
    expect(moveModule(start, "asks", "main", "asks")).toBe(start);
  });

  it("收起的模块列在添加里，加回来放到它默认那一栏的最后", () => {
    const fewer = removeModule(removeModule(DEFAULT_HOME_LAYOUT, "apps"), "live");
    expect(fewer).toEqual({ main: ["asks"], side: ["today"] });
    expect(hiddenModules(fewer)).toEqual(["live", "apps"]);
    expect(addModule(fewer, "live")).toEqual({ main: ["asks", "live"], side: ["today"] });
    expect(addModule(fewer, "apps")).toEqual({ main: ["asks"], side: ["today", "apps"] });
    expect(hiddenModules(DEFAULT_HOME_LAYOUT)).toEqual([]);
  });
});
