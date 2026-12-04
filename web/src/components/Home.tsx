// 桌面首页：没打开对话时中间这一块。上面一行是问候和摘要，下面是输入框；
// 输入框左上角换这句话发给哪个助手，正下方几颗推荐胶囊，点了直接把那句话发给那个助手。
// 再往下是用户自己排的模块（HomeBoard），右上角「编辑首页」进去拖动、收起、加回。
// 左栏已经列过的助手、任务、定时不在这里重复成列表。
import { useLayoutEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary } from "../../../shared/types.ts";
import { homeGroups, homeSuggestions, type HomeModuleId, type HomeSuggestion } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { select, send, useApp } from "../store.ts";
import { examples, sendName } from "./Chat.tsx";
import { HomeBoard } from "./HomeBoard.tsx";
import { Select } from "./Select.tsx";

function greeting(hour = new Date().getHours()): string {
  if (hour < 6) return t("夜深了");
  if (hour < 11) return t("早上好");
  if (hour < 13) return t("中午好");
  if (hour < 18) return t("下午好");
  return t("晚上好");
}

export function Home({ mobile }: { mobile?: boolean }) {
  const s = useApp();
  const [text, setDraft] = useState("");
  const [to, setTo] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const primary = s.assistants.find((a) => a.primary) ?? s.assistants[0];
  // 发给谁：默认主助手；在输入框里换了、或者点了推荐里别的助手那一句，就发给那个助手
  const target = s.assistants.find((a) => a.id === to) ?? primary;
  const g = homeGroups(s);
  const waiting = g.asks.length;
  const live = g.live.length;
  // 一句话发出去：换成那个助手、进它的主对话（和输入框回车同一条路）
  const ask = (assistantId: string, body: string) => {
    const line = body.trim();
    if (!line) return;
    void select(assistantId);
    void send(line);
  };
  const submit = () => {
    if (!target) return;
    ask(target.id, text);
    setDraft("");
    input.current?.focus();
  };
  // 摘要里点「几件等你处理」就滚到那个模块（数的是下面「等你处理」模块的卡数，和它的翻页对得上）（不喜欢动画的人直接跳过去）
  const reveal = (id: HomeModuleId) => page.current?.querySelector(`[data-module="${id}"]`)?.scrollIntoView({
    block: "start",
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
  });
  // 输入框平时一行高，打完一行跟着长高，到 6 行左右就不再长（里面自己滚）
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [text]);
  // 主助手在前，收起的助手排在最后
  const options = [...s.assistants]
    .sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)) || Number(Boolean(a.hidden)) - Number(Boolean(b.hidden)))
    .map((a) => ({ value: a.id, label: a.name, meta: a.duty, icon: <Avatar assistantId={a.id} sprite={a.sprite} size={20} /> }));
  const suggestions = homeSuggestions(s.assistants, examples());

  return (
    <main className={`home${editing ? " editing" : ""}`}>
      <div className="home-in" ref={page}>
        <div className="home-head">
          <div className="home-hi">
            <h1>{greeting()}</h1>
            <p className="home-sum">
              {waiting ? <button onClick={() => reveal("asks")}>{t("{n} 件等你处理", { n: waiting })}</button> : null}
              {waiting && live ? <span className="home-dot">·</span> : null}
              {live ? <button onClick={() => reveal("live")}>{t("{n} 件进行中", { n: live })}</button> : null}
              {!waiting && !live ? <span>{t("现在没有要你处理的事")}</span> : null}
            </p>
          </div>
          {/* 手机上不排首页：不出现「编辑首页」，模块按存的排布一列往下排 */}
          {mobile ? null : (
            <button className={`home-edit${editing ? " on" : ""}`} onClick={() => setEditing(!editing)}>
              {editing ? t("完成") : <><Icon name="edit" size={14} />{t("编辑首页")}</>}
            </button>
          )}
        </div>
        <div className="comp home-ask">
          <div className="comp-main">
            {target ? (
              <Select
                className="home-who"
                value={target.id}
                onChange={(id) => { setTo(id); input.current?.focus(); }}
                options={options}
                aria-label={t("发给哪个助手")}
              />
            ) : null}
            <textarea
              ref={input}
              className="ta"
              rows={1}
              value={text}
              placeholder={target?.primary ? t("有事跟{assistant}说，它来安排", { assistant: sendName(target.name) }) : t("有事跟{assistant}说", { assistant: sendName(target?.name ?? "Hob") })}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            <button className="sendbtn" title={t("发送")} disabled={!text.trim()} onClick={submit}>
              <Icon name="send" size={17} />
            </button>
          </div>
        </div>
        <HomeSuggest items={suggestions} assistants={s.assistants} onSend={(item) => ask(item.assistantId, item.text)} />
        <HomeBoard editing={editing} />
      </div>
    </main>
  );
}

/** 输入框下面的推荐胶囊：一行，小头像加一句话；点一下直接把这句话发给那个助手，没有推荐就整行不出现。 */
export function HomeSuggest({ items, assistants, onSend }: { items: HomeSuggestion[]; assistants: AssistantSummary[]; onSend: (item: HomeSuggestion) => void }) {
  if (!items.length) return null;
  return (
    <div className="home-sug">
      {items.map((item) => {
        const owner = assistants.find((a) => a.id === item.assistantId);
        return (
          <button key={`${item.assistantId}|${item.text}`} className="sg" data-assistant={item.assistantId} title={owner?.name ?? item.assistantId} onClick={() => onSend(item)}>
            <Avatar assistantId={item.assistantId} sprite={owner?.sprite ?? "hob"} size={18} />
            <span className="sg-text">{item.text}</span>
          </button>
        );
      })}
    </div>
  );
}
