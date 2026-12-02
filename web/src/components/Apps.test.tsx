import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppLogLine, AppSummary, AssistantSummary } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [] as AssistantSummary[],
  apps: [] as AppSummary[],
  appsError: null as string | null,
  appsFilter: null as string | null,
  openAppId: null as string | null,
  appLog: null as AppLogLine[] | null,
}));

vi.mock("../store.ts", () => ({
  MOCK: false,
  useApp: () => state,
  closeApp: vi.fn(), controlApp: vi.fn(), deleteApp: vi.fn(), goHome: vi.fn(), openApp: vi.fn(),
  setAppPublic: vi.fn(), setAppsFilter: vi.fn(), setNotice: vi.fn(), showAppInChat: vi.fn(),
}));
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span className="avatar" /> }));
vi.mock("./SettingsParts.tsx", () => ({ SetNavHead: ({ title }: { title: string }) => <div>{title}</div> }));

import { AppCard, AssistantApps, Apps } from "./Apps.tsx";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const apps: AppSummary[] = [
  { id: "notes", name: "共享笔记", summary: "几个人一起记的笔记。", assistantId: "hob", status: "stopped", since: ago(600), web: { public: false } },
  { id: "daka", name: "每日打卡", summary: "点一下记今天。", assistantId: "hob", status: "running", since: ago(3 * 1440), web: { public: true } },
  { id: "watch", name: "降价提醒", summary: "盯着价格。", assistantId: "hob", status: "failed", since: ago(40) },
];

beforeEach(() => {
  state.assistants = [{ id: "hob", name: "Hob", duty: "", primary: true, createdAt: "2026-01-01" }] as AssistantSummary[];
  state.apps = apps;
  state.appsError = null;
  state.openAppId = null;
  state.appLog = null;
});

describe("应用", () => {
  it("列表里运行中的排前面，带网页的写地址，公开的有标记", () => {
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html.indexOf("每日打卡")).toBeLessThan(html.indexOf("降价提醒"));
    expect(html.indexOf("降价提醒")).toBeLessThan(html.indexOf("共享笔记"));
    expect(html).toContain("/apps/daka");
    expect(html).toContain("公开");
    expect(html).not.toContain("/apps/watch");
  });

  it("打开一个带网页的：有地址、谁能打开和网页本身，下面是输出", () => {
    state.openAppId = "daka";
    state.appLog = [{ at: ago(5), text: "GET / 200" }, { at: ago(1), text: "boom", err: true }];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("谁能打开");
    expect(html).toContain('src="/apps/daka/"');
    expect(html).toContain("运行了 3 天");
    expect(html).toContain("app-log-line bad");
  });

  it("只在后台跑的没有网页，出错的写出错时间", () => {
    state.openAppId = "watch";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow />);
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("谁能打开");
    expect(html).toContain("出错");
    expect(html).toContain("还没有输出。");
  });

  it("对话里的卡片：带网页的有预览和地址，后台的写最近一行输出，删掉的说已删除", () => {
    state.apps = [...apps, { ...apps[2]!, id: "w2", last: { at: ago(1), text: "相机 ¥5,299，没变" } }];
    expect(renderToStaticMarkup(<AppCard appId="daka" fresh={false} itemId="i1" />)).toContain("appcard-shot");
    expect(renderToStaticMarkup(<AppCard appId="w2" fresh={false} itemId="i2" />)).toContain("相机 ¥5,299，没变");
    expect(renderToStaticMarkup(<AppCard appId="gone" fresh={false} itemId="i3" />)).toContain("应用已删除");
  });

  it("助手资料栏里列出这个助手负责的应用", () => {
    const html = renderToStaticMarkup(<AssistantApps assistantId="hob" />);
    expect(html).toContain("每日打卡");
    expect(html).toContain("降价提醒");
  });
});
