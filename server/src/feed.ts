// 首页动态：助手在后台按用户聊过的事去外面找新东西，发成动态。
// 存储只有动态本身和用户反应（HOB_HOME/feed/posts.jsonl）；每一轮的会话记录在 assistants/<id>/feed/。
// 调度和主动联系共用安静时段与间隔：每个最近 7 天和用户说过话的助手每天最多一轮，错开排；
// 当天所有助手一共发满设置里的条数就不再跑。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Cron } from "croner";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Assistant, FeedLink, FeedPost, FeedSettings, Item } from "../../shared/types.ts";
import { feedSettings } from "../../shared/feed.ts";
import { assistantDir, memoryDir, systemDir } from "./config.ts";
import { assistantForPlace, jobModel } from "./models.ts";
import { intervalCron } from "./proactive.ts";
import type { HobRuntime } from "./runtime.ts";
import { searchTools } from "./search.ts";
import { newId } from "./ids.ts";

/** 动态这一轮的系统提示词（票 342 设计 8，原文照抄）。 */
export const FEED_PROMPT = [
  "这一轮不是在对话，用户不在。你要做的是替用户留意外面的新东西，挑值得给他看的发成动态。",
  "动态是用户闲下来时自己来翻的一列内容，像一份只为他编的简报：不推送，不打断他，他想看的时候来看。所以动态比提醒宽松，但要配得上他花的那点时间。",
  "值得发的，是用户看到会觉得「这跟我有关，我还不知道，现在知道正好」的东西。先从他身上找线索：他最近跟你聊的事、他在意的问题、还没办完的打算、他说过的偏好。再去外面找这些线索有什么新进展，或者有什么他用得上的。和他关系越具体越好：他提过的那件事本身有了变化，比同一类的泛泛消息有用得多。动态讲的是外面的新东西；你和用户之间正在办的事（任务、待办、要他确认的），已经在对话里了，不放进动态。",
  "每条只说一件事。开头说是什么，再用一句话说为什么跟他有关、他可能怎么用。事实要能核对：附上你读过的那一页，只写你在页面上读到的，日期、数字、名字照原文；没读到原文的不发，拿不准真假或者已经过时的也不发。",
  "用户对以前的动态有反应。标了不感兴趣的，那一类以后少发；收藏了或者拿去聊过的，说明方向找对了。没反应不代表不喜欢，可能只是还没顾上看。和以前发过的重复、只是换个说法的，不发。",
  "这一轮可以一条都不发。找不到够好的，不发比凑数好：动态里凑数的多了，用户就不来翻了。",
].join("\n\n");

/** 一条动态的存储记录：只放动态本身和用户反应，starred 从收藏里现算。 */
interface FeedRecord {
  id: string;
  assistantId: string;
  at: string;
  text: string;
  link?: FeedLink;
  image?: string;
  reaction?: "less";
  seen?: boolean;
  /** 用户点过「聊聊」几次 */
  chats?: number;
}

interface FeedState {
  /** 每个助手最近一轮的时间（ISO）；一天最多一轮，错开排 */
  rounds: Record<string, string>;
}

/** 最近 7 天和用户说过话的助手才安排；最近 14 天的话带进这一轮。 */
const ACTIVE_DAYS = 7;
const RECENT_DAYS = 14;
/** 用户原话太长就截掉最早的，留这么多字。 */
const RECENT_CHARS = 12_000;
/** 上一批动态看最近 30 条。 */
const PREVIOUS_POSTS = 30;
/** 同一个网址 30 天内只发一次。 */
const URL_DAYS = 30;
const FETCH_TIMEOUT_MS = 15_000;
const FETCH_MAX_BYTES = 500_000;

/** 一个助手的动态目录：每一轮的会话记录。 */
export function assistantFeedDir(home: string, assistantId: string): string {
  return join(assistantDir(home, assistantId), "feed");
}

function feedDir(home: string): string {
  return join(home, "feed");
}

function postsFile(home: string): string {
  return join(feedDir(home), "posts.jsonl");
}

function stateFile(home: string): string {
  return join(feedDir(home), "state.json");
}

function localDate(timezone: string, at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_all, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_all, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function clean(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const text = decodeEntities(value).replace(/\s+/g, " ").trim();
  return text || undefined;
}

/** 网页里某个 meta 的 content：property 和 name 两种写法、属性顺序都认。 */
function metaContent(html: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)\\s*=\\s*["']${escaped}["'][^>]*content\\s*=\\s*["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content\\s*=\\s*["']([^"']*)["'][^>]*(?:property|name)\\s*=\\s*["']${escaped}["']`, "i"),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match) return clean(match[1]);
  }
  return undefined;
}

function absoluteImage(url: string | undefined, page: URL): string | undefined {
  if (!url) return undefined;
  try {
    const resolved = new URL(url, page);
    return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** 去取这一页：网站名、标题和分享图照页面自己写的取，取不到就不发。 */
export async function fetchFeedLink(rawUrl: string, fetchImpl: typeof fetch = fetch): Promise<FeedLink> {
  let page: URL;
  try {
    page = new URL(rawUrl.trim());
  } catch {
    throw new Error("网址格式不对，要完整的 http 或 https 地址。");
  }
  if (page.protocol !== "http:" && page.protocol !== "https:") throw new Error("网址要是 http 或 https。");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(page, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (compatible; HobFeed/1.0)", accept: "text/html,application/xhtml+xml" },
    });
    if (!response.ok) throw new Error(`网页返回 ${response.status}${response.statusText ? ` ${response.statusText}` : ""}。`);
    const type = response.headers.get("content-type") ?? "";
    if (type && !type.includes("text/html") && !type.includes("application/xhtml")) throw new Error(`这个地址不是网页（${type}）。`);
    const html = (await response.text()).slice(0, FETCH_MAX_BYTES);
    const title = metaContent(html, "og:title") ?? clean(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]);
    if (!title) throw new Error("这一页没有标题，没法做成链接块。");
    const site = metaContent(html, "og:site_name") ?? page.hostname.replace(/^www\./, "");
    const image = absoluteImage(metaContent(html, "og:image") ?? metaContent(html, "twitter:image"), page);
    return { site, title, url: page.toString(), ...(image ? { image } : {}) };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error(`网页 ${FETCH_TIMEOUT_MS / 1000} 秒内没有响应。`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 比较网址时忽略 # 后面和末尾的 /。 */
function sameUrl(a: string, b: string): boolean {
  const normalize = (value: string) => {
    try {
      const url = new URL(value);
      url.hash = "";
      return url.toString().replace(/\/$/, "");
    } catch {
      return value.trim().replace(/\/$/, "");
    }
  };
  return normalize(a) === normalize(b);
}

/**
 * 动态服务：存储、用户反应、调度和动态这一轮。
 * 定时器全部由这里自己停（stop），设置变了调 reload。
 */
export class FeedService {
  private cron?: Cron;

  constructor(private readonly runtime: HobRuntime) {}

  private get timezone(): string {
    return this.runtime.settings.settings.general.timezone;
  }

  settings(): FeedSettings {
    return feedSettings(this.runtime.settings.settings.general);
  }

  private records(): FeedRecord[] {
    const file = postsFile(this.runtime.home);
    if (!existsSync(file)) return [];
    const out: FeedRecord[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as FeedRecord;
        if (typeof record.id === "string" && typeof record.assistantId === "string" && typeof record.text === "string" && typeof record.at === "string") out.push(record);
      } catch {
        // 中断留下的半行：跳过
      }
    }
    return out;
  }

  private save(records: FeedRecord[]): void {
    const file = postsFile(this.runtime.home);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, records.map((record) => JSON.stringify(record)).join("\n") + (records.length ? "\n" : ""));
    renameSync(tmp, file);
  }

  /** 首页要的那些：新的在前，带上收藏和未读。 */
  posts(): FeedPost[] {
    const starred = new Set(
      this.runtime.store.stars()
        .filter((star) => star.conversation.kind === "feed")
        .map((star) => star.itemId),
    );
    return this.records()
      .sort((a, b) => b.at.localeCompare(a.at))
      .map((record) => ({
        id: record.id,
        assistantId: record.assistantId,
        at: record.at,
        text: record.text,
        ...(record.link ? { link: record.link } : {}),
        ...(record.image ? { image: record.image } : {}),
        ...(record.reaction === "less" ? { reaction: "less" as const } : {}),
        ...(starred.has(record.id) ? { starred: true } : {}),
        ...(record.seen ? {} : { unread: true }),
      }));
  }

  record(id: string): FeedRecord | undefined {
    return this.records().find((record) => record.id === id);
  }

  /** 一条动态在收藏里的样子（POST /api/stars 用）。 */
  starOf(id: string): { assistantId: string; at: string; text: string } | undefined {
    const record = this.record(id);
    return record ? { assistantId: record.assistantId, at: record.at, text: record.text } : undefined;
  }

  private update(id: string, change: (record: FeedRecord) => FeedRecord): FeedPost | undefined {
    const records = this.records();
    const index = records.findIndex((record) => record.id === id);
    if (index < 0) return undefined;
    records[index] = change(records[index]!);
    this.save(records);
    return this.posts().find((post) => post.id === id);
  }

  /** 标「不感兴趣」或撤销（null）。 */
  setReaction(id: string, reaction: "less" | null): FeedPost | undefined {
    const post = this.update(id, (record) => {
      const { reaction: _old, ...rest } = record;
      return reaction ? { ...rest, reaction } : rest;
    });
    if (post) this.runtime.bus.emit({ type: "feed" });
    return post;
  }

  /** 看过：去掉未读点；点过「聊聊」的，下一轮知道这条被拿去聊过。 */
  markSeen(id: string, chat = false): FeedPost | undefined {
    const post = this.update(id, (record) => ({ ...record, seen: true, ...(chat ? { chats: (record.chats ?? 0) + 1 } : {}) }));
    if (post) this.runtime.bus.emit({ type: "feed" });
    return post;
  }

  /** 今天已经发了几条（按设置时区的日历日，所有助手一起算）。 */
  postedToday(now: Date = new Date()): number {
    const today = localDate(this.timezone, now);
    return this.records().filter((record) => localDate(this.timezone, new Date(record.at)) === today).length;
  }

  remainingToday(now: Date = new Date()): number {
    return Math.max(0, this.settings().dailyLimit - this.postedToday(now));
  }

  private state(): FeedState {
    try {
      const raw = JSON.parse(readFileSync(stateFile(this.runtime.home), "utf8")) as Partial<FeedState>;
      return { rounds: raw.rounds && typeof raw.rounds === "object" && !Array.isArray(raw.rounds) ? raw.rounds as Record<string, string> : {} };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("读取动态状态失败：", error);
      return { rounds: {} };
    }
  }

  private saveState(state: FeedState): void {
    const file = stateFile(this.runtime.home);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(tmp, file);
  }

  private markRound(assistantId: string, now: Date): void {
    const state = this.state();
    this.saveState({ ...state, rounds: { ...state.rounds, [assistantId]: now.toISOString() } });
  }

  start(): void {
    this.reload();
  }

  stop(): void {
    this.cron?.stop();
    this.cron = undefined;
  }

  /** 开关或间隔变了：按现在的设置重新排。和主动联系同一个间隔，安静时段也同一套。 */
  reload(): void {
    this.cron?.stop();
    this.cron = undefined;
    const settings = this.settings();
    if (!settings.enabled) return;
    const proactive = this.runtime.settings.settings.general.proactive;
    const minutes = proactive?.intervalMinutes && proactive.intervalMinutes >= 30 ? proactive.intervalMinutes : 60;
    this.cron = new Cron(intervalCron(minutes), { timezone: this.timezone }, () => void this.look().catch((error) => console.error("动态这一轮失败：", error)));
  }

  nextRunAt(): Date | undefined {
    return this.cron?.nextRun() ?? undefined;
  }

  /** 最近 7 天和用户说过话的助手（只看直接对话：主对话和助手话题）。 */
  private spokeRecently(assistantId: string, now: Date): boolean {
    const since = now.getTime() - ACTIVE_DAYS * 24 * 60 * 60 * 1000;
    const places = [undefined, ...this.runtime.store.assistantTopics(assistantId).filter((topic) => !topic.closedAt).map((topic) => ({ topicId: topic.id }))];
    for (const place of places) {
      for (const item of this.runtime.router.allItems(assistantId, place)) {
        if (item.kind !== "user" || item.from || item.forwardedFrom) continue;
        const at = Date.parse(item.at);
        if (Number.isFinite(at) && at >= since) return true;
      }
    }
    return false;
  }

  /** 今天还没轮过、最近聊过：先排最久没轮的，一次只让一个助手做一轮，自然错开。 */
  dueAssistants(now: Date = new Date()): Assistant[] {
    const settings = this.settings();
    if (!settings.enabled) return [];
    const today = localDate(this.timezone, now);
    const rounds = this.state().rounds;
    return this.runtime.store.assistants()
      .filter((assistant) => !rounds[assistant.id] || localDate(this.timezone, new Date(rounds[assistant.id]!)) !== today)
      .filter((assistant) => this.spokeRecently(assistant.id, now))
      .sort((a, b) => (rounds[a.id] ?? "").localeCompare(rounds[b.id] ?? ""));
  }

  /** 到点看一眼：安静时段不跑，发满了不跑，一次只让一个助手做一轮。 */
  async look(now: Date = new Date()): Promise<void> {
    const settings = this.settings();
    if (!settings.enabled) return;
    if (this.runtime.proactive.isQuiet(now)) return;
    if (this.remainingToday(now) <= 0) return;
    const assistant = this.dueAssistants(now)[0];
    if (!assistant) return;
    try {
      await this.runRound(assistant, now);
    } finally {
      // 这一轮做过就记上：失败也不在同一小时里反复重试
      this.markRound(assistant.id, now);
    }
  }

  /** 动态这一轮的系统提示词：身份、职责、用户信息、规则、记忆，加上票里的那几段。 */
  systemPrompt(assistant: Assistant): string {
    const general = this.runtime.settings.settings.general;
    const lines = [FEED_PROMPT, "", `你是「${assistant.name}」，职责：${assistant.duty}。`];
    if (assistant.dutyLong?.trim()) lines.push(`详细职责：${assistant.dutyLong.trim()}`);
    const about = [
      general.aboutYou.name && `称呼：${general.aboutYou.name}`,
      general.aboutYou.language && `语言：${general.aboutYou.language}`,
      general.aboutYou.notes && `其他：${general.aboutYou.notes}`,
    ].filter(Boolean);
    if (about.length) lines.push("", "用户：", ...about.map((line) => `- ${line}`));
    const rules = [...this.runtime.store.globalRules(), ...this.runtime.store.rules(assistant.id)];
    if (rules.length) lines.push("", "用户定的规则：", ...rules.map((rule) => `- ${rule.text}`));
    if (general.feed?.enabled === false) lines.push("", "用户关掉了动态，这一轮不要发。");
    const memory = this.memoryText();
    if (memory) lines.push("", "记忆里记着的（用户以前的偏好、决定和约定）：", memory);
    return lines.join("\n");
  }

  private memoryText(): string | undefined {
    const provider = this.runtime.settings.memory().provider;
    if (provider !== "local") return undefined;
    try {
      const text = readFileSync(join(memoryDir(this.runtime.home), "MEMORY.md"), "utf8").trim();
      return text ? text.slice(0, 8_000) : undefined;
    } catch {
      return undefined;
    }
  }

  /** 带给模型的事实：用户最近 14 天的原话、这个助手以前发过的动态和用户的反应、现在几点、今天还能发几条。 */
  factsText(assistant: Assistant, now: Date = new Date()): string {
    const since = now.getTime() - RECENT_DAYS * 24 * 60 * 60 * 1000;
    const spoken: { at: string; text: string }[] = [];
    const places = [undefined, ...this.runtime.store.assistantTopics(assistant.id).filter((topic) => !topic.closedAt).map((topic) => ({ topicId: topic.id }))];
    for (const place of places) {
      for (const item of this.runtime.router.allItems(assistant.id, place)) {
        if (item.kind !== "user" || item.from || item.forwardedFrom) continue;
        const at = Date.parse(item.at);
        if (!Number.isFinite(at) || at < since) continue;
        const text = item.text.trim();
        if (text) spoken.push({ at: item.at, text });
      }
    }
    spoken.sort((a, b) => a.at.localeCompare(b.at));
    // 太长就截掉最早的：留下的是最近说过的话
    let total = 0;
    const kept: typeof spoken = [];
    for (let index = spoken.length - 1; index >= 0; index -= 1) {
      const entry = spoken[index]!;
      if (total + entry.text.length > RECENT_CHARS && kept.length) break;
      kept.unshift(entry);
      total += entry.text.length;
    }
    const previous = this.records()
      .filter((record) => record.assistantId === assistant.id)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, PREVIOUS_POSTS);
    const starred = new Set(this.runtime.store.stars().filter((star) => star.conversation.kind === "feed").map((star) => star.itemId));
    const reactionText = (record: FeedRecord): string => {
      if (record.reaction === "less") return "不感兴趣";
      if (starred.has(record.id)) return "收藏了";
      if ((record.chats ?? 0) > 0) return "拿去聊过";
      return record.seen ? "看过没反应" : "还没看";
    };
    const lines = [
      `【现在】${new Intl.DateTimeFormat("sv-SE", { timeZone: this.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false }).format(now)}`,
      `今天还能发 ${this.remainingToday(now)} 条。`,
      "",
      "用户最近 14 天对你说的话（原话，按时间排）：",
      ...(kept.length ? kept.map((entry) => `- [${entry.at}] ${entry.text}`) : ["（没有）"]),
      "",
      `你以前发过的动态（最近 ${PREVIOUS_POSTS} 条，带用户的反应）：`,
      ...(previous.length ? previous.map((record) => `- [${record.at}] ${record.text.replace(/\s+/g, " ")}（${reactionText(record)}）`) : ["（还没有发过）"]),
    ];
    return lines.join("\n");
  }

  /** 发一条：先挡发满、重复网址、网址打不开，再存下来。 */
  async addPost(assistantId: string, text: string, url?: string, now: Date = new Date()): Promise<{ ok: true; post: FeedPost; remaining: number } | { ok: false; reason: string }> {
    const body = text.trim();
    if (!body) return { ok: false, reason: "正文是空的。写两三句到五六句，说清是什么、为什么跟用户有关。" };
    const settings = this.settings();
    if (!settings.enabled) return { ok: false, reason: "用户关掉了动态，这一轮不要发。" };
    if (this.remainingToday(now) <= 0) return { ok: false, reason: `今天已经发满 ${settings.dailyLimit} 条，这一轮不要再发了。` };
    const wanted = url?.trim();
    if (wanted) {
      const since = now.getTime() - URL_DAYS * 24 * 60 * 60 * 1000;
      const used = this.records().find((record) => record.link && sameUrl(record.link.url, wanted) && Date.parse(record.at) >= since);
      if (used) return { ok: false, reason: `这个网址 ${URL_DAYS} 天内发过（${used.at}），换一条新的，或者不发。` };
    }
    let link: FeedLink | undefined;
    if (wanted) {
      try {
        link = await fetchFeedLink(wanted);
      } catch (error) {
        return { ok: false, reason: `网址打不开：${error instanceof Error ? error.message : String(error)}。换一个能打开的页面，或者不发。` };
      }
    }
    const record: FeedRecord = {
      id: newId("f-", 6),
      assistantId,
      at: now.toISOString(),
      text: body,
      ...(link ? { link } : {}),
    };
    const file = postsFile(this.runtime.home);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`);
    const post = this.posts().find((item) => item.id === record.id)!;
    this.runtime.bus.emit({ type: "feed" });
    return { ok: true, post, remaining: this.remainingToday(now) };
  }

  /** post_feed 工具：链接块由代码取，模型只给正文和依据的那一页。 */
  postFeedTool(assistantId: string): ToolDefinition<any, any> {
    return {
      name: "post_feed",
      label: "发动态",
      description: "发一条动态。text 是正文，两三句到五六句；url 是这条依据的网页，链接块的网站名、标题和图片由 Hob 从这个网页取。",
      parameters: Type.Object({
        text: Type.String({ description: "正文，两三句到五六句" }),
        url: Type.Optional(Type.String({ description: "这条依据的网页地址" })),
      }),
      execute: async (_id: string, params: any) => {
        const result = await this.addPost(assistantId, String(params.text ?? ""), typeof params.url === "string" ? params.url : undefined);
        if (!result.ok) return { content: [{ type: "text" as const, text: result.reason }], details: undefined, isError: true };
        return { content: [{ type: "text" as const, text: `已发出，今天还能发 ${result.remaining} 条。` }], details: { id: result.post.id } };
      },
    };
  }

  /** 一个助手的动态这一轮：独立后台会话，用它的任务模型；不进对话、不进任务列表。 */
  async runRound(assistant: Assistant, now: Date = new Date()): Promise<void> {
    if (this.remainingToday(now) <= 0) return;
    const tools = searchTools(this.runtime.home, () => this.runtime.settings.settings.search, () => this.runtime.settings.settings.providers);
    // 没有联网搜索就没法去外面找新东西：这一轮不跑，也不占今天的次数
    if (!tools.length) {
      console.error(`动态这一轮跳过：「${assistant.name}」没有可用的联网搜索。`);
      return;
    }
    const picked = jobModel({
      settings: this.runtime.settings.settings.models,
      assistant: assistantForPlace(this.runtime.store, assistant, undefined, this.runtime.models, this.runtime.settings.settings.models),
      catalog: this.runtime.models,
    });
    const dir = assistantFeedDir(this.runtime.home, assistant.id);
    mkdirSync(dir, { recursive: true });
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    try {
      const opened = await this.runtime.pi.open({
        file: join(dir, `${stamp}.jsonl`),
        cwd: dir,
        model: picked.model.ref,
        thinking: picked.model.thinking,
        memory: this.runtime.settings.memory().provider as "off" | "local" | "lore",
        systemPrompt: () => this.systemPrompt(assistant),
        tools: [...tools.map((tool) => tool.name), "post_feed"],
        customTools: [...tools, this.postFeedTool(assistant.id)],
      });
      try {
        await opened.session.prompt(this.factsText(assistant, now));
      } finally {
        opened.session.dispose();
      }
    } catch (error) {
      console.error(`动态这一轮失败（${assistant.id}）：`, error);
    }
  }
}

/** 动态这一轮给模型的用户原话（评测导出用）：同一份事实，不在服务里跑。 */
export function feedFactsForTest(service: FeedService, assistant: Assistant, now: Date): string {
  return service.factsText(assistant, now);
}
