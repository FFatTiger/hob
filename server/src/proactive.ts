// 主动联系：隔一段时间由主助手主动看一眼各处的状态；安静时段内的轮次直接跳过。
// 事实从现有的待办、审批、任务、定时、检查记录和对话里收集；清单是空的不调用模型。
// 助手自己设的跟进碰到安静时段要往后推，推迟记在 HOB_HOME/system/proactive.json，重启后照原样补送。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Cron } from "croner";
import type { Assistant, Group, Item, Job, Place, Routine, ProactiveSettings } from "../../shared/types.ts";
import type { TurnOutcome } from "./router.ts";
import { agoText } from "./time.ts";
import { isFollowUpRoutine, proactiveSettings } from "../../shared/proactive.ts";
import { assistantTodosPath, assistantTopicTodosPath, groupTodosPath, systemDir } from "./config.ts";
import { readTodoBook } from "./todos.ts";
import type { HobRuntime } from "./runtime.ts";
import { newId } from "./ids.ts";

/** 推迟送的一条：助手自己设的跟进，碰在安静时段里就推到结束再送。 */
interface DeferredDelivery {
  id: string;
  kind: "routine";
  routineId?: string;
  dueAt: string;
  createdAt: string;
}

/** 列过的一条：上次送给模型时它是什么样子（指纹），以及那时写给它的一句状态。 */
interface ListedFact {
  fingerprint: string;
  label: string;
  at: string;
}

interface ProactiveState {
  lastLookAt?: string;
  /** 列过的条目：键 → 上次列出时的样子。变了的才再列，不在了就删掉。 */
  items: Record<string, ListedFact>;
  /** 今天主动看一眼真的说出了话的次数；按设置时区的日历日，跨天重新算 */
  spoken?: { date: string; count: number };
  deferred: DeferredDelivery[];
}

type FactGroup = "todos" | "waiting" | "blocked" | "scheduled" | "checks" | "asked";

const FACT_HEADINGS: Record<FactGroup, string> = {
  todos: "没做完的待办：",
  waiting: "在等用户回答或确认：",
  blocked: "受阻或失败、用户还没看到：",
  scheduled: "今天和明天要到点的定时和跟进：",
  checks: "上次主动看之后，定时检查命中过：",
  asked: "问过用户、超过半天没回：",
};

const FACT_ORDER: FactGroup[] = ["todos", "waiting", "blocked", "scheduled", "checks", "asked"];

export interface ProactiveFact {
  key: string;
  group: FactGroup;
  /** 这条事实属于哪个助手；首页推荐用它决定推荐发给谁 */
  assistantId: string;
  /** 在哪个对话（助手的主对话、某个话题、某个群），例如「写作 的话题「周报」」 */
  where: string;
  /** 事实本身那一句，不带地点和标签 */
  body: string;
  /** 现在的样子：没变就不列，变了拿它和上次的样子对照 */
  label: string;
  /** 只把会变的那些算进去：状态、跨过的时间档、截止的时间档 */
  fingerprint: string;
}

/** 一条对话（助手主对话/单聊、助手话题、群的综合、群话题）在这份事实清单里的位置。 */
interface ConversationRef {
  key: string;
  assistantId: string;
  place?: Place;
  label: string;
  items: Item[];
  readAt?: string;
  todoPath: string;
}

/** 半天没回：助手问了用户，用户一直没答，才列出来。 */
const NO_REPLY_MS = 12 * 60 * 60 * 1000;
/** 受阻/失败的任务只看最近这些天，老任务不再每天翻出来。 */
const UNSEEN_JOB_DAYS = 7;
/** 一条问话摘到这么长。 */
const EXCERPT_MAX = 70;
/** 用户最近这么久内在任何对话里说过话，就当他在忙：这一轮先不打扰，下一轮再说。 */
const BUSY_WINDOW_MS = 15 * 60 * 1000;

/**
 * 等多久、多久没动只分这几档：半天、一天、三天、一周。
 * 5 小时变成 6 小时还在同一档，不算变，不重新列。
 */
function durationBucket(ms: number): { key: string; waited: string; idle: string } {
  const hours = Math.max(0, ms) / 3_600_000;
  if (hours < 12) return { key: "underHalfDay", waited: "等了不到半天", idle: "半天以内没动" };
  if (hours < 24) return { key: "halfDay", waited: "已等半天", idle: "半天没动" };
  if (hours < 72) return { key: "day", waited: "已等一天", idle: "一天没动" };
  if (hours < 168) return { key: "threeDays", waited: "已等三天", idle: "三天没动" };
  return { key: "week", waited: "已等一周", idle: "一周没动" };
}

/** 旧文件里没有 items（或格式不对）：当作还没列过，旧版的 seen 按天记录直接丢掉。 */
function isListedItems(raw: unknown): raw is Record<string, ListedFact> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  return Object.values(raw as Record<string, unknown>).every((entry) => Boolean(entry) && typeof entry === "object" && typeof (entry as ListedFact).fingerprint === "string" && typeof (entry as ListedFact).label === "string");
}

function localDate(timezone: string, at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

function localClock(timezone: string, at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
}

/** 时区偏移：某一刻，这个时区的墙上时间比 UTC 早多少毫秒。 */
function offsetMs(timezone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/** 时区里的某一天某个钟点对应的时间；迭代两次，跨夏令时也落对。 */
function zonedDate(timezone: string, date: string, clock: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = clock.split(":").map(Number);
  const guess = Date.UTC(year!, month! - 1, day!, hour!, minute!);
  let at = new Date(guess);
  for (let index = 0; index < 2; index += 1) at = new Date(guess - offsetMs(timezone, at));
  return at;
}

function minutesOf(clock: string): number {
  const [hour, minute] = clock.split(":").map(Number);
  return (hour ?? 0) * 60 + (minute ?? 0);
}

/** 具体时间点的定时（2026-11-08T09:00）在时区里的日期和钟点。 */
function timePoint(schedule: string): { date: string; clock: string } | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(schedule.trim());
  if (!match) return undefined;
  return { date: match[1]!, clock: `${match[2]}:${match[3]}` };
}

function excerpt(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > EXCERPT_MAX ? `${clean.slice(0, EXCERPT_MAX)}…` : clean;
}

/** 间隔换成 cron：整点对齐，30 分钟是每个整点和半点，2 / 4 小时是从 0 点起每隔几个小时。 */
export function intervalCron(intervalMinutes: number): string {
  if (intervalMinutes < 60) return `*/${intervalMinutes} * * * *`;
  return `0 */${Math.max(1, Math.round(intervalMinutes / 60))} * * *`;
}

/**
 * 主动联系的调度、事实清单和安静时段的推迟。
 * 定时器全部由这里自己停（stop），设置变了调 reload。
 */
export class ProactiveService {
  private daily: Cron[] = [];
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly runtime: HobRuntime) {}

  private get timezone(): string {
    return this.runtime.settings.settings.general.timezone;
  }

  private settings(): ProactiveSettings {
    return proactiveSettings(this.runtime.settings.settings.general);
  }

  private get file(): string {
    return join(systemDir(this.runtime.home), "proactive.json");
  }

  state(): ProactiveState {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<ProactiveState> & { seen?: unknown };
      return {
        ...(typeof raw.lastLookAt === "string" ? { lastLookAt: raw.lastLookAt } : {}),
        items: isListedItems(raw.items) ? raw.items : {},
        ...(raw.spoken && typeof raw.spoken === "object" && typeof raw.spoken.date === "string" && typeof raw.spoken.count === "number" ? { spoken: raw.spoken } : {}),
        deferred: Array.isArray(raw.deferred) ? raw.deferred.filter((entry): entry is DeferredDelivery => Boolean(entry) && typeof entry === "object" && typeof (entry as DeferredDelivery).id === "string" && (entry as DeferredDelivery).kind === "routine" && typeof (entry as DeferredDelivery).dueAt === "string") : [],
      };
    } catch (error) {
      // 文件坏了：当作还没看过，不拦住别的功能
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("读取主动联系状态失败：", error);
      return { items: {}, deferred: [] };
    }
  }

  private save(state: ProactiveState): void {
    const path = this.file;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(tmp, path);
  }

  start(): void {
    this.reload();
    void this.releaseDeferred().catch((error) => console.error("补送推迟的投递失败：", error));
  }

  stop(): void {
    for (const cron of this.daily) cron.stop();
    this.daily = [];
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  /** 设置里的间隔或开关变了：按现在的设置重新排。 */
  reload(): void {
    for (const cron of this.daily) cron.stop();
    this.daily = [];
    const settings = this.settings();
    if (!settings.enabled) return;
    const cron = new Cron(intervalCron(settings.intervalMinutes), { timezone: this.timezone }, () => void this.look().catch((error) => console.error("主动看一眼失败：", error)));
    this.daily.push(cron);
  }

  /** 下一次主动看一眼的时间：调度是否按间隔排好可以在这里看。 */
  nextLookAt(): Date | undefined {
    return this.daily[0]?.nextRun() ?? undefined;
  }

  /** 现在是不是在安静时段里：开始早于结束时是同一天，否则跨午夜。 */
  isQuiet(at: Date = new Date(), settings = this.settings()): boolean {
    const start = minutesOf(settings.quietStart);
    const end = minutesOf(settings.quietEnd);
    if (start === end) return false;
    const now = minutesOf(localClock(this.timezone, at));
    return start < end ? now >= start && now < end : now >= start || now < end;
  }

  /** 安静时段结束的那一刻；不在安静时段里就是 undefined。 */
  quietEndAfter(at: Date, settings = this.settings()): Date | undefined {
    if (!this.isQuiet(at, settings)) return undefined;
    const start = minutesOf(settings.quietStart);
    const end = minutesOf(settings.quietEnd);
    const clock = localClock(this.timezone, at);
    const now = minutesOf(clock);
    const today = localDate(this.timezone, at);
    const crossesMidnight = start >= end;
    let date = today;
    if (crossesMidnight && now >= start) {
      date = localDate(this.timezone, new Date(at.getTime() + 24 * 60 * 60 * 1000));
    }
    return zonedDate(this.timezone, date, settings.quietEnd);
  }

  /** 助手自己设的跟进到点，碰在安静时段里：往后推到结束再送。 */
  shouldDeferRoutine(routine: Routine, at: Date = new Date()): boolean {
    if (!isFollowUpRoutine(routine)) return false;
    if (!routine.active) return false;
    return this.isQuiet(at);
  }

  deferRoutine(routine: Routine, at: Date = new Date()): boolean {
    return this.defer(routine.id, at);
  }

  /** 排空准备重启期间到点的定时：记入持久化队列，重启后或排空取消时立即补跑。 */
  deferRoutineForDrain(routine: Routine, at: Date = new Date()): boolean {
    return this.defer(routine.id, at, at);
  }

  private defer(routineId: string, at: Date, dueAt?: Date): boolean {
    const due = dueAt ?? this.quietEndAfter(at);
    if (!due) return false;
    if (!dueAt && due.getTime() <= at.getTime()) return false;
    const state = this.state();
    const existing = state.deferred.find((entry) => entry.kind === "routine" && entry.routineId === routineId);
    if (existing) {
      // 已经排着同一条：只确保定时器在（排空推迟项等重启或恢复后再补送）
      if (!dueAt) this.schedule(existing);
      return true;
    }
    const record: DeferredDelivery = {
      id: newId("df-"),
      kind: "routine",
      routineId,
      dueAt: due.toISOString(),
      createdAt: at.toISOString(),
    };
    this.save({ ...state, deferred: [...state.deferred, record] });
    if (!dueAt) this.schedule(record);
    return true;
  }

  private schedule(record: DeferredDelivery): void {
    const delay = Date.parse(record.dueAt) - Date.now();
    if (!Number.isFinite(delay)) return;
    const timer = setTimeout(() => void this.releaseDeferred().catch((error) => console.error("补送推迟的投递失败：", error)), Math.max(0, Math.min(delay, 2 ** 31 - 1)));
    timer.unref?.();
    this.timers.push(timer);
  }

  private take(id: string): DeferredDelivery | undefined {
    const state = this.state();
    const record = state.deferred.find((entry) => entry.id === id);
    if (!record) return undefined;
    this.save({ ...state, deferred: state.deferred.filter((entry) => entry.id !== id) });
    return record;
  }

  /** 到点的推迟项照顺序送出去；还没到点的重新排上定时器。重启后也走这里补送。 */
  async releaseDeferred(now: Date = new Date()): Promise<void> {
    if (this.runtime.draining) return;
    for (const record of this.state().deferred) {
      if (this.runtime.draining) return;
      const due = Date.parse(record.dueAt);
      if (Number.isFinite(due) && due > now.getTime()) {
        this.schedule(record);
        continue;
      }
      if (!this.take(record.id)) continue;
      await this.deliver(record);
    }
  }

  private async deliver(record: DeferredDelivery): Promise<void> {
    if (!record.routineId) return;
    const routine = this.runtime.store.routine(record.routineId);
    if (!routine || !routine.active) return;
    if (routine.groupId && this.runtime.store.group(routine.groupId)?.closedAt) return;
    if (routine.topicId && this.runtime.store.assistantTopic(routine.assistantId, routine.topicId)?.closedAt) return;
    await this.runtime.routines.fire(routine.id);
  }

  /** 到点看一眼：先收集事实，清单里没有新东西就结束，不调用模型。 */
  async look(now: Date = new Date()): Promise<void> {
    if (this.runtime.draining) return;
    const settings = this.settings();
    if (!settings.enabled) return;
    // 安静时段内的轮次直接跳过：不推迟、不补送，结束后的第一轮自然会把攒下的事列出来
    if (this.isQuiet(now, settings)) return;
    // 用户正在别的对话里说话：这一轮按住，清单里的条目也不记成说过
    if (this.isBusy(now)) return;
    const state = this.state();
    const today = localDate(this.timezone, now);
    const spokenToday = state.spoken?.date === today ? state.spoken.count : 0;
    // 今天已经说够了：剩下的轮次不收集、不调用模型
    if (settings.dailyLimit > 0 && spokenToday >= settings.dailyLimit) return;
    const facts = this.collectFacts(now, state.lastLookAt);
    // 指纹没变的不列；变了才再列，并带上上次列出时的样子
    const fresh = facts.filter((fact) => state.items[fact.key]?.fingerprint !== fact.fingerprint);
    // 不在了的条目（待办做完、卡片答了、任务结束且用户看过了）记录删掉；没变的那条留着上次的样子
    const items: Record<string, ListedFact> = {};
    for (const fact of facts) {
      const previous = state.items[fact.key];
      items[fact.key] = previous && previous.fingerprint === fact.fingerprint ? previous : { fingerprint: fact.fingerprint, label: fact.label, at: now.toISOString() };
    }
    this.save({ ...state, lastLookAt: now.toISOString(), items });
    if (!fresh.length) return;
    const primary = this.runtime.store.assistants().find((assistant) => assistant.primary);
    if (!primary) return;
    // 回了 NO_REPLY 的一轮不算：只有真的说出了话才占今天的上限
    await this.runtime.router.event(primary.id, this.factsText(fresh, state.items), { proactive: true }, undefined, (outcome) => { if (this.spoke(outcome)) this.recordSpoken(now); });
  }

  /** 记一次真的发出了话的主动看一眼；按设置时区的日历日，跨天重新算。 */
  private recordSpoken(now: Date): void {
    const state = this.state();
    const today = localDate(this.timezone, now);
    const count = state.spoken?.date === today ? state.spoken.count : 0;
    this.save({ ...state, spoken: { date: today, count: count + 1 } });
  }

  /** 这一轮真的发出了东西（文字、卡片或交出去的事），而不是回了 NO_REPLY 或报错。 */
  private spoke(outcome: TurnOutcome): boolean {
    if (outcome.error || outcome.silent) return false;
    return Boolean(outcome.text || outcome.dispatched);
  }

  /** 用户最近 15 分钟里在任何一个对话（单聊、话题、群）中发过消息；助手转进会话的交接不算。 */
  isBusy(now: Date = new Date()): boolean {
    const since = now.getTime() - BUSY_WINDOW_MS;
    for (const conversation of this.conversations()) {
      for (let index = conversation.items.length - 1; index >= 0; index -= 1) {
        const item = conversation.items[index]!;
        if (item.kind !== "user") continue;
        // 助手转交、委派进来的同样是用户条目，但说话的不是用户
        if (item.from) continue;
        if (item.forwardedFrom && "assistantId" in item.forwardedFrom) continue;
        // 这个对话里最近的一条用户消息：不够新就看下一个对话，不能就此下结论
        if (Date.parse(item.at) > since) return true;
        break;
      }
    }
    return false;
  }

  private factsText(facts: ProactiveFact[], listed: Record<string, ListedFact>): string {
    const lines = ["主动看一眼：下面是系统整理的各处状态，是事实，不是用户的消息。"];
    const line = (fact: ProactiveFact) => {
      const previous = listed[fact.key];
      if (previous && previous.fingerprint !== fact.fingerprint) return `${fact.where}：${fact.body}（上次提到时：${previous.label}；现在：${fact.label}）`;
      return `${fact.where}：${fact.body}（${fact.label}）`;
    };
    for (const group of FACT_ORDER) {
      const groupFacts = facts.filter((fact) => fact.group === group);
      if (!groupFacts.length) continue;
      lines.push("", FACT_HEADINGS[group], ...groupFacts.map(line));
    }
    return lines.join("\n");
  }

  /** 所有助手、群、话题各一份对话：事实清单在这上面找。 */
  private conversations(): ConversationRef[] {
    const store = this.runtime.store;
    const out: ConversationRef[] = [];
    for (const assistant of store.assistants()) {
      const main: Place | undefined = undefined;
      out.push({
        key: `assistant:${assistant.id}`,
        assistantId: assistant.id,
        label: this.assistantLabel(assistant),
        items: this.runtime.router.allItems(assistant.id),
        readAt: store.state(assistant.id).readAt,
        todoPath: assistantTodosPath(this.runtime.home, assistant.id),
      });
      if (!assistant.topics) continue;
      for (const topic of store.assistantTopics(assistant.id)) {
        if (topic.closedAt) continue;
        const place: Place = { topicId: topic.id };
        out.push({
          key: `topic:${assistant.id}:${topic.id}`,
          assistantId: assistant.id,
          place,
          label: this.assistantLabel(assistant, topic.id),
          items: this.runtime.router.allItems(assistant.id, place),
          readAt: store.assistantTopicState(assistant.id, topic.id).readAt,
          todoPath: assistantTopicTodosPath(this.runtime.home, assistant.id, topic.id),
        });
      }
    }
    for (const group of store.groups()) {
      if (group.parentId || group.closedAt) continue;
      out.push({
        key: `group:${group.id}`,
        assistantId: group.ownerId,
        label: this.groupLabel(group),
        items: store.groupItems(group.id),
        readAt: store.groupState(group.id).readAt,
        todoPath: groupTodosPath(this.runtime.home, group.id),
      });
      for (const topic of store.groups()) {
        if (topic.parentId !== group.id || topic.closedAt) continue;
        out.push({
          key: `group:${topic.id}`,
          assistantId: group.ownerId,
          label: this.groupLabel(topic),
          items: store.groupItems(topic.id),
          readAt: store.groupState(topic.id).readAt,
          todoPath: groupTodosPath(this.runtime.home, topic.id),
        });
      }
    }
    return out;
  }

  private assistantLabel(assistant: Assistant, topicId?: string): string {
    if (topicId) {
      const topic = this.runtime.store.assistantTopic(assistant.id, topicId);
      const name = `话题「${topic?.name ?? topicId}」`;
      return assistant.primary ? `你的${name}` : `${assistant.name} 的${name}`;
    }
    const main = assistant.topics ? "主对话" : "单聊";
    return assistant.primary ? `你的${main}` : `${assistant.name} 的${main}`;
  }

  private groupLabel(group: Group): string {
    const parent = group.parentId ? this.runtime.store.group(group.parentId) : undefined;
    return parent ? `群「${parent.name}」的话题「${group.name}」` : `群「${group.name}」`;
  }

  private routineLabel(routine: Routine): string {
    return this.labelFor(routine.assistantId, routine.groupId ? { groupId: routine.groupId } : routine.topicId ? { topicId: routine.topicId } : undefined);
  }

  private labelFor(assistantId: string, place: Place | undefined): string {
    if (place?.groupId) {
      const group = this.runtime.store.group(place.groupId);
      return group ? this.groupLabel(group) : place.groupId;
    }
    const assistant = this.runtime.store.assistant(assistantId);
    if (!assistant) return assistantId;
    return this.assistantLabel(assistant, place?.topicId);
  }

  /** 事实清单：每条都带所在的对话，方便模型说清是哪个助手、哪个话题。 */
  collectFacts(now: Date = new Date(), lastLookAt?: string): ProactiveFact[] {
    const facts: ProactiveFact[] = [];
    const conversations = this.conversations();

    for (const conversation of conversations) {
      const where = conversation.label;
      // 没做完的待办，以及多久没动
      let book: { items: { text: string; status: "todo" | "doing" | "done" }[]; updatedAt?: string };
      try {
        book = readTodoBook(conversation.todoPath);
      } catch (error) {
        console.error(`读取待办失败：${conversation.todoPath}`, error);
        book = { items: [] };
      }
      for (const item of book.items) {
        if (item.status === "done") continue;
        const bucket = book.updatedAt ? durationBucket(now.getTime() - Date.parse(book.updatedAt)) : { key: "unknown", idle: "有一阵没动" };
        const state = item.status === "doing" ? "做到一半" : "还没开始";
        const place = conversation.place;
        const key = `todo:${conversation.assistantId}:${place?.groupId ?? place?.topicId ?? "main"}:${item.text}`;
        facts.push({ key, group: "todos", assistantId: conversation.assistantId, where, body: item.text, label: `${state}，${bucket.idle}`, fingerprint: `${item.status}|${bucket.key}` });
      }

      // 助手问过用户、超过半天没回
      const last = [...conversation.items].reverse().find((item) => item.kind === "user" || item.kind === "assistant");
      if (last?.kind === "assistant" && /[?？]/.test(last.text)) {
        const age = now.getTime() - Date.parse(last.at);
        if (Number.isFinite(age) && age >= NO_REPLY_MS) {
          const bucket = durationBucket(age);
          facts.push({
            key: `asked:${last.id}`,
            group: "asked",
            assistantId: conversation.assistantId,
            where,
            body: `助手问「${excerpt(last.text)}」，还没回`,
            label: `问过还没回，${bucket.waited}`,
            fingerprint: `asked|${bucket.key}`,
          });
        }
      }
    }

    // 在等用户回答、确认或审批的卡片和任务，以及等了多久
    for (const approval of this.runtime.store.approvals()) {
      if (approval.status !== "pending") continue;
      const bucket = durationBucket(now.getTime() - Date.parse(approval.createdAt));
      facts.push({
        key: `approval:${approval.id}`,
        group: "waiting",
        assistantId: approval.assistantId,
        where: this.labelFor(approval.assistantId, { ...(approval.groupId ? { groupId: approval.groupId } : {}), ...(approval.topicId ? { topicId: approval.topicId } : {}) }),
        body: `等你答复「${approval.title}」`,
        label: `等你确认，${bucket.waited}`,
        fingerprint: `waiting|${bucket.key}`,
      });
    }
    for (const job of this.runtime.store.jobs()) {
      if (job.status !== "waiting") continue;
      const at = job.rounds?.at(-1)?.startedAt ?? job.startedAt ?? job.createdAt;
      const bucket = durationBucket(now.getTime() - Date.parse(at));
      facts.push({
        key: `job-wait:${job.id}`,
        group: "waiting",
        assistantId: job.assistantId,
        where: this.labelFor(job.assistantId, this.jobPlace(job)),
        body: `任务「${job.title}」在等你回复`,
        label: `在等你回复，${bucket.waited}`,
        fingerprint: `waiting|${bucket.key}`,
      });
    }

    // 受阻或失败、用户还没看到的任务
    const readAt = new Map(conversations.map((conversation) => [conversation.key, conversation.readAt]));
    for (const job of this.runtime.store.jobs()) {
      if (job.status !== "stuck" && job.status !== "failed") continue;
      if (!job.endedAt) continue;
      if (now.getTime() - Date.parse(job.endedAt) > UNSEEN_JOB_DAYS * 24 * 60 * 60 * 1000) continue;
      const place = this.jobPlace(job);
      const seenAt = readAt.get(this.placeKey(job.assistantId, place));
      if (seenAt && job.endedAt <= seenAt) continue;
      const status = job.status === "failed" ? "失败" : "受阻";
      facts.push({
        key: `job-bad:${job.id}`,
        group: "blocked",
        assistantId: job.assistantId,
        where: this.labelFor(job.assistantId, place),
        body: `任务「${job.title}」`,
        label: `${status}${job.statusReason ? `——${excerpt(job.statusReason)}` : ""}，用户还没看到`,
        fingerprint: `${job.status}|${job.statusReason ?? ""}`,
      });
    }

    // 今天和明天要跑的单次定时和跟进
    const today = localDate(this.timezone, now);
    const tomorrow = localDate(this.timezone, new Date(now.getTime() + 24 * 60 * 60 * 1000));
    for (const routine of this.runtime.store.routines()) {
      if (!routine.active || !routine.once) continue;
      for (const schedule of routine.schedules) {
        const point = timePoint(schedule);
        if (!point || (point.date !== today && point.date !== tomorrow)) continue;
        const day = point.date === today ? "今天" : "明天";
        const kind = isFollowUpRoutine(routine) ? "跟进" : "定时";
        facts.push({
          key: `due:${routine.id}:${schedule}`,
          group: "scheduled",
          assistantId: routine.assistantId,
          where: this.routineLabel(routine),
          body: `${routine.name}（${kind}）`,
          label: `${day} ${point.clock} 到点`,
          fingerprint: `${day}@${point.clock}`,
        });
      }
    }

    // 上次主动看之后，定时检查命中过的
    const since = lastLookAt ? Date.parse(lastLookAt) : now.getTime();
    for (const routine of this.runtime.store.routines()) {
      for (const entry of routine.checks?.history ?? []) {
        if (entry.outcome !== "hit") continue;
        if (!(Date.parse(entry.at) > since)) continue;
        facts.push({
          key: `check:${routine.id}:${entry.at}`,
          group: "checks",
          assistantId: routine.assistantId,
          where: this.routineLabel(routine),
          body: `定时「${routine.name}」检查到新内容`,
          label: `${agoText(this.timezone, new Date(entry.at), now)}命中`,
          fingerprint: entry.at,
        });
      }
    }

    return facts;
  }

  private jobPlace(job: Job): Place | undefined {
    if (job.groupId) return { groupId: job.groupId };
    if (job.topicId) return { topicId: job.topicId };
    return undefined;
  }

  /** 任务所在的对话，和 conversations() 里的 key 对应。 */
  private placeKey(assistantId: string, place: Place | undefined): string {
    if (place?.groupId) return `group:${place.groupId}`;
    if (place?.topicId) return `topic:${assistantId}:${place.topicId}`;
    return `assistant:${assistantId}`;
  }
}
