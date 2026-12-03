// 电脑首页输入框下面的模块。左边宽的一栏默认放等你确认、进行中、动态，右边窄的一栏放今天、推荐、应用。
// 点「编辑首页」以后可以拖着换位置（两栏之间也能拖）、收起不要的、把收起的加回来；排布存在这台浏览器里。
// 平时没内容的模块不出现；编辑时都摆出来，空的写一句它放什么。数据都是现有状态里的，动态还只有演示数据。
import { useEffect, useRef, useState, type CSSProperties, type DragEvent, type ReactNode, type RefObject } from "react";
import { currentLocale, t } from "../../../shared/i18n.ts";
import type { ActivityLine, AppSummary, Approval, AssistantTopicSummary, GroupSummary, Job } from "../../../shared/types.ts";
import type { FeedPost } from "../api.ts";
import { addModule, hiddenModules, homeFeed, homeSuggestions, moveModule, placeText, removeModule, type HomeColumn, type HomeLayout, type HomeModuleId, type HomeSuggestion, type HomeUpcoming } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { answer, chatFeed, jumpToApproval, loadHomeLayout, openApp, openApps, openJob, openRoutine, reactFeed, saveHomeLayout, seenFeed, starFeed, useApp } from "../store.ts";
import { clock, fmtElapsed, fmtWhen } from "../util.ts";
import { AppShot } from "./Apps.tsx";
import { examples } from "./Chat.tsx";
import { openJobRow } from "./HomeSections.tsx";
import { activityParts } from "./Panel.tsx";

const NAMES: Record<HomeModuleId, () => string> = {
  asks: () => t("等你确认"),
  live: () => t("进行中"),
  today: () => t("今天"),
  feed: () => t("动态"),
  suggest: () => t("推荐"),
  apps: () => t("应用"),
};

/** 编辑时空模块里、和「添加模块」里写的那一句：这一块放什么。 */
const NOTES: Record<HomeModuleId, () => string> = {
  asks: () => t("助手要你回答的问题，可以直接点选项回答"),
  live: () => t("进行中的任务，和它此刻在做的那一步"),
  today: () => t("今天完成的任务和接下来的定时任务"),
  feed: () => t("助手按你聊过的事找来的内容"),
  suggest: () => t("可以接着问助手的话，点一下填进输入框"),
  apps: () => t("助手替你运行着的应用"),
};

/** 首页能直接答完的卡：单选、不是登录卡、不是多问题、不是「谁能打开」这种确认卡。 */
function answerHere(approval: Approval): boolean {
  return !approval.login && !approval.app && !approval.questions?.length && approval.options.length > 0;
}

/** 在哪：群名或话题名；助手的主对话没有地名，就不写。 */
function whereOf(item: { groupId?: string; topicId?: string }, groups: GroupSummary[], topics: AssistantTopicSummary[]): string {
  if (item.groupId) return placeText(groups, item.groupId);
  if (item.topicId) return topics.find((topic) => topic.id === item.topicId)?.name ?? "";
  return "";
}

/** 一个模块：左上角名字（和个数），右上角放翻页、「全部」这类小东西。 */
function Card({ id, count, aside, children }: { id: HomeModuleId; count?: number; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className={`hm hm-${id}`}>
      <header className="hm-head">
        <span className="hm-title">{NAMES[id]()}</span>
        {count ? <span className="hm-count">{count}</span> : null}
        {aside ? <span className="hm-aside">{aside}</span> : null}
      </header>
      {children}
    </section>
  );
}

/** 等你确认：一次摆一个问题，大字；选项直接点，推荐的那个实心；还有别的就在右上角翻。 */
function Asks({ asks }: { asks: Approval[] }) {
  const s = useApp();
  const [index, setIndex] = useState(0);
  const at = Math.min(index, asks.length - 1);
  const approval = asks[at]!;
  const owner = s.assistants.find((a) => a.id === approval.assistantId);
  const where = whereOf(approval, s.groups, s.assistantTopics ?? []);
  const pager = asks.length > 1 ? (
    <span className="hq-pager">
      <button aria-label={t("上一个")} disabled={at === 0} onClick={() => setIndex(at - 1)}><Icon name="left" size={14} /></button>
      <span>{at + 1} / {asks.length}</span>
      <button aria-label={t("下一个")} disabled={at === asks.length - 1} onClick={() => setIndex(at + 1)}><Icon name="chev" size={14} /></button>
    </span>
  ) : null;
  return (
    <Card id="asks" aside={pager}>
      <button className="hq-who" onClick={() => void jumpToApproval(approval.id)}>
        <Avatar assistantId={approval.assistantId} sprite={owner?.sprite ?? "hob"} size={24} />
        <span className="hq-name">{owner?.name ?? approval.assistantId}</span>
        {where ? <span className="hq-where">{where}</span> : null}
        <span className="hq-time">{fmtWhen(approval.createdAt)}</span>
      </button>
      <div className="hq-q" key={approval.id}>
        <div className="hq-title">{approval.title}</div>
        {approval.detail ? <p className="hq-detail">{approval.detail}</p> : null}
        <div className="hq-opts" data-approval={approval.id}>
          {answerHere(approval)
            ? approval.options.map((option) => (
                <button key={option.key} className={`hq-opt${option.key === approval.recommended ? " rec" : ""}`} onClick={() => void answer(approval.id, { key: option.key })}>{option.label}</button>
              ))
            : <button className="hq-opt go" onClick={() => void jumpToApproval(approval.id)}>{t("去回答")}<Icon name="chev" size={13} /></button>}
        </div>
      </div>
    </Card>
  );
}

/** 最近一步：换了一行就淡入；末尾一个橙色光标，和右栏的实时过程一个样子。 */
function Step({ line }: { line: ActivityLine | undefined }) {
  const key = line ? `${line.at}|${line.verb}|${line.text}` : "";
  const [shown, setShown] = useState(key);
  const [fade, setFade] = useState(false);
  useEffect(() => {
    if (shown === key) return;
    setShown(key);
    setFade(true);
    const timer = setTimeout(() => setFade(false), 600);
    return () => clearTimeout(timer);
  }, [key, shown]);
  const [verb, text] = line ? activityParts(line) : ["", t("准备中")];
  return (
    <span className={`hl-step${fade ? " fade" : ""}`}>
      {verb ? <span className="hl-verb">{verb}</span> : null}
      <span className="hl-text">{text}</span>
      <span className="hl-cur" aria-hidden="true" />
    </span>
  );
}

/** 进行中：一件一行，头像、任务名、谁在哪、此刻那一步；多了先收着，点「还有 N 件」展开。 */
const LIVE_SHOWN = 3;
function Live({ jobs, now }: { jobs: Job[]; now: number }) {
  const s = useApp();
  const [all, setAll] = useState(false);
  const shown = all ? jobs : jobs.slice(0, LIVE_SHOWN);
  return (
    <Card id="live" count={jobs.length}>
      <div className="hl-list">
        {shown.map((job) => {
          const owner = s.assistants.find((a) => a.id === job.assistantId);
          const where = whereOf(job, s.groups, s.assistantTopics ?? []);
          return (
            <button key={job.id} className="hl" onClick={() => openJobRow(job, owner, s.groups, s.assistantTopics ?? [])}>
              <Avatar assistantId={job.assistantId} sprite={owner?.sprite ?? "hob"} size={36} motion="peek" />
              <span className="hl-main">
                <span className="hl-top">
                  <span className="hl-title">{job.title}</span>
                  <span className="hl-time">{fmtElapsed(job.startedAt ?? job.createdAt, now)}</span>
                </span>
                <span className="hl-who">{[owner?.name ?? job.assistantName, where].filter(Boolean).join(" · ")}</span>
                <Step line={job.activity.at(-1)} />
              </span>
            </button>
          );
        })}
      </div>
      {shown.length < jobs.length ? <button className="hm-more" onClick={() => setAll(true)}>{t("还有 {n} 件", { n: jobs.length - shown.length })}</button> : null}
    </Card>
  );
}

const HOUR = 3_600_000;

/** 今天：左边做完几件，右边下一个定时；下面一根线，做完的实心点、还要跑的空心点、现在是橙点；再列最近做完的两件。 */
function Today({ done, upcoming, now }: { done: Job[]; upcoming: HomeUpcoming[]; now: number }) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const doneAt = (job: Job) => new Date(job.endedAt ?? job.createdAt).getTime();
  const points = [...done.map(doneAt), ...upcoming.map((item) => item.at), now];
  // 线只画今天有事的那一段：最早那件事的前一个钟头，到最晚那件事（至少现在往后 3 个钟头）的后一个钟头
  const first = Math.max(0, Math.floor((Math.min(...points) - midnight) / HOUR) - 1);
  const last = Math.min(24, Math.ceil((Math.max(...points, now + 3 * HOUR) - midnight) / HOUR) + 1);
  const from = midnight + first * HOUR;
  const to = midnight + last * HOUR;
  const x = (at: number) => `${(Math.min(Math.max(at, from), to) - from) / (to - from) * 100}%`;
  const next = upcoming[0];
  const date = new Date(now).toLocaleDateString(currentLocale() === "en" ? "en-US" : "zh-CN", { month: "long", day: "numeric", weekday: "short" });
  return (
    <Card id="today" aside={<span className="hd-date">{date}</span>}>
      <div className="hd-stats">
        <div className="hd-stat">
          <span className="hd-label">{t("已完成")}</span>
          <span className="hd-big">{done.length}</span>
        </div>
        {next ? (
          <button className="hd-stat" onClick={() => openRoutine(next.routine.id)}>
            <span className="hd-label">{t("下一个定时任务")}</span>
            <span className="hd-big">{clock(new Date(next.at))}</span>
            <span className="hd-sub">{next.routine.name}</span>
          </button>
        ) : null}
      </div>
      <div className="hd-line" style={{ "--now": x(now) } as CSSProperties}>
        {done.map((job) => (
          <button key={job.id} className="hd-dot done" style={{ left: x(doneAt(job)) }} title={`${clock(new Date(doneAt(job)))} ${job.title}`} onClick={() => openJob(job.id)} />
        ))}
        {upcoming.map((item) => (
          <button key={item.routine.id} className="hd-dot next" style={{ left: x(item.at) }} title={`${clock(new Date(item.at))} ${item.routine.name}`} onClick={() => openRoutine(item.routine.id)} />
        ))}
        <span className="hd-now" style={{ left: x(now) }} title={t("现在")} />
      </div>
      <div className="hd-ticks"><span>{`${String(first).padStart(2, "0")}:00`}</span><span>{`${String(last).padStart(2, "0")}:00`}</span></div>
      {done.length ? (
        <div className="hd-done">
          {done.slice(0, 2).map((job) => (
            <button key={job.id} className="hd-row" onClick={() => openJob(job.id)}>
              <Icon name="check" size={14} />
              <span className="hd-name">{job.title}</span>
              <span className="hd-time">{clock(new Date(doneAt(job)))}</span>
            </button>
          ))}
        </div>
      ) : null}
    </Card>
  );
}

/** 动态：助手发的一条条，头像、名字、时间、正文，带链接块或图；先放三条，点了再看全部。
 * 鼠标放到名字那一行右边出「聊聊」「收藏」「不感兴趣」；不感兴趣收成一行，可以撤销；划进画面一半算看过。 */
const FEED_SHOWN = 3;
function FeedRow({ post }: { post: FeedPost }) {
  const s = useApp();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!post.unread) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting && entry.intersectionRatio >= 0.5) {
        observer.disconnect();
        void seenFeed(post.id);
      }
    }, { threshold: 0.5 });
    observer.observe(el);
    return () => observer.disconnect();
  }, [post.id, post.unread]);

  if (post.reaction === "less") {
    return (
      <div className="hf hf-less" ref={ref as RefObject<HTMLDivElement>}>
        <span className="hf-less-text">{t("已减少这类推荐")}</span>
        <span className="hf-less-dot">·</span>
        <button className="hf-undo" onClick={() => void reactFeed(post.id, null)}>{t("撤销")}</button>
      </div>
    );
  }

  const owner = s.assistants.find((a) => a.id === post.assistantId);
  return (
    <article className="hf" ref={ref as RefObject<HTMLElement>}>
      <Avatar assistantId={post.assistantId} sprite={owner?.sprite ?? "hob"} size={32} />
      <div className="hf-body">
        <div className="hf-meta">
          <span className="hf-name">{owner?.name ?? post.assistantId}</span>
          <span className="hf-time">{fmtWhen(post.at)}</span>
          {post.unread ? <span className="hf-new" role="img" aria-label={t("没看过")} /> : null}
          <span className="hf-actions">
            <button onClick={() => void chatFeed(post)}>{t("聊聊")}</button>
            <button className={post.starred ? "on" : ""} onClick={() => void starFeed(post)}>{post.starred ? t("已收藏") : t("收藏")}</button>
            <button onClick={() => void reactFeed(post.id, "less")}>{t("不感兴趣")}</button>
          </span>
        </div>
        <p className="hf-text">{post.text}</p>
        {post.image ? <img className="hf-img" src={post.image} alt="" loading="lazy" /> : null}
        {post.link ? (
          <a className="hf-link" href={post.link.url} target="_blank" rel="noreferrer">
            {post.link.image ? <img className="hf-link-img" src={post.link.image} alt="" loading="lazy" /> : null}
            <span className="hf-link-t">{post.link.title}</span>
            <span className="hf-link-s"><Icon name="globe" size={12} />{post.link.site}</span>
          </a>
        ) : null}
      </div>
    </article>
  );
}

export function Feed({ posts }: { posts: FeedPost[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? posts : posts.slice(0, FEED_SHOWN);
  const fresh = posts.filter((post) => post.unread).length;
  return (
    <Card id="feed" aside={fresh ? <span className="hf-fresh">{t("{n} 条新的", { n: fresh })}</span> : null}>
      <div className="hf-list">
        {shown.map((post) => <FeedRow key={post.id} post={post} />)}
      </div>
      {shown.length < posts.length ? <button className="hm-more" onClick={() => setAll(true)}>{t("查看全部 {n} 条", { n: posts.length })}</button> : null}
    </Card>
  );
}

/** 推荐：可以接着跟哪个助手说什么；点了输入框换成那个助手、话填进去，不直接发。 */
function Suggest({ items, onPick }: { items: HomeSuggestion[]; onPick: (assistantId: string, text: string) => void }) {
  const s = useApp();
  return (
    <Card id="suggest">
      <div className="hs-list">
        {items.map((item) => {
          const owner = s.assistants.find((a) => a.id === item.assistantId);
          return (
            <button key={`${item.assistantId}|${item.text}`} className="hs" onClick={() => onPick(item.assistantId, item.text)}>
              <Avatar assistantId={item.assistantId} sprite={owner?.sprite ?? "hob"} size={26} />
              <span className="hs-main">
                <span className="hs-text">{item.text}</span>
                <span className="hs-who">{owner?.name ?? item.assistantId}</span>
              </span>
            </button>
          );
        })}
      </div>
    </Card>
  );
}

/** 应用：有网页的放缩略图，没网页的一个终端图标；下面名字和今天的访问。最多四个，其余去应用页看。 */
const APPS_SHOWN = 4;
function Apps({ apps }: { apps: AppSummary[] }) {
  return (
    <Card id="apps" aside={<button className="hm-link" onClick={openApps}>{t("全部")}</button>}>
      <div className="ha-grid">
        {apps.slice(0, APPS_SHOWN).map((app) => (
          <button key={app.id} className="ha" onClick={() => openApp(app.id)} title={app.summary}>
            <span className="ha-frame">
              <AppShot app={app} className="ha-shot" />
              <Icon name={app.web ? "globe" : "term"} size={20} />
            </span>
            <span className="ha-name"><span className={`ha-dot ${app.status}`} aria-hidden="true" />{app.name}</span>
            {app.visitsToday ? <span className="ha-sub">{t("今天 {n} 次访问", { n: app.visitsToday })}</span> : null}
          </button>
        ))}
      </div>
    </Card>
  );
}

/**
 * 输入框下面的两栏。平时只摆有内容的模块，一栏都空了另一栏就居中独占；
 * 编辑时每个模块都摆出来，可以拖、可以收起，底下列着收起的模块，点一下加回来。
 */
export function HomeBoard({ editing, onPick }: { editing: boolean; onPick: (assistantId: string, text: string) => void }) {
  const s = useApp();
  const [layout, setLayout] = useState(loadHomeLayout);
  const [dragging, setDragging] = useState<HomeModuleId | null>(null);
  // 只有用户动过才存：没排过的人以后跟着默认排布走
  const touched = useRef(false);
  useEffect(() => {
    if (touched.current) saveHomeLayout(layout);
  }, [layout]);
  const change = (next: (current: HomeLayout) => HomeLayout) => {
    touched.current = true;
    setLayout(next);
  };
  const now = Date.now();
  const data = homeFeed(s, now);
  const suggestions = homeSuggestions(s.assistants, examples());
  const has: Record<HomeModuleId, boolean> = {
    asks: data.asks.length > 0,
    live: data.live.length > 0,
    today: data.done.length > 0 || data.routines.length > 0,
    feed: s.feed.length > 0 || Boolean(s.feedError),
    suggest: suggestions.length > 0,
    apps: data.apps.length > 0,
  };
  const body = (id: HomeModuleId): ReactNode => {
    if (!has[id]) return <Card id={id}><p className="hm-note">{NOTES[id]()}</p></Card>;
    switch (id) {
      case "asks": return <Asks asks={data.asks} />;
      case "live": return <Live jobs={data.live} now={now} />;
      case "today": return <Today done={data.done} upcoming={data.routines} now={now} />;
      case "feed": return s.feedError ? <Card id="feed"><p className="hm-note">{t("动态加载失败：{error}", { error: s.feedError })}</p></Card> : <Feed posts={s.feed} />;
      case "suggest": return <Suggest items={suggestions} onPick={onPick} />;
      case "apps": return <Apps apps={data.apps} />;
    }
  };
  // 拖到别的模块上：指针在它上半截就排到它前面，下半截就排到它后面；拖到一栏底下的空处就排到那一栏最后
  const over = (column: HomeColumn, id: HomeModuleId | null) => (event: DragEvent) => {
    if (!dragging) return;
    event.preventDefault();
    if (id === dragging) return;
    let before = id;
    if (id) {
      const box = event.currentTarget.getBoundingClientRect();
      const rest = layout[column].filter((m) => m !== dragging);
      if (event.clientY > box.top + box.height / 2) before = rest[rest.indexOf(id) + 1] ?? null;
    }
    change((current) => moveModule(current, dragging, column, before));
  };
  const columns = (["main", "side"] as const).map((column) => ({ column, ids: editing ? layout[column] : layout[column].filter((id) => has[id]) }));
  const shown = editing ? columns : columns.filter((c) => c.ids.length);
  if (!shown.length) return null;
  const hidden = hiddenModules(layout);
  return (
    <div className={`hboard${editing ? " editing" : ""}${shown.length === 1 ? " single" : ""}`}>
      {shown.map(({ column, ids }) => (
        <div key={column} className={`hcol hcol-${column}`}>
          {ids.map((id) => editing ? (
            <div
              key={id}
              className={`hm-slot${dragging === id ? " dragging" : ""}`}
              data-module={id}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", id);
                setDragging(id);
              }}
              onDragEnd={() => setDragging(null)}
              onDragOver={over(column, id)}
              onDrop={(event) => event.preventDefault()}
            >
              {body(id)}
              <button className="hm-remove" aria-label={t("从首页收起「{name}」", { name: NAMES[id]() })} onClick={() => change((current) => removeModule(current, id))}>
                <Icon name="minus" size={14} />
              </button>
            </div>
          ) : (
            <div key={id} className="hm-slot" data-module={id}>{body(id)}</div>
          ))}
          {editing ? <div className="hcol-drop" onDragOver={over(column, null)} onDrop={(event) => event.preventDefault()}>{t("拖到这里")}</div> : null}
        </div>
      ))}
      {editing ? (
        <div className="hadd">
          <div className="hadd-title">{t("添加模块")}</div>
          {hidden.length ? (
            <div className="hadd-row">
              {hidden.map((id) => (
                <button key={id} className="hadd-item" data-module={id} onClick={() => change((current) => addModule(current, id))}>
                  <span className="hadd-plus"><Icon name="plus" size={15} /></span>
                  <span className="hadd-text"><b>{NAMES[id]()}</b><small>{NOTES[id]()}</small></span>
                </button>
              ))}
            </div>
          ) : <p className="hadd-none">{t("所有模块都已经在首页上")}</p>}
        </div>
      ) : null}
    </div>
  );
}
