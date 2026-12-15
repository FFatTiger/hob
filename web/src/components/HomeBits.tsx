// 首页两端共用的小块：数字方块、区段标题、等你处理一张卡、进行中一行、最近一步。
// 手机首页（PhoneHome）和电脑首页（HomeBoard）都从这里取，样式也共用 styles.css 里的 .hs-*，
// 两个页面只在排列和间距上分开，看起来是一家人。
import { useEffect, useState, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ActivityLine, Approval, AssistantTopicSummary, GroupSummary, Job } from "../../../shared/types.ts";
import { answerHere, whereOf } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { answer, jumpToApproval, openAddProvider, useApp } from "../store.ts";
import { fmtElapsed, fmtWhen } from "../util.ts";
import { openJobRow } from "./HomeSections.tsx";
import { activityParts } from "./Panel.tsx";

/** 还没有可用的对话模型时，代替首页输入框和推荐胶囊的一张卡片：只有一个标题和一个主按钮。 */
export function HomeModelCard() {
  return (
    <div className="home-setup">
      <div className="home-setup-t">{t("添加一个模型")}</div>
      <button type="button" className="hob-btn hob-btn-primary" onClick={() => openAddProvider()}>
        {t("添加服务商")}
      </button>
    </div>
  );
}

/** 一句简明摘要里可点击的一项：数字（或钟点）配短标签；有待处理时用橙色强调。 */
export interface HomeTile {
  n: ReactNode;
  label: string;
  hot?: boolean;
  onClick?: () => void;
}

export function HomeTiles({ tiles, calm }: { tiles: HomeTile[]; calm?: string }) {
  if (!tiles.length) {
    return (
      <div className="hs-tiles hs-tiles-calm">
        <span className="hs-calm">{calm ?? t("今天暂无待办事项")}</span>
      </div>
    );
  }
  return (
    <div className="hs-tiles">
      {calm ? <span className="hs-calm-prefix">{calm}</span> : null}
      {tiles.map((tile, index) => (
        <span key={index} className="hs-item">
          {index > 0 || calm ? <span className="hs-sep" aria-hidden="true">·</span> : null}
          <button type="button" className={`hs-tile${tile.hot ? " hot" : ""}`} disabled={!tile.onClick} onClick={tile.onClick}>
            {tile.hot ? <span className="hs-hot-dot" aria-hidden="true" /> : null}
            <span className="hs-n">{tile.n}</span>
            <span className="hs-l">{tile.label}</span>
          </button>
        </span>
      ))}
    </div>
  );
}

/** 一个区段：标题小、浅，后面的数是更浅的灰，右边可以放「全部」这类小东西；内容在下面。 */
export function HomeSec({ part, title, count, aside, className, children }: { part?: string; title: string; count?: number; aside?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={`hs-sec${className ? ` ${className}` : ""}`} {...(part ? { "data-part": part } : {})}>
      <h2>
        {title}
        {count ? <span>{count}</span> : null}
        {aside ? <span className="hs-aside">{aside}</span> : null}
      </h2>
      {children}
    </section>
  );
}

/** 一件等你处理的事：谁、在哪、什么时候、问什么；能直接答的把选项摆出来，推荐的那个实心。 */
export function AskCard({ approval }: { approval: Approval }) {
  const s = useApp();
  const owner = s.assistants.find((a) => a.id === approval.assistantId);
  const where = whereOf(approval, s.groups, s.assistantTopics ?? []);
  return (
    <article className="hs-ask">
      <button className="hs-who" onClick={() => void jumpToApproval(approval.id)}>
        <Avatar assistantId={approval.assistantId} sprite={owner?.sprite ?? "hob"} size={22} />
        <span className="hs-name">{owner?.name ?? approval.assistantId}</span>
        {where ? <span className="hs-where">{where}</span> : null}
        <span className="hs-when">{fmtWhen(approval.createdAt)}</span>
      </button>
      <div className="hs-q">{approval.title}</div>
      {approval.detail ? <p className="hs-d">{approval.detail}</p> : null}
      <div className="hs-opts" data-approval={approval.id}>
        {answerHere(approval)
          ? approval.options.map((option) => (
              <button key={option.key} className={`hs-opt${option.key === approval.recommended ? " rec" : ""}`} onClick={() => void answer(approval.id, { key: option.key })}><span className="hs-opt-t">{option.label}</span></button>
            ))
          : <button className="hs-opt rec" onClick={() => void jumpToApproval(approval.id)}><span className="hs-opt-t">{t("去回答")}</span></button>}
      </div>
    </article>
  );
}

/** 进行中的一件：头像、任务名、此刻那一步、跑了多久。 */
export function LiveRow({ job, now }: { job: Job; now: number }) {
  const s = useApp();
  const owner = s.assistants.find((a) => a.id === job.assistantId);
  return (
    <button className="hs-row live" onClick={() => openJobRow(job, owner, s.groups, s.assistantTopics ?? [])}>
      <Avatar assistantId={job.assistantId} sprite={owner?.sprite ?? "hob"} size={34} motion="peek" />
      <span className="hs-main">
        <span className="hs-live-top">
          <span className="hs-t">{job.title}</span>
          <span className="hs-time">{fmtElapsed(job.startedAt ?? job.createdAt, now)}</span>
        </span>
        <Step line={job.activity.at(-1)} />
      </span>
    </button>
  );
}

/** 最近一步：换了一行就淡入；末尾一个橙色光标，和右栏的实时过程一个样子。 */
export function Step({ line }: { line: ActivityLine | undefined }) {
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
