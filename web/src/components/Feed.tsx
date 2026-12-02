// 动态：助手自己找来的东西，一条条排下来，用户想看时来看，不推送。
// 桌面上接在首页输入框下面，手机上放在首页「动态」那一档和「全部」里的一节。
// 排版照时间线：左边助手头像，右边名字、时间、正文和附带的链接或图；条与条之间只靠留白。
import { useEffect, useRef } from "react";
import { t } from "../../../shared/i18n.ts";
import type { FeedItem as FeedPost } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { chatAboutFeed, markFeedSeen, setFeedReaction, setHomeFilter, toggleStar, useApp } from "../store.ts";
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

/** 一整列动态。 */
export function FeedStream() {
  const s = useApp();
  if (s.feedError) return <p className="feed-empty">{t("加载失败：{error}", { error: s.feedError })}</p>;
  if (!s.feed.length) return <p className="feed-empty">{t("还没有动态。")}</p>;
  return <div className="feed-list">{s.feed.map((item) => <FeedRow key={item.id} item={item} />)}</div>;
}

function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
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
      <span className="feed-av">{assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={36} /> : null}</span>
      <div className="feed-body">
        <div className="feed-meta">
          <span className="feed-name">{assistant?.name ?? item.assistantId}</span>
          <span className="feed-time">{fmtWhen(item.at)}</span>
          {item.unread ? <span className="feed-new" role="img" aria-label={t("没看过")} /> : null}
        </div>
        <p className="feed-text">{item.text}</p>
        {item.image ? <img className="feed-image" src={item.image} alt="" loading="lazy" /> : null}
        {item.link ? (
          <a className="feed-link" href={item.link.url} target="_blank" rel="noreferrer">
            <span className="feed-link-t">{item.link.title}</span>
            <span className="feed-link-s"><Icon name="globe" size={12} />{item.link.site || hostOf(item.link.url)}</span>
          </a>
        ) : null}
        <div className="feed-actions">
          <button className="feed-act" onClick={() => void chatAboutFeed(item)}>
            <Icon name="reply" size={15} /><span>{t("聊聊")}</span>
          </button>
          <button
            className={`feed-act${starred ? " on" : ""}`}
            aria-pressed={starred}
            onClick={() => void toggleStar({ kind: "feed", id: item.id }, item.id)}
          >
            <Icon name={starred ? "starFilled" : "star"} size={15} /><span>{starred ? t("已收藏") : t("收藏")}</span>
          </button>
          <button className="feed-act" onClick={() => void setFeedReaction(item.id, "less")}>
            <Icon name="eyeoff" size={15} /><span>{t("不感兴趣")}</span>
          </button>
        </div>
      </div>
    </article>
  );
}

/** 手机首页「全部」里的那一节：最新三条，紧凑的样子；右边「全部」跳到「动态」那一档。 */
export function FeedSection() {
  const s = useApp();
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
              {assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={28} /> : null}
              <span className="feed-mini-main">
                <span className="feed-mini-head">
                  <span className="feed-name">{assistant?.name ?? item.assistantId}</span>
                  <span className="feed-time">{fmtWhen(item.at)}</span>
                  {item.unread ? <span className="feed-new" role="img" aria-label={t("没看过")} /> : null}
                </span>
                <span className="feed-mini-text">{item.text}</span>
              </span>
              {item.image ? <img className="feed-mini-img" src={item.image} alt="" loading="lazy" /> : null}
            </button>
          );
        })}
      </div>
    </>
  );
}
