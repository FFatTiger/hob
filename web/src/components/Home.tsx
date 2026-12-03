// 桌面首页：没打开对话时中间这一块。上面是主助手、问候、一句概况、跟主助手说话的输入框，
// 下面接着输入框排正在发生的事（等你确认、正在做、今天、应用）；左栏已经列过的助手、任务、定时不在这里重复。
import { useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { homeGroups } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { select, send, useApp } from "../store.ts";
import { sendName } from "./Chat.tsx";
import { HomeFeed } from "./HomeFeed.tsx";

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
  const input = useRef<HTMLTextAreaElement>(null);
  const primary = s.assistants.find((a) => a.primary) ?? s.assistants[0];
  const g = homeGroups(s);
  const waiting = g.asks.length;
  const summary = [waiting ? t("{n} 件等你确认", { n: waiting }) : "", g.live.length ? t("{n} 件进行中", { n: g.live.length }) : ""].filter(Boolean).join(" · ") || t("现在没有要你处理的事");
  // 在首页说的话发给主助手，发完进它的对话
  const ask = () => {
    const body = text.trim();
    if (!body || !primary) return;
    void select(primary.id);
    setDraft("");
    void send(body);
  };
  // 底下给的例子只填进输入框，不替用户发出去
  const pick = (example: string) => {
    setDraft(example);
    input.current?.focus();
  };

  return (
    <main className="home">
      <div className="home-in">
        {primary ? <Avatar assistantId={primary.id} sprite={primary.sprite} size={72} motion="home" /> : null}
        <h1>{greeting()}</h1>
        <p className="home-sum">{summary}</p>
        <div className="comp home-ask">
          <div className="comp-main">
            <textarea
              ref={input}
              className="ta"
              rows={1}
              value={text}
              placeholder={t("有事跟{assistant}说，它来安排", { assistant: sendName(primary?.name ?? "Hob") })}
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
        <HomeFeed onPick={pick} />
      </div>
    </main>
  );
}
