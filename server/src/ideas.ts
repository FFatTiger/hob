// 灵感：助手想到、觉得用户会喜欢、但要他点头才开始的事。摆在那里让他挑，不点就什么都不发生。
// 两个来处：主助手在主对话里顺手放（add_idea），每天最多一次的独立会话专门想一轮。
// 现有的、点过和去掉过的、下一次整理的时间在 system/ideas.json；每一轮的会话记录在 assistants/<主助手>/ideas/。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Cron } from "croner";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Assistant, Idea, Item, GroupItem } from "../../shared/types.ts";
import { backgroundSettings } from "../../shared/background.ts";
import { timePointText } from "../../shared/cron-text.ts";
import { t } from "../../shared/i18n.ts";
import { assistantDir } from "./config.ts";
import { userDb } from "./db.ts";
import { displayWidth } from "./follow-up.ts";
import { searchHistory } from "./history.ts";
import { newId } from "./ids.ts";
import { assistantForPlace, backgroundModelPick, compactionSummaryOptions } from "./models.ts";
import { IDEAS_PROMPT } from "./prompt.ts";
import { searchHistoryTool } from "./router-tools.ts";
import type { HobRuntime } from "./runtime.ts";
import { SessionLog } from "./session-log.ts";
import { USER_TYPE } from "./session-tail.ts";
import { nowText } from "./time.ts";

const STATE = "system/ideas.json";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const IDEAS_MAX = 6;
/** 放了这么久没点就撤下。 */
const KEEP_MS = 7 * DAY;
const HISTORY_MAX = 60;
/** 两次整理至少隔这么久，再随机往后挪一段。 */
const GAP_MS = 20 * HOUR;
const JITTER_MS = 4 * HOUR;
/** 落在安静时段的挪到结束以后这么久。 */
const AFTER_QUIET_MS = [30 * 60_000, 150 * 60_000] as const;
const SILENT_MS = 3 * DAY;
const RETRY_MS = 2 * HOUR;
/** 第一次用上灵感、但以前就聊过的：这么久以内先整理一次；许多账号一起升级时错开。 */
const FIRST_RUN_MS = 10 * 60_000;
const TRIES = 3;
/** 定时器最早多久响：重启后错过的那一次也先让用户的请求走。 */
const FIRST_LOOK_MS = 20_000;

/** 带给模型的材料各有多长。 */
const RECENT_DAYS = 14;
const RECENT_PER_PLACE = 1_500;
const RECENT_TOTAL = 8_000;
export const OLDER_PICKS = 12;
export const OLDER_LINES = 200;
export const OLDER_TOTAL = 5_000;
/** 一个位置最多取这么多：一处聊得密的地方不把别处挤掉。 */
const OLDER_PER_PICK = 600;
const OLDER_MESSAGE = 300;
const OLDER_CHUNK = 1024 * 1024;
const QUOTED_CHARS = 120;

type IdeaResult = "started" | "dismissed" | "expired";

interface IdeaRecord {
  text: string;
  assistantId: string;
  result: IdeaResult;
  at: string;
  /** 随包带的例子的 id：这一条不再出现 */
  starter?: string;
}

interface IdeasState {
  items: Idea[];
  history: IdeaRecord[];
  /** 放进过真的灵感，或用上灵感以前就聊过：随包带的例子不再出现 */
  real?: boolean;
  /** 例子第一次摆出来的时间 */
  startersAt?: string;
  lastRunAt?: string;
  nextRunAt?: string;
  /** 这一次整理已经失败了几回 */
  failures?: number;
  /** 用户这几天没说话：停着的用户不用为整理加载起来 */
  silent?: boolean;
}

export interface AddIdea {
  text?: string;
  action?: string;
  say?: string;
  why?: string;
  quote?: string;
  assistantId?: string;
  until?: string;
}

interface Said {
  at: string;
  /** 对谁说的 */
  who: string;
  text: string;
}

/** 随包带的例子：还没有真的灵感时先摆着，彼此跨得开。 */
function starters(): Pick<Idea, "id" | "text" | "action" | "say">[] {
  return [
    { id: "starter-puzzle", text: t("来玩海龟汤吧，我出题，你只能问是或不是。"), action: t("开始"), say: t("我们玩海龟汤，你出题") },
    { id: "starter-dinner", text: t("拍一张冰箱里的东西，我说说今晚能做什么。"), action: t("好"), say: t("我拍冰箱里的东西给你，你帮我想今晚吃什么") },
    { id: "starter-decide", text: t("有件事一直拿不定主意？我问你几个问题，帮你理一理。"), action: t("来吧"), say: t("我有件事拿不定主意，你来问我几个问题，帮我理一理") },
    { id: "starter-contract", text: t("看不懂的合同或说明书发我，我用大白话讲给你听。"), action: t("试试"), say: t("我发一份文件给你，你用大白话讲给我听") },
    { id: "starter-letter", text: t("给家里人写封信吧。你说几件事，我来起草。"), action: t("写一封"), say: t("我想给家里人写封信，你先问我几件事，再起草") },
    { id: "starter-learn", text: t("想学点新的？选一样，每天陪你练十分钟。"), action: t("选一样"), say: t("我想学点新的，你给我几个选择，选好以后每天陪我练十分钟") },
  ];
}

const sameKey = (text: string) => text.replace(/[\s\p{P}]/gu, "");
const clip = (text: string, max: number) => {
  const clean = text.replace(/\s+/g, " ").trim();
  return [...clean].length > max ? `${[...clean].slice(0, max).join("")}…` : clean;
};
const between = (min: number, max: number) => min + Math.random() * (max - min);
const dateText = (timezone: string, at: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date(at));

/** 从新到旧装到满为止；第一条就超了的截短，不空着。返回按时间从旧到新。 */
function newest(said: Said[], limit: number): Said[] {
  const out: Said[] = [];
  let left = limit;
  for (const entry of [...said].sort((a, b) => b.at.localeCompare(a.at))) {
    if (entry.text.length > left) {
      if (!out.length) out.push({ ...entry, text: clip(entry.text, limit) });
      break;
    }
    left -= entry.text.length;
    out.push(entry);
  }
  return out.reverse();
}

function userWords(items: (Item | GroupItem)[], who: string, since: number): Said[] {
  return items.flatMap((item) => {
    if (item.kind !== "user" || ("from" in item && item.from) || ("forwardedFrom" in item && item.forwardedFrom)) return [];
    const text = item.text.replace(/\s+/g, " ").trim();
    return text && Date.parse(item.at) >= since ? [{ at: item.at, who, text }] : [];
  });
}

export class IdeasService {
  private timer?: NodeJS.Timeout;
  private live = false;
  running = false;

  constructor(private readonly runtime: HobRuntime) {}

  private enabled(): boolean {
    return backgroundSettings(this.runtime.settings.settings.general).ideas;
  }

  private get timezone(): string {
    return this.runtime.settings.settings.general.timezone;
  }

  private state(): IdeasState {
    const raw = userDb(this.runtime.home).read<Partial<IdeasState>>(STATE, {});
    return { ...raw, items: Array.isArray(raw.items) ? raw.items : [], history: Array.isArray(raw.history) ? raw.history : [] };
  }

  private save(patch: Partial<IdeasState>): IdeasState {
    const state = { ...this.state(), ...patch };
    userDb(this.runtime.home).write(STATE, state);
    return state;
  }

  private publish(): void {
    this.runtime.bus.emit({ type: "ideas", items: this.items() });
  }

  private records(history: IdeaRecord[], ideas: Idea[], result: IdeaResult, now: Date): IdeaRecord[] {
    return [...history, ...ideas.map((idea) => ({
      text: idea.text,
      assistantId: idea.assistantId,
      result,
      at: now.toISOString(),
      ...(idea.id.startsWith("starter-") ? { starter: idea.id } : {}),
    }))].slice(-HISTORY_MAX);
  }

  /** 过了时候的、放太久的撤下，记成过期。 */
  private sweep(now: Date): IdeasState {
    const state = this.state();
    const gone = state.items.filter((idea) => this.endsAt(idea) <= now.getTime());
    if (!gone.length) return state;
    const next = this.save({ items: state.items.filter((idea) => !gone.includes(idea)), history: this.records(state.history, gone, "expired", now) });
    this.publish();
    return next;
  }

  private endsAt(idea: Idea): number {
    return Math.min(Date.parse(idea.at) + KEEP_MS, idea.until ? Date.parse(idea.until) : Infinity);
  }

  private known<T extends { assistantId: string }>(ideas: T[]): T[] {
    return ideas.filter((idea) => Boolean(this.runtime.store.assistant(idea.assistantId)));
  }

  /** 现在摆着的，新的在前。还没有过真的灵感时给随包带的例子。 */
  items(now: Date = new Date()): Idea[] {
    if (!this.enabled()) return [];
    let state = this.sweep(now);
    if (state.real) return this.known(state.items);
    const primary = this.runtime.store.assistants().find((assistant) => assistant.primary);
    if (!primary) return [];
    if (!state.startersAt) state = this.save({ startersAt: now.toISOString() });
    const used = new Set(state.history.map((record) => record.starter));
    return starters().filter((idea) => !used.has(idea.id)).map((idea) => ({ ...idea, assistantId: primary.id, at: state.startersAt! }));
  }

  /** 放一条。说不通的地方写清怎么改。 */
  async add(input: AddIdea, ownerId: string, now: Date = new Date()): Promise<{ ok: true; count: number } | { ok: false; reason: string }> {
    const no = (reason: string) => ({ ok: false as const, reason });
    if (!this.enabled()) return no("用户关掉了灵感，不要再放。");
    const fields = { text: input.text?.trim() ?? "", action: input.action?.trim() ?? "", say: input.say?.trim() ?? "", why: input.why?.trim() ?? "" };
    // 按显示宽度算：一个汉字算两格，字母一格，英文不会因为字母多先被挡下
    for (const [name, max] of [["text", 60], ["action", 6], ["say", 80], ["why", 40]] as const) {
      if (!fields[name] && name !== "why") return no(`${name} 没有填。`);
      if (displayWidth(fields[name]) > max * 2) return no(`${name} 太长了，最多 ${max} 个字（英文约 ${max * 2} 个字母），缩短后再放。`);
    }
    const assistantId = input.assistantId?.trim() || ownerId;
    if (!this.runtime.store.assistant(assistantId)) {
      return no(`没有这个助手：${assistantId}。可以填的：${this.runtime.store.assistants().map((assistant) => `${assistant.id}（${assistant.name}）`).join("、")}。`);
    }
    let until: string | undefined;
    if (input.until?.trim()) {
      const raw = input.until.trim();
      const format = `until 写成 2026-11-08T22:00 这样的时间（按用户的时区）；收到「${raw}」。`;
      if (!timePointText(raw)) return no(format);
      try {
        const at = new Cron(raw, { timezone: this.timezone, paused: true }).nextRun(now);
        if (!at) return no(`until 这个时间已经过了：${raw}。`);
        until = at.toISOString();
      } catch {
        return no(format);
      }
    }
    const quote = input.quote?.trim();
    if (quote && !(await searchHistory(this.runtime.store, { said: quote })).total) {
      return no(`没有找到用户说过这句话：${quote}。照抄原话再试；记不清就不要写成他说过。`);
    }
    // 上面等过聊天记录搜索：从这里到存盘不再等，同一轮并着放的几条不会互相盖掉
    const state = this.sweep(now);
    const key = sameKey(fields.text);
    if (state.items.some((idea) => sameKey(idea.text) === key)) return no("这一句现在正摆着，不用再放。");
    const before = state.history.findLast((record) => sameKey(record.text) === key);
    if (before) {
      const what = { started: "这一句用户点过了", dismissed: "这一句用户去掉过", expired: "这一句以前摆过、过期没点" }[before.result];
      return no(`${what}，换一件事。`);
    }
    const idea: Idea = {
      id: newId("idea-", 8),
      assistantId,
      text: fields.text,
      action: fields.action,
      say: fields.say,
      ...(fields.why ? { why: fields.why } : {}),
      at: now.toISOString(),
      ...(until ? { until } : {}),
    };
    const items = [idea, ...state.items];
    this.save({ items: items.slice(0, IDEAS_MAX), history: this.records(state.history, items.slice(IDEAS_MAX), "expired", now), real: true });
    this.publish();
    this.arm();
    return { ok: true, count: this.items(now).length };
  }

  tool(ownerId: string): ToolDefinition<any, any> {
    return {
      name: "add_idea",
      label: "放进灵感",
      description: "把一件你觉得用户会喜欢、但要他点头才开始的事放进「灵感」。他点了按钮，就等于在对话里对你说了 say 那句话。",
      parameters: Type.Object({
        text: Type.String({ description: "你对他说的一句话，像当面跟他提议那样说，最多 60 个字。" }),
        action: Type.String({ description: "按钮上的字，跟着这件事走，最多 6 个字。" }),
        say: Type.String({ description: "他点下去等于对你说的那句话，单独读也明白要做什么，最多 80 个字。" }),
        why: Type.Optional(Type.String({ description: "从哪想到的，也是对他说的一句话，最多 40 个字；没有就不填。" })),
        quote: Type.Optional(Type.String({ description: "text 或 why 提到他说过的话时，照抄他的原话一小段，Hob 会核对。" })),
        assistantId: Type.Optional(Type.String({ description: "交给哪个助手来做，填助手 id；不填是你自己。" })),
        until: Type.Optional(Type.String({ description: "有时效的写到什么时候为止，如 2026-11-08T22:00，按用户的时区。" })),
      }),
      execute: async (_id: string, params: AddIdea) => {
        const result = await this.add(params, ownerId);
        const text = result.ok ? `已放进灵感。现在有 ${result.count} 条。` : result.reason;
        return { content: [{ type: "text" as const, text }], details: undefined, ...(result.ok ? {} : { isError: true }) };
      },
    };
  }

  /** 点了或去掉：从摆着的里拿掉、记下来。 */
  private resolve(id: string, result: "started" | "dismissed", now: Date): { idea: Idea; record: IdeaRecord } | undefined {
    const idea = this.items(now).find((entry) => entry.id === id);
    if (!idea) return undefined;
    const state = this.state();
    const history = this.records(state.history, [idea], result, now);
    this.save({ items: state.items.filter((entry) => entry.id !== id), history });
    this.publish();
    return { idea, record: history.at(-1)! };
  }

  dismiss(id: string, now: Date = new Date()): boolean {
    return Boolean(this.resolve(id, "dismissed", now));
  }

  /** 以用户的身份把 say 发进这个助手的主对话，和他在界面上发一条走同一条路；引用这条灵感，让助手知道来由。 */
  async accept(id: string, now: Date = new Date()): Promise<{ assistantId: string } | undefined> {
    const taken = this.resolve(id, "started", now);
    if (!taken) return undefined;
    const { idea, record } = taken;
    try {
      this.runtime.channels.onWeb({ kind: "assistant", assistantId: idea.assistantId });
      await this.runtime.router.send(idea.assistantId, { text: idea.say, quote: { itemId: idea.id, text: [idea.text, idea.why].filter(Boolean).join(" ") } });
    } catch (error) {
      // 没发出去：放回原处，不记成点过
      const state = this.state();
      this.save({
        items: record.starter ? state.items : [idea, ...state.items].slice(0, IDEAS_MAX),
        history: state.history.filter((entry) => entry.at !== record.at || entry.text !== record.text || entry.result !== "started"),
      });
      this.publish();
      throw error;
    }
    return { assistantId: idea.assistantId };
  }

  start(): void {
    this.reload();
  }

  /** 开关变了：关掉就停排、界面清空；打开就排上。存着的灵感留着。 */
  reload(): void {
    this.stop();
    this.live = this.enabled();
    if (this.live) this.planFirst();
    this.publish();
    if (this.live) this.arm();
  }

  stop(): void {
    this.live = false;
    clearTimeout(this.timer);
  }

  /** 第一次用上灵感。例子只给还没聊过的人；聊过的人看了会觉得和自己无关，不摆例子，尽快照他说过的话整理第一批。 */
  private planFirst(): void {
    const state = this.state();
    if (state.nextRunAt) return;
    if (!state.startersAt && this.logs().length) {
      this.save({ real: true, nextRunAt: this.afterQuiet(new Date(Date.now() + between(0, FIRST_RUN_MS))).toISOString() });
      return;
    }
    this.save({ nextRunAt: this.plan(state.lastRunAt ? Date.parse(state.lastRunAt) + GAP_MS : Date.now()) });
  }

  /** 停着的用户什么时候要为整理加载起来。 */
  nextRunAt(): Date | undefined {
    const { nextRunAt, silent } = this.state();
    return this.enabled() && !silent && nextRunAt ? new Date(nextRunAt) : undefined;
  }

  /** 落在安静时段里的挪到结束以后。 */
  private afterQuiet(at: Date): Date {
    const end = this.runtime.proactive.quietEndAfter(at);
    return end ? new Date(end.getTime() + between(...AFTER_QUIET_MS)) : at;
  }

  private plan(earliest: number): string {
    return this.afterQuiet(new Date(Math.max(earliest, Date.now()) + between(0, JITTER_MS))).toISOString();
  }

  /** 单次定时器：下一次整理和最近一条到期，哪个早响哪个。 */
  private arm(): void {
    clearTimeout(this.timer);
    if (!this.live) return;
    const { nextRunAt, items } = this.state();
    const at = Math.min(...[nextRunAt ? Date.parse(nextRunAt) : Infinity, ...items.map((idea) => this.endsAt(idea))]);
    if (!Number.isFinite(at)) return;
    this.timer = setTimeout(() => void this.tick().catch((error) => console.error("灵感这一轮失败：", error)), Math.max(FIRST_LOOK_MS, at - Date.now()));
    this.timer.unref();
  }

  /** 定时器响了：撤下过期的；到了整理的时间、条件也够，就整理一次。 */
  async tick(now: Date = new Date()): Promise<void> {
    if (!this.enabled() || this.running) return;
    this.running = true;
    try {
      const state = this.sweep(now);
      const time = now.getTime();
      const later = (at: number) => new Date(at).toISOString();
      if (!state.nextRunAt || time < Date.parse(state.nextRunAt)) return;
      if (this.runtime.proactive.isQuiet(now)) {
        this.save({ nextRunAt: this.afterQuiet(now).toISOString() });
        return;
      }
      if (state.lastRunAt && time - Date.parse(state.lastRunAt) < GAP_MS) {
        this.save({ nextRunAt: later(Date.parse(state.lastRunAt) + GAP_MS + between(0, JITTER_MS)) });
        return;
      }
      const recent = await this.recentWords(now);
      if (!recent.some((entry) => Date.parse(entry.at) >= time - SILENT_MS)) {
        this.save({ silent: true, nextRunAt: later(time + GAP_MS) });
        return;
      }
      if (this.known(state.items).length >= IDEAS_MAX) {
        this.save({ silent: false, nextRunAt: later(time + GAP_MS) });
        return;
      }
      try {
        await this.organize(now, recent);
        this.save({ silent: false, failures: 0, lastRunAt: now.toISOString(), nextRunAt: this.afterQuiet(new Date(time + GAP_MS + between(0, JITTER_MS))).toISOString() });
      } catch (error) {
        console.error("整理灵感失败：", error instanceof Error ? error.message : String(error));
        const failures = (state.failures ?? 0) + 1;
        this.save(failures < TRIES
          ? { silent: false, failures, nextRunAt: later(time + RETRY_MS) }
          : { silent: false, failures: 0, nextRunAt: later(time + GAP_MS + between(0, JITTER_MS)) });
      }
    } finally {
      this.running = false;
      this.arm();
    }
  }

  /** 独立的一轮会话：不进对话、不进任务列表。模型出错就抛出来，等下再试。 */
  private async organize(now: Date, recent: Said[]): Promise<void> {
    const { runtime } = this;
    const primary = runtime.store.assistants().find((assistant) => assistant.primary);
    if (!primary) return;
    await runtime.models.get();
    const settings = runtime.settings.settings.models;
    const assistant = assistantForPlace(runtime.store, primary, undefined, runtime.models, settings);
    const picked = backgroundModelPick("assist", settings, runtime.models, { assistant });
    if (!picked) throw new Error("没有可用模型");
    const tools = [...runtime.feed.searchTools(), searchHistoryTool(runtime), this.tool(primary.id)];
    const dir = join(assistantDir(runtime.home, primary.id), "ideas");
    mkdirSync(dir, { recursive: true });
    const memory = await runtime.feed.loadMemoryText();
    const facts = await this.factsText(now, recent);
    const opened = await runtime.pi.open({
      log: new SessionLog(runtime.home, `assistants/${primary.id}/ideas/${now.toISOString().replace(/[:.]/g, "-")}.jsonl`),
      cwd: dir,
      model: picked.ref,
      thinking: picked.thinking,
      memory: "off",
      prune: { enabled: false },
      ...compactionSummaryOptions(runtime),
      systemPrompt: () => [IDEAS_PROMPT, "", ...runtime.feed.profilePrompt(primary, memory)].join("\n"),
      tools: tools.map((tool) => tool.name),
      customTools: tools,
    });
    try {
      await opened.session.prompt(facts);
      const last = opened.session.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) throw new Error(last.errorMessage || "模型调用出错");
    } finally {
      opened.session.dispose();
    }
  }

  private places(): { assistant: Assistant; topicId?: string }[] {
    return this.runtime.store.assistants().flatMap((assistant) => [
      { assistant },
      ...this.runtime.store.assistantTopics(assistant.id).map((topic) => ({ assistant, topicId: topic.id })),
    ]);
  }

  /** 各助手（和话题）有内容的会话记录。 */
  private logs(): { log: SessionLog; size: number; who: string }[] {
    const { store } = this.runtime;
    return this.places().flatMap(({ assistant, topicId }) => {
      const log = topicId ? store.assistantTopicLog(assistant.id, topicId) : store.routerLog(assistant.id);
      const size = log.stat()?.size;
      return size ? [{ log, size, who: assistant.name }] : [];
    });
  }

  /** 最近 14 天用户的原话，跨所有助手和群；每个助手（群）只留最近的一截。 */
  private async recentWords(now: Date): Promise<Said[]> {
    const { router, store } = this.runtime;
    const since = now.getTime() - RECENT_DAYS * DAY;
    await router.warmRecent(since);
    const by = new Map<string, Said[]>();
    const add = (key: string, said: Said[]) => by.set(key, [...(by.get(key) ?? []), ...said]);
    for (const { assistant, topicId } of this.places()) {
      add(assistant.id, userWords(router.recentItems(assistant.id, topicId ? { topicId } : undefined, since), assistant.name, since));
    }
    for (const group of store.groups()) add(group.id, userWords(router.recentGroupItems(group.id, since), `群「${group.name}」`, since));
    return [...by.values()].flatMap((said) => newest(said, RECENT_PER_PLACE));
  }

  /** 更早说过的话：在各助手的会话里随机挑几个位置往后读一小段，每次不一样，不整份读进内存。 */
  private async olderWords(before: number): Promise<Said[]> {
    const { home } = this.runtime;
    const logs = this.logs();
    const total = logs.reduce((sum, log) => sum + log.size, 0);
    const found = new Map<string, Said>();
    let left = OLDER_TOTAL;
    for (let pick = 0; pick < OLDER_PICKS && total && left > 0; pick += 1) {
      let at = Math.floor(Math.random() * total);
      const source = logs.find((log) => (at -= log.size) < 0)!;
      let room = Math.min(OLDER_PER_PICK, left);
      for (const { data } of userDb(home).chunk(source.log.path, { after: at + source.size }, OLDER_CHUNK).lines.slice(0, OLDER_LINES)) {
        if (room <= 0) break;
        if (!data.includes(USER_TYPE)) continue;
        const entry = JSON.parse(data) as { id: string; type?: string; customType?: string; timestamp: string; data?: { text?: unknown; from?: unknown; forwardedFrom?: unknown } };
        if (entry.type !== "custom" || entry.customType !== USER_TYPE || entry.data?.from || entry.data?.forwardedFrom) continue;
        if (typeof entry.data?.text !== "string" || !(Date.parse(entry.timestamp) < before) || found.has(entry.id)) continue;
        const text = clip(entry.data.text, Math.min(OLDER_MESSAGE, room) - 1);
        if (!text || text === "…") continue;
        found.set(entry.id, { at: entry.timestamp, who: source.who, text });
        room -= text.length;
        left -= text.length;
      }
      await nextTurn();
    }
    return [...found.values()].sort((a, b) => a.at.localeCompare(b.at));
  }

  /** 这一轮带给模型的事实；没有的一节不写。 */
  private async factsText(now: Date, recent: Said[]): Promise<string> {
    const { runtime, timezone } = this;
    const state = this.state();
    const current = this.known(state.items);
    const line = (entry: Said) => `- [${dateText(timezone, entry.at)}，对${entry.who}] ${entry.text}`;
    const history = (result: IdeaResult) => state.history.filter((record) => record.result === result).map((record) => `- ${record.text}`);
    const starred = runtime.store.stars().filter((star) => star.conversation.kind !== "feed").slice(-20)
      .map((star) => `- ${star.speaker === "user" ? "他自己说的" : `${runtime.store.assistant(star.speaker)?.name ?? star.speaker}说的`}：${clip(star.text, QUOTED_CHARS)}`);
    const knowledge = (await runtime.knowledge.list({ limit: 30 })).entries.slice(0, 30).map((entry) => `- ${entry.name}`);
    const sections: [string, string[]][] = [
      ["助手们", runtime.store.assistants().map((assistant) => `- ${assistant.name}（id：${assistant.id}）：${assistant.duty}`)],
      ["用户最近 14 天的原话", newest(recent, RECENT_TOTAL).map(line)],
      ["用户更早说过的话（随机抽的几段）", (await this.olderWords(now.getTime() - RECENT_DAYS * DAY)).map(line)],
      ["收藏过的消息", starred],
      ["动态里收藏或聊过的", runtime.feed.engaged(15).map((text) => `- ${clip(text, QUOTED_CHARS)}`)],
      ["知识库里最近的资料", knowledge],
      ["用户的应用", runtime.apps.list().map((app) => `- ${app.name}`)],
      ["现在摆着的灵感", current.map((idea) => `- ${idea.text}`)],
      ["他点过的灵感", history("started")],
      ["他去掉的灵感", history("dismissed")],
      ["过期没点的灵感", history("expired")],
    ];
    return [
      `【现在】${nowText(timezone, now)}`,
      `还能放 ${IDEAS_MAX - current.length} 条。`,
      ...sections.flatMap(([heading, lines]) => (lines.length ? ["", `${heading}：`, ...lines] : [])),
    ].join("\n");
  }
}
