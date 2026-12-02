// 动态：助手自己找来的东西，一条条排下来，用户想看时来看，不推送。
// 桌面上接在首页输入框下面，手机上放在首页「动态」那一档和「全部」里的一节。
import { useEffect, useRef } from "react";
import { t } from "../../../shared/i18n.ts";
import type { FeedItem as FeedPost } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { chatAboutFeed, markFeedSeen, setFeedFilter, setFeedReaction, setHomeFilter, toggleStar, useApp, type State } from "../store.ts";
import { fmtWhen } from "../util.ts";

/** 没看过的挂一个小圆点；一条划进画面就算看过，下次进来就没有了。 */
function useSeenOnView(id: string, unread: boolean | undefined) {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!unread || !el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void markFeedSeen(id);
    }, { threshold: 0.5 });
    observer.observe(el);
    return () => observer.disconnect();
  }, [id, unread]);
  return ref;
}

function posters(s: Pick<State, "assistants" | "feed">) {
  return s.assistants.filter((a) => s.feed.some((item) => item.assistantId === a.id));
}

/** 上面那排圆角小块：「全部」加每个发过动态的助手。桌面首页用，手机顶上的筛选已经有一档「动态」。 */
export function FeedFilters() {
  const s = useApp();
  return (
    <div className="home-filters feed-filters" role="tablist" aria-label={t("动态筛选")}>
      <button className={`home-filter${s.feedFilter ? "" : " on"}`} role="tab" aria-selected={!s.feedFilter} onClick={() => setFeedFilter(null)}>{t("全部")}</button>
      {posters(s).map((a) => (
        <button key={a.id} className={`home-filter${s.feedFilter === a.id ? " on" : ""}`} role="tab" aria-selected={s.feedFilter === a.id} onClick={() => setFeedFilter(a.id)}>{a.name}</button>
      ))}
    </div>
  );
}

/** 一整列动态：按发动态的助手筛，没选就是全部。 */
export function FeedStream({ filters = false }: { filters?: boolean }) {
  const s = useApp();
  const items = s.feed.filter((item) => !s.feedFilter || item.assistantId === s.feedFilter);
  return (
    <>
      {filters ? <FeedFilters /> : null}
      {s.feedError ? <p className="feed-empty">{t("加载失败：{error}", { error: s.feedError })}</p> : null}
      {!s.feedError && !s.feed.length ? <p className="feed-empty">{t("还没有动态。")}</p> : null}
      {!s.feedError && s.feed.length && !items.length ? <p className="feed-empty">{t("没有找到匹配的动态")}</p> : null}
      {items.length ? <div className="feed-list">{items.map((item) => <FeedRow key={item.id} item={item} />)}</div> : null}
    </>
  );
}

export function FeedRow({ item }: { item: FeedPost }) {
  const s = useApp();
  const ref = useSeenOnView(item.id, item.unread);
  const assistant = s.assistants.find((a) => a.id === item.assistantId);
  const starred = s.stars.some((star) => star.conversation.kind === "feed" && star.conversation.id === item.id);
  // 说过不感兴趣的收起成一行，想反悔可以撤销
  if (item.reaction === "less") {
    return (
      <article className="feed-item feed-less" ref={ref}>
        <span>{t("已减少这类推荐")}</span>
        <button className="feed-undo" onClick={() => void setFeedReaction(item.id, null)}>{t("撤销")}</button>
      </article>
    );
  }
  return (
    <article className="feed-item" ref={ref}>
      <div className="feed-meta">
        {assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={24} /> : null}
        <span className="feed-name">{assistant?.name ?? item.assistantId}</span>
        {item.unread ? <span className="feed-new" role="img" aria-label={t("没看过")} /> : null}
        <span className="feed-time">{fmtWhen(item.at)}</span>
      </div>
      <p className="feed-text">{item.text}</p>
      {item.link ? (
        <a className="att filecard feed-link" href={item.link.url} target="_blank" rel="noreferrer">
          <span className="ico"><Icon name="globe" size={18} /></span>
          <span>
            <span className="n" style={{ display: "block" }}>{item.link.title}</span>
            <span className="m">{item.link.site}</span>
          </span>
        </a>
      ) : null}
      {item.image ? <img className="feed-image" src={item.image} alt="" loading="lazy" /> : null}
      <div className="feed-actions">
        <button
          className={`hob-icon-btn${item.reaction === "useful" ? " on" : ""}`}
          title={t("有用")}
          aria-label={t("有用")}
          aria-pressed={item.reaction === "useful"}
          onClick={() => void setFeedReaction(item.id, item.reaction === "useful" ? null : "useful")}
        >
          <Icon name="check" size={16} />
        </button>
        <button className="hob-icon-btn" title={t("不感兴趣")} aria-label={t("不感兴趣")} onClick={() => void setFeedReaction(item.id, "less")}>
          <Icon name="eyeoff" size={16} />
        </button>
        <button
          className="hob-icon-btn"
          title={starred ? t("取消收藏") : t("收藏")}
          aria-label={starred ? t("取消收藏") : t("收藏")}
          onClick={() => void toggleStar({ kind: "feed", id: item.id }, item.id)}
        >
          <Icon name={starred ? "starFilled" : "star"} size={16} />
        </button>
        <button className="hob-icon-btn" title={t("聊聊")} aria-label={t("聊聊")} onClick={() => void chatAboutFeed(item)}>
          <Icon name="reply" size={16} />
        </button>
      </div>
    </article>
  );
}

/** 手机首页「全部」里的那一节：最新两三条，紧凑的样子；右边「全部」跳到「动态」那一档。 */
export function FeedSection() {
  const s = useApp();
  if (!s.feed.length) return null;
  const items = s.feed.filter((item) => item.reaction !== "less").slice(0, 3);
  if (!items.length) return null;
  return (
    <>
      <div className="gt">
        <span>{t("动态")}</span>
        <button className="more" onClick={() => setHomeFilter("feed")}>{t("全部")}</button>
      </div>
      <div className="feed-mini-list">
        {items.map((item) => {
          const assistant = s.assistants.find((a) => a.id === item.assistantId);
          return (
            <button key={item.id} className="feed-mini" onClick={() => setHomeFilter("feed")}>
              {assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={26} /> : null}
              <span className="feed-mini-main">
                <span className="feed-mini-head">
                  <span className="feed-name">{assistant?.name ?? item.assistantId}</span>
                  {item.unread ? <span className="feed-new" role="img" aria-label={t("没看过")} /> : null}
                  <span className="feed-time">{fmtWhen(item.at)}</span>
                </span>
                <span className="feed-mini-text">{item.text}</span>
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}
