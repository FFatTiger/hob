// 手机首页（底部「首页」标签）：按单手看一眼的节奏排，不照搬电脑的两栏模块。
// 从上往下：问候和日期；三个数字小方块（等你处理、进行中、今天做完），点了跳到下面那一块；
// 跟助手说话的入口和推荐胶囊；等你处理一张张横着滑，选项直接点；进行中一行一件；今天接下来的定时和做完的。
import { useRef } from "react";
import { currentLocale, t } from "../../../shared/i18n.ts";
import type { Approval, Job } from "../../../shared/types.ts";
import { homeFeed, homeSuggestions } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { answer, jumpToApproval, openJob, openRoutine, select, send, useApp } from "../store.ts";
import { clock, fmtElapsed, fmtWhen } from "../util.ts";
import { examples, sendName } from "./Chat.tsx";
import { greeting } from "./Home.tsx";
import { answerHere, Step, whereOf } from "./HomeBoard.tsx";
import { openJobRow } from "./HomeSections.tsx";

type Part = "asks" | "live" | "today";

export function PhoneHome() {
  const s = useApp();
  const page = useRef<HTMLElement>(null);
  const now = Date.now();
  const data = homeFeed(s, now);
  const primary = s.assistants.find((a) => a.primary) ?? s.assistants[0];
  const suggestions = homeSuggestions(s.assistants, examples());
  const date = new Date(now).toLocaleDateString(currentLocale() === "en" ? "en-US" : "zh-CN", { month: "long", day: "numeric", weekday: "long" });
  const jump = (part: Part) => page.current?.querySelector(`[data-part="${part}"]`)?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  // 一句话发给某个助手：进它的主对话再发，和电脑首页的胶囊同一条路
  const say = (assistantId: string, text: string) => {
    void select(assistantId);
    void send(text);
  };
  const tiles: { part: Part; n: number; label: string; hot?: boolean }[] = [
    { part: "asks", n: data.asks.length, label: t("等你处理"), hot: data.asks.length > 0 },
    { part: "live", n: data.live.length, label: t("进行中") },
    { part: "today", n: data.done.length, label: t("今天做完") },
  ];

  return (
    <main className="ph" ref={page}>
      <header className="ph-head">
        <h1>{greeting()}</h1>
        <p>{date}</p>
      </header>

      <div className="ph-tiles">
        {tiles.map((tile) => (
          <button key={tile.part} className={`ph-tile${tile.hot ? " hot" : ""}`} disabled={!tile.n} onClick={() => jump(tile.part)}>
            <span className="ph-n">{tile.n}</span>
            <span className="ph-l">{tile.label}</span>
          </button>
        ))}
      </div>

      {primary ? (
        <button className="ph-say" onClick={() => void select(primary.id)}>
          <Avatar assistantId={primary.id} sprite={primary.sprite} size={26} />
          <span>{t("有事跟{assistant}说", { assistant: sendName(primary.name) })}</span>
          <Icon name="send" size={16} />
        </button>
      ) : null}
      {suggestions.length ? (
        <div className="ph-sug">
          {suggestions.map((item) => {
            const owner = s.assistants.find((a) => a.id === item.assistantId);
            return (
              <button key={`${item.assistantId}:${item.text}`} className="sg" data-assistant={item.assistantId} onClick={() => say(item.assistantId, item.text)}>
                <Avatar assistantId={item.assistantId} sprite={owner?.sprite ?? "hob"} size={18} />
                <span>{item.text}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {data.asks.length ? (
        <section className="ph-sec" data-part="asks">
          <h2>{t("等你处理")}<span>{data.asks.length}</span></h2>
          <div className="ph-asks">
            {data.asks.map((approval) => <AskCard key={approval.id} approval={approval} />)}
          </div>
        </section>
      ) : null}

      {data.live.length ? (
        <section className="ph-sec" data-part="live">
          <h2>{t("进行中")}<span>{data.live.length}</span></h2>
          <div className="ph-group">
            {data.live.map((job) => <LiveRow key={job.id} job={job} now={now} />)}
          </div>
        </section>
      ) : null}

      {data.routines.length || data.done.length ? (
        <section className="ph-sec" data-part="today">
          <h2>{t("今天")}</h2>
          <div className="ph-group">
            {data.routines.slice(0, 3).map((item) => (
              <button key={item.routine.id} className="ph-row" onClick={() => openRoutine(item.routine.id)}>
                <span className="ph-ic next"><Icon name="clock" size={16} /></span>
                <span className="ph-main"><span className="ph-t">{item.routine.name}</span></span>
                <span className="ph-time">{clock(new Date(item.at))}</span>
              </button>
            ))}
            {data.done.slice(0, 5).map((job) => (
              <button key={job.id} className="ph-row" onClick={() => openJob(job.id)}>
                <span className="ph-ic done"><Icon name="check" size={16} /></span>
                <span className="ph-main"><span className="ph-t">{job.title}</span></span>
                <span className="ph-time">{clock(new Date(job.endedAt ?? job.createdAt))}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {!data.asks.length && !data.live.length && !data.routines.length && !data.done.length ? (
        <p className="ph-quiet">{t("现在没有要你处理的事")}</p>
      ) : null}
    </main>
  );
}

/** 一件等你处理的事：谁、什么时候、问什么；能直接答的把选项摆出来，推荐的那个实心。 */
function AskCard({ approval }: { approval: Approval }) {
  const s = useApp();
  const owner = s.assistants.find((a) => a.id === approval.assistantId);
  const where = whereOf(approval, s.groups, s.assistantTopics ?? []);
  return (
    <article className="ph-ask">
      <button className="ph-who" onClick={() => void jumpToApproval(approval.id)}>
        <Avatar assistantId={approval.assistantId} sprite={owner?.sprite ?? "hob"} size={22} />
        <span className="ph-name">{owner?.name ?? approval.assistantId}</span>
        {where ? <span className="ph-where">{where}</span> : null}
        <span className="ph-when">{fmtWhen(approval.createdAt)}</span>
      </button>
      <div className="ph-q">{approval.title}</div>
      {approval.detail ? <p className="ph-d">{approval.detail}</p> : null}
      <div className="ph-opts">
        {answerHere(approval)
          ? approval.options.map((option) => (
              <button key={option.key} className={`ph-opt${option.key === approval.recommended ? " rec" : ""}`} onClick={() => void answer(approval.id, { key: option.key })}>{option.label}</button>
            ))
          : <button className="ph-opt rec" onClick={() => void jumpToApproval(approval.id)}>{t("去回答")}</button>}
      </div>
    </article>
  );
}

/** 进行中的一件：头像、任务名、此刻那一步、跑了多久。 */
function LiveRow({ job, now }: { job: Job; now: number }) {
  const s = useApp();
  const owner = s.assistants.find((a) => a.id === job.assistantId);
  return (
    <button className="ph-row live" onClick={() => openJobRow(job, owner, s.groups, s.assistantTopics ?? [])}>
      <Avatar assistantId={job.assistantId} sprite={owner?.sprite ?? "hob"} size={34} motion="peek" />
      <span className="ph-main">
        <span className="ph-t">{job.title}</span>
        <Step line={job.activity.at(-1)} />
      </span>
      <span className="ph-time">{fmtElapsed(job.startedAt ?? job.createdAt, now)}</span>
    </button>
  );
}
