// 桌面首页：没打开对话时中间这一块。上面是问候和输入框，输入框左上角换这句话发给哪个助手；
// 下面是用户自己排的模块（HomeBoard），右上角「编辑首页」进去拖动、收起、加回。
// 左栏已经列过的助手、任务、定时不在这里重复成列表。
import { useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { homeGroups } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { select, send, useApp } from "../store.ts";
import { sendName } from "./Chat.tsx";
import { HomeBoard } from "./HomeBoard.tsx";
import { Select } from "./Select.tsx";

function greeting(hour = new Date().getHours()): string {
  if (hour < 6) return t("夜深了");
  if (hour < 11) return t("早上好");
  if (hour < 13) return t("中午好");
  if (hour < 18) return t("下午好");
  return t("晚上好");
}

export function Home() {
  const s = useApp();
  const [text, setDraft] = useState("");
  const [to, setTo] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const primary = s.assistants.find((a) => a.primary) ?? s.assistants[0];
  // 发给谁：默认主助手；在左上角换了、或者点了推荐里别的助手那一句，就发给那个助手
  const target = s.assistants.find((a) => a.id === to) ?? primary;
  const g = homeGroups(s);
  const waiting = g.asks.length;
  const summary = [waiting ? t("{n} 件等你确认", { n: waiting }) : "", g.live.length ? t("{n} 件进行中", { n: g.live.length }) : ""].filter(Boolean).join(" · ") || t("现在没有要你处理的事");
  // 发完进那个助手的主对话
  const ask = () => {
    const body = text.trim();
    if (!body || !target) return;
    void select(target.id);
    setDraft("");
    void send(body);
  };
  const pick = (assistantId: string, example: string) => {
    setTo(assistantId);
    setDraft(example);
    input.current?.focus();
  };
  // 主助手在前，收起的助手排在最后
  const options = [...s.assistants]
    .sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)) || Number(Boolean(a.hidden)) - Number(Boolean(b.hidden)))
    .map((a) => ({ value: a.id, label: a.name, meta: a.duty, icon: <Avatar assistantId={a.id} sprite={a.sprite} size={20} /> }));

  return (
    <main className={`home${editing ? " editing" : ""}`}>
      <div className="home-in">
        <button className={`home-edit${editing ? " on" : ""}`} onClick={() => setEditing(!editing)}>
          {editing ? t("完成") : <><Icon name="edit" size={14} />{t("编辑首页")}</>}
        </button>
        {target ? <span className="home-av" key={target.id}><Avatar assistantId={target.id} sprite={target.sprite} size={64} motion="home" /></span> : null}
        <h1>{greeting()}</h1>
        <p className="home-sum">{summary}</p>
        <div className="comp home-ask">
          {target ? (
            <div className="home-to">
              <Select
                className="home-who"
                value={target.id}
                onChange={(id) => { setTo(id); input.current?.focus(); }}
                options={options}
                aria-label={t("发给哪个助手")}
              />
            </div>
          ) : null}
          <div className="comp-main">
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
                  ask();
                }
              }}
            />
            <button className="sendbtn" title={t("发送")} disabled={!text.trim()} onClick={ask}>
              <Icon name="send" size={17} />
            </button>
          </div>
        </div>
        <HomeBoard editing={editing} onPick={pick} />
      </div>
    </main>
  );
}
