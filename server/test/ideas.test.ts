// 灵感：存储和撤下、引用核对、点和去掉、随包例子、每天整理一次、随机抽取的上限。
// 时间用假时钟（只假 Date），模型用假模型。测试时区是上海，安静时段 22:00–08:00。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, type Context } from "@earendil-works/pi-ai";
import { createApp } from "../src/http.ts";
import { IDEAS_MAX, IdeasService, OLDER_TOTAL, type AddIdea } from "../src/ideas.ts";
import { WebSearch } from "../src/search.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

/** 2026-11-10 14:00（上海）。 */
const NOW = new Date("2026-11-10T06:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const after = (ms: number) => new Date(NOW.getTime() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const idea = (name: string, extra: Partial<AddIdea> = {}): AddIdea => ({ text: `要不要试试${name}？`, action: "来吧", say: `我们试试${name}`, ...extra });

async function withHob(run: (hob: TestHob) => Promise<void> | void): Promise<void> {
  const hob = makeHob({}, { memory: "off" });
  try {
    await run(hob);
  } finally {
    hob.close();
  }
}

/** 用户在主对话里说一句，等这一轮结束。 */
async function say(hob: TestHob, message: string): Promise<void> {
  hob.faux.setResponses([text("好")]);
  await hob.runtime.router.send("hob", { text: message });
  await waitFor(() => !hob.runtime.router.working());
}

const userItems = (hob: TestHob) => hob.runtime.router.allItems("hob").filter((item) => item.kind === "user");
const history = (hob: TestHob) => (hob.runtime.ideas as unknown as { state(): { history: { text: string; result: string }[] } }).state().history;
const nextRun = (hob: TestHob) => hob.runtime.ideas.nextRunAt()?.getTime();

describe("灵感的存储和撤下", () => {
  it("新的在前，满 6 条撤下最旧的；放了 7 天、过了 until 的撤下并记成过期；重启后还在", () => withHob(async (hob) => {
    const { ideas } = hob.runtime;
    const emit = vi.spyOn(hob.runtime.bus, "emit");
    for (let i = 1; i <= IDEAS_MAX + 1; i += 1) expect(await ideas.add(idea(`第 ${i} 件`), "hob", after(i))).toMatchObject({ ok: true });
    expect(ideas.items(after(10)).map((item) => item.say)).toEqual([7, 6, 5, 4, 3, 2].map((i) => `我们试试第 ${i} 件`));
    expect(history(hob)).toEqual([expect.objectContaining({ text: "要不要试试第 1 件？", result: "expired" })]);
    expect(emit.mock.calls.filter(([event]) => event.type === "ideas")).toHaveLength(7);

    await ideas.add(idea("今晚的天象", { until: "2026-11-10T20:00" }), "hob", NOW);
    expect(ideas.items(NOW)[0]!.until).toBe("2026-11-10T12:00:00.000Z");
    expect(ideas.items(after(7 * HOUR)).some((item) => item.until)).toBe(false);
    expect(new IdeasService(hob.runtime).items(after(DAY))).toHaveLength(IDEAS_MAX - 1);
    expect(ideas.items(after(8 * DAY))).toEqual([]);
    expect(history(hob).filter((record) => record.result === "expired")).toHaveLength(8);
  }));

  it("重复、超长、过去的 until、没有的助手：退回并说清怎么改", () => withHob(async (hob) => {
    const { ideas } = hob.runtime;
    await ideas.add(idea("陶艺"), "hob");
    const reason = async (input: AddIdea) => {
      const result = await ideas.add(input, "hob");
      return result.ok ? "放进去了" : result.reason;
    };
    expect(await reason({ ...idea("陶艺"), text: "要不要 试试陶艺" })).toContain("正摆着");
    ideas.dismiss(ideas.items()[0]!.id);
    expect(await reason(idea("陶艺"))).toContain("去掉过");
    expect(await reason(idea("观鸟", { text: "长".repeat(61) }))).toContain("text 太长了");
    expect(await reason(idea("观鸟", { action: "现在马上就开始吧" }))).toContain("action 太长了");
    expect(await reason(idea("观鸟", { action: "Let's go" }))).toBe("放进去了");
    expect(await reason(idea("露营", { until: "2026-11-10T09:00" }))).toContain("已经过了");
    expect(await reason(idea("露营", { until: "今晚" }))).toContain("2026-11-08T22:00");
    expect(await reason(idea("露营", { assistantId: "nobody" }))).toContain("没有这个助手");
  }));

  it("quote 要在用户自己发过的消息里找得到，找到了也不存", () => withHob(async (hob) => {
    await say(hob, "等忙完这阵，我想把阳台改成小菜园");
    const { ideas } = hob.runtime;
    expect(await ideas.add(idea("香草", { quote: "我想把阳台\n改成小菜园" }), "hob")).toEqual({ ok: false, reason: expect.stringContaining("没有找到用户说过这句话") });
    expect(await ideas.add(idea("香草", { quote: "想学吉他" }), "hob")).toMatchObject({ ok: false });
    // 助手回过「好」，那不算他说的
    expect(await ideas.add(idea("香草", { quote: "好" }), "hob")).toMatchObject({ ok: false });
    expect(await ideas.add(idea("番茄", { quote: "我想把阳台改成小菜园" }), "hob")).toMatchObject({ ok: true });
    expect(ideas.items()[0]).not.toHaveProperty("quote");
  }));

  it("开关关掉：返回空、不让再放；打开后原来的还在", () => withHob(async (hob) => {
    const { ideas, settings } = hob.runtime;
    await ideas.add(idea("书法"), "hob");
    const set = (on: boolean) => settings.patch(settings.get().revision, { general: { background: { ideas: on } as never } });
    set(false);
    expect(ideas.items()).toEqual([]);
    expect(await ideas.add(idea("围棋"), "hob")).toMatchObject({ ok: false });
    expect(ideas.nextRunAt()).toBeUndefined();
    set(true);
    expect(ideas.items()).toHaveLength(1);
  }));
});

describe("点和去掉", () => {
  it("start 以用户身份发出带引用的消息，dismiss 记下来，不在了的回 404", () => withHob(async (hob) => {
    const { ideas } = hob.runtime;
    await ideas.add(idea("俳句", { why: "你提过喜欢短诗" }), "hob");
    await ideas.add(idea("菜谱"), "hob", after(1));
    const [dinner, haiku] = ideas.items();
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("http://hob.test/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
    const post = (path: string) => app.request(`http://hob.test${path}`, { method: "POST", headers });

    hob.faux.setResponses([text("好，我先来一句。")]);
    const started = await post(`/api/ideas/${haiku!.id}/start`);
    expect(await started.json()).toEqual({ assistantId: "hob" });
    await waitFor(() => !hob.runtime.router.working());
    expect(userItems(hob)).toEqual([expect.objectContaining({ text: "我们试试俳句", quote: { itemId: haiku!.id, text: "要不要试试俳句？ 你提过喜欢短诗" } })]);
    expect((await post(`/api/ideas/${haiku!.id}/start`)).status).toBe(404);

    expect((await post(`/api/ideas/${dinner!.id}/dismiss`)).status).toBe(200);
    expect((await post(`/api/ideas/${dinner!.id}/dismiss`)).status).toBe(404);
    expect(await (await app.request("http://hob.test/api/ideas", { headers })).json()).toEqual({ items: [] });
    expect(history(hob).map((record) => record.result)).toEqual(["started", "dismissed"]);
  }));

  it("没发出去就放回原处", () => withHob(async (hob) => {
    const { ideas } = hob.runtime;
    await ideas.add(idea("手冲咖啡"), "hob");
    vi.spyOn(hob.runtime.router, "send").mockRejectedValue(new Error("会话打不开"));
    await expect(ideas.accept(ideas.items()[0]!.id)).rejects.toThrow("会话打不开");
    expect(ideas.items()).toHaveLength(1);
    expect(history(hob)).toEqual([]);
  }));

  it("主助手在主对话里能用 add_idea 放一条", () => withHob(async (hob) => {
    hob.faux.setResponses([call("add_idea", { ...idea("认星座") }), text("放好了")]);
    await hob.runtime.router.send("hob", { text: "有什么可以玩的" });
    await waitFor(() => !hob.runtime.router.working());
    expect(hob.runtime.ideas.items()).toEqual([expect.objectContaining({ assistantId: "hob", say: "我们试试认星座" })]);
  }));
});

describe("随包带的例子", () => {
  it("还没有真的灵感时给六条；去掉的不再出现；放进一条以后整组撤下", () => withHob(async (hob) => {
    const { ideas } = hob.runtime;
    const starters = ideas.items();
    expect(starters.map((item) => item.action)).toEqual(["开始", "好", "来吧", "试试", "写一封", "选一样"]);
    expect(starters.every((item) => item.id.startsWith("starter-") && item.assistantId === "hob")).toBe(true);
    expect(ideas.dismiss(starters[0]!.id)).toBe(true);
    expect(ideas.items(after(30 * DAY)).map((item) => item.id)).toEqual(starters.slice(1).map((item) => item.id));
    hob.faux.setResponses([text("好，我出题。")]);
    await ideas.accept(starters[1]!.id);
    await waitFor(() => !hob.runtime.router.working());
    expect(ideas.items()).toHaveLength(4);
    await ideas.add(idea("木工"), "hob");
    expect(ideas.items().map((item) => item.say)).toEqual(["我们试试木工"]);
    ideas.dismiss(ideas.items()[0]!.id);
    expect(ideas.items()).toEqual([]);
  }));

  it("用上灵感以前就聊过的：不给例子，十分钟内先整理一次；新用户说了话以后重启，例子还在", () => withHob(async (hob) => {
    const { ideas } = hob.runtime;
    const state = ideas as unknown as { save(patch: object): void };
    ideas.start();
    await say(hob, "阳台想种点香草");
    ideas.start();
    expect(ideas.items()).toHaveLength(6);

    state.save({ startersAt: undefined, nextRunAt: undefined }); // 从没有灵感的旧版升上来
    ideas.start();
    expect(ideas.items()).toEqual([]);
    expect(nextRun(hob)! - NOW.getTime()).toBeLessThanOrEqual(10 * 60_000);
    vi.setSystemTime(after(10 * 60_000));
    hob.faux.setResponses([call("add_idea", idea("在窗台育苗")), text("放好了")]);
    await ideas.tick();
    expect(ideas.items().map((item) => item.say)).toEqual(["我们试试在窗台育苗"]);
    ideas.stop();
  }));
});

describe("每天整理一次", () => {
  /** 到点了：把下一次整理排在现在。 */
  function due(hob: TestHob): void {
    (hob.runtime.ideas as unknown as { save(patch: object): void }).save({ nextRunAt: new Date().toISOString() });
  }

  it("带着事实跑一轮独立会话，一天只跑一次；例子随第一条撤下", () => withHob(async (hob) => {
    await say(hob, "周末想去河边走走");
    let seen: Context | undefined;
    hob.faux.setResponses([(context) => { seen = context; return call("add_idea", { ...idea("河边写生", { quote: "周末想去河边走走" }) }); }, text("放好了")]);
    due(hob);
    await hob.runtime.ideas.tick();
    const facts = JSON.stringify(seen);
    expect(facts).toContain("这一轮不是在对话，用户不在。你要做的是替他想几件可以做的事");
    expect(facts).toContain("你是「Hob」");
    expect(facts).toContain("add_idea");
    expect(facts).toContain("还能放 6 条");
    expect(facts).toContain("对Hob] 周末想去河边走走");
    expect(facts).not.toContain("他点过的灵感");
    expect(facts).not.toContain("海龟汤");
    expect(hob.runtime.ideas.items().map((item) => item.say)).toEqual(["我们试试河边写生"]);
    const gap = nextRun(hob)! - Date.now();
    expect(gap).toBeGreaterThanOrEqual(20 * HOUR);

    const calls = hob.faux.state.callCount;
    due(hob);
    await hob.runtime.ideas.tick(after(HOUR));
    expect(hob.faux.state.callCount).toBe(calls);
  }));

  it("安静时段、几天没说话、已经摆满：都不调模型", () => withHob(async (hob) => {
    const { ideas } = hob.runtime;
    const calls = () => hob.faux.state.callCount;
    await say(hob, "帮我记一下：下周换滤芯");
    const before = calls();

    const night = new Date("2026-11-10T15:00:00Z"); // 23:00
    vi.setSystemTime(night);
    due(hob);
    await ideas.tick();
    const end = Date.parse("2026-11-11T00:00:00Z"); // 次日 08:00
    expect(nextRun(hob)! - end).toBeGreaterThanOrEqual(30 * 60_000);
    expect(nextRun(hob)! - end).toBeLessThanOrEqual(150 * 60_000);

    vi.setSystemTime(after(4 * DAY));
    due(hob);
    await ideas.tick();
    expect(ideas.nextRunAt()).toBeUndefined(); // 停着的用户不用为这个加载起来

    vi.setSystemTime(NOW);
    for (let i = 0; i < IDEAS_MAX; i += 1) await ideas.add(idea(`第 ${i} 件`), "hob");
    due(hob);
    await ideas.tick();
    expect(nextRun(hob)).toBe(NOW.getTime() + 20 * HOUR);
    expect(calls()).toBe(before);
  }));

  it("模型出错 2 小时后再试，一天最多三次", () => withHob(async (hob) => {
    await say(hob, "最近在学做面包");
    hob.faux.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" })));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    due(hob);
    for (const [hours, wait] of [[0, 2], [2, 2], [4, 20]] as const) {
      vi.setSystemTime(after(hours * HOUR));
      await hob.runtime.ideas.tick();
      const gap = nextRun(hob)! - Date.now();
      expect(gap).toBeGreaterThanOrEqual(wait * HOUR);
      expect(gap).toBeLessThanOrEqual((wait === 2 ? 2 : 24) * HOUR);
    }
  }));

  it("联网搜索算进动态的每日预算", () => withHob(async (hob) => {
    hob.runtime.settings.setSearch(hob.runtime.settings.get().revision, [{ name: "tavily", enabled: true }]);
    vi.spyOn(WebSearch.prototype, "search").mockResolvedValue({ results: [], errors: [], providers: ["tavily"] } as never);
    await say(hob, "想找本周的展览");
    hob.faux.setResponses([call("web_search", { query: "本周展览" }), text("没有合适的")]);
    due(hob);
    await hob.runtime.ideas.tick();
    expect(hob.runtime.feed.searchesToday(NOW)).toBe(1);
  }));

  it("更早的话随机抽一小部分，合计有上限，最近的和别人转来的不算", () => withHob(async (hob) => {
    const log = hob.runtime.store.routerLog("hob");
    const write = (i: number, value: string, at: Date, extra: object = {}) => log.append({ type: "custom", customType: "hob.user", data: { text: value, ...extra }, id: `old-${i}`, parentId: null, timestamp: at.toISOString() });
    for (let i = 0; i < 3000; i += 1) write(i, `旧话${i}：${"想".repeat(80)}`, after(-90 * DAY));
    write(3000, "别的助手转来的话", after(-90 * DAY), { from: { assistantId: "x", name: "x", delegationId: "d" } });
    write(3001, "昨天说的话", after(-DAY));
    const older = await (hob.runtime.ideas as unknown as { olderWords(before: number): Promise<{ text: string }[]> }).olderWords(after(-14 * DAY).getTime());
    expect(older.length).toBeGreaterThan(5);
    expect(older.reduce((sum, entry) => sum + entry.text.length, 0)).toBeLessThanOrEqual(OLDER_TOTAL);
    expect(older.every((entry) => entry.text.startsWith("旧话"))).toBe(true);
  }));
});
