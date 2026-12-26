// 灵感：助手想到、要用户点头才开始的事。首页两端放最新两条，点了进灵感页定位到那一条；灵感页能开始、聊聊、去掉。
import { useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary, Idea } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { chatIdea, clearIdeaFocus, dismissIdea, goHome, openIdeas, shallow, startIdea, useAppSelect, type State } from "../store.ts";
import { EmptyState } from "./EmptyState.tsx";
import { useCardFocus } from "./HomeBoard.tsx";
import { HomeSec } from "./HomeBits.tsx";
import { Masonry } from "./Masonry.tsx";

/** 首页那一节：一条都没有就整节不出现。 */
export function HomeIdeas({ ideas, assistants, part }: { ideas: Idea[]; assistants: AssistantSummary[]; part?: string }) {
  if (!ideas.length) return null;
  return (
    <HomeSec part={part} className="home-ideas" title={t("灵感")} aside={<button type="button" className="hs-link" onClick={() => openIdeas()}>{t("全部")}</button>}>
      <div className="idea-minis">
        {ideas.slice(0, 2).map((idea) => (
          <button key={idea.id} type="button" className="idea-mini" data-idea={idea.id} onClick={() => openIdeas(idea.id)}>
            <Avatar assistantId={idea.assistantId} sprite={assistants.find((a) => a.id === idea.assistantId)?.sprite ?? "hob"} size={28} />
            <span>{idea.text}</span>
          </button>
        ))}
      </div>
    </HomeSec>
  );
}

function IdeaCard({ idea, owner }: { idea: Idea; owner: AssistantSummary | undefined }) {
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    await startIdea(idea.id);
    setBusy(false);
  };
  return (
    <article className="idea">
      <div className="idea-head">
        <Avatar assistantId={idea.assistantId} sprite={owner?.sprite ?? "hob"} size={32} />
        <span className="hf-name">{owner?.name ?? idea.assistantId}</span>
        <button type="button" className="idea-x" title={t("不需要")} aria-label={t("不需要")} disabled={busy} onClick={() => void dismissIdea(idea.id)}>
          <Icon name="close" size={14} />
        </button>
      </div>
      <p className="idea-text">{idea.text}</p>
      {idea.why ? <p className="idea-why">{idea.why}</p> : null}
      <div className="idea-acts">
        <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void start()}>{idea.action}</button>
        <button type="button" className="hob-btn" disabled={busy} onClick={() => void chatIdea(idea)}>{t("聊聊")}</button>
      </div>
    </article>
  );
}

const pickIdeasPage = (s: State) => ({ ideas: s.ideas, assistants: s.assistants, ideaFocusId: s.ideaFocusId });

/** 灵感页：和「动态」一样的页面框架和卡片，电脑宽屏两列错落，手机一列。 */
export function IdeasPage({ narrow = false }: { narrow?: boolean }) {
  const s = useAppSelect(pickIdeasPage, shallow);
  const page = useRef<HTMLElement>(null);
  const focused = useCardFocus(page, "ideaId", s.ideaFocusId, s.ideas.length, clearIdeaFocus);
  return (
    <main ref={page} className={`feedpage setpage ideas-page${narrow ? " narrow" : ""}`}>
      {narrow ? (
        <div className="sethead">
          <button type="button" className="hob-icon-btn" title={t("返回")} aria-label={t("返回")} onClick={() => goHome()}>
            <Icon name="left" size={17} />
          </button>
          <span className="t">{t("灵感")}</span>
        </div>
      ) : null}
      <div className="feed-in">
        {narrow ? null : <header className="feed-head"><h1>{t("灵感")}</h1></header>}
        {s.ideas.length ? (
          <Masonry className="feed-list" gap={16}>
            {s.ideas.map((idea) => (
              <div className={`feed-card${focused === idea.id ? " focus" : ""}`} data-idea-id={idea.id} key={idea.id}>
                <IdeaCard idea={idea} owner={s.assistants.find((a) => a.id === idea.assistantId)} />
              </div>
            ))}
          </Masonry>
        ) : (
          <EmptyState icon="spark" title={t("暂无灵感")} />
        )}
      </div>
    </main>
  );
}
