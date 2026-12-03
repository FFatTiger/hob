import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppLogLine, AppSummary, AssistantSummary } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [] as AssistantSummary[],
  apps: [] as AppSummary[],
  appsError: null as string | null,
  appsFilter: null as string | null,
  openAppId: null as string | null,
  appLog: null as AppLogLine[] | null,
  appKey: null as { id: string; key: string; url?: string } | null,
  appsProbe: null as { ok: boolean; at: string; error?: string } | null,
}));

vi.mock("../store.ts", () => ({
  MOCK: false,
  useApp: () => state,
  closeApp: vi.fn(), controlApp: vi.fn(), deleteApp: vi.fn(), goHome: vi.fn(), openApp: vi.fn(),
  openSettingsSection: vi.fn(), probeApps: vi.fn(),
  setAppAccess: vi.fn(), setAppsFilter: vi.fn(), setNotice: vi.fn(), showAppInChat: vi.fn(), loadAppKey: vi.fn(), resetAppKey: vi.fn(),
}));
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span className="avatar" /> }));
vi.mock("./SettingsParts.tsx", () => ({ SetNavHead: ({ title }: { title: string }) => <div>{title}</div> }));

import { AppCard, AssistantApps, Apps } from "./Apps.tsx";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const apps: AppSummary[] = [
  { id: "notes", name: "共享笔记", summary: "几个人一起记的笔记。", assistantId: "hob", status: "stopped", since: ago(600), web: { access: "key" }, url: "https://notes.apps.example.com/" },
  { id: "daka", name: "每日打卡", summary: "点一下记今天。", assistantId: "hob", status: "running", since: ago(3 * 1440), web: { access: "public" }, url: "https://apps.example.com/daka/" },
  { id: "orders", name: "小店订单", summary: "一直接着网店推来的订单。", assistantId: "hob", status: "failed", since: ago(40) },
  { id: "stock", name: "库存盘点", summary: "扫一件记一件。", assistantId: "hob", status: "running", since: ago(3 * 1440), web: { access: "private" }, unavailable: "应用端口 30149 没对外开放。" },
];

beforeEach(() => {
  // 浏览器里才有 location：测试里给一个 Hob 的源，用来判断应用能不能嵌
  vi.stubGlobal("location", { origin: "https://hob.example.com" });
  state.assistants = [{ id: "hob", name: "Hob", duty: "", primary: true, createdAt: "2026-01-01" }] as AssistantSummary[];
  state.apps = apps;
  state.appsError = null;
  state.openAppId = null;
  state.appLog = null;
  state.appKey = null;
  state.appsProbe = null;
});

afterEach(() => { vi.unstubAllGlobals(); });

describe("应用", () => {
  it("列表里运行中的排前面，带网页的写地址，公开的和凭密钥的有标记", () => {
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html.indexOf("每日打卡")).toBeLessThan(html.indexOf("小店订单"));
    expect(html.indexOf("小店订单")).toBeLessThan(html.indexOf("共享笔记"));
    expect(html).toContain("apps.example.com/daka");
    expect(html).toContain("公开");
    expect(html).toContain("凭密钥");
    expect(html).not.toContain("/apps/orders");
  });

  it("地址算不出来的写「地址打不开」，不放网址", () => {
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("地址打不开");
    expect(html).not.toContain("stock.apps");
  });

  it("打开一个带网页的：有地址、谁能打开和网页本身，下面是输出", () => {
    state.openAppId = "daka";
    state.appLog = [{ at: ago(5), text: "GET / 200" }, { at: ago(1), text: "boom", err: true }];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("谁能打开");
    expect(html).toContain('src="https://apps.example.com/daka/"');
    expect(html).toContain("allow-same-origin");
    expect(html).toContain("运行了 3 天");
    expect(html).toContain("app-log-line bad");
  });

  it("地址打不开时不嵌网页，写出原因，按钮换成「地址打不开」", () => {
    state.openAppId = "stock";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).not.toContain("<iframe");
    expect(html).toContain("应用端口 30149 没对外开放。");
    expect(html).toContain("地址打不开");
    expect(html).toContain("去设置里看怎么配");
  });

  it("探测不通时，地址好的应用也换成「地址打不开」", () => {
    state.openAppId = "daka";
    state.appLog = [];
    state.appsProbe = { ok: false, at: new Date().toISOString(), error: "连接超时" };
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).not.toContain("<iframe");
    expect(html).toContain("连接超时");
  });

  it("应用和 Hob 不在同一个站点时不嵌，改成新窗口打开", () => {
    state.apps = [...apps, { id: "far", name: "别处的应用", summary: "", assistantId: "hob", status: "running", since: ago(10), web: { access: "public" }, url: "https://far.other.net/" }];
    state.openAppId = "far";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).not.toContain("<iframe");
    expect(html).toContain("在新窗口打开");
  });

  it("只在后台跑的没有网页，出错的写出错时间", () => {
    state.openAppId = "orders";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow />);
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("谁能打开");
    expect(html).toContain("出错");
    expect(html).toContain("还没有输出。");
  });

  it("对话里的卡片：带网页的有预览和地址，后台的写最近一行输出，删掉的说已删除", () => {
    state.apps = [...apps, { ...apps[2]!, id: "w2", last: { at: ago(1), text: "订单 #2141 ¥128" } }];
    expect(renderToStaticMarkup(<AppCard appId="daka" fresh={false} itemId="i1" />)).toContain("appcard-shot");
    expect(renderToStaticMarkup(<AppCard appId="w2" fresh={false} itemId="i2" />)).toContain("订单 #2141 ¥128");
    expect(renderToStaticMarkup(<AppCard appId="stock" fresh={false} itemId="i4" />)).toContain("地址打不开");
    expect(renderToStaticMarkup(<AppCard appId="gone" fresh={false} itemId="i3" />)).toContain("应用已删除");
  });

  it("助手资料栏里列出这个助手负责的应用", () => {
    const html = renderToStaticMarkup(<AssistantApps assistantId="hob" />);
    expect(html).toContain("每日打卡");
    expect(html).toContain("小店订单");
  });

  it("谁能打开是三段：只有我、有密钥的人、任何人；公开的那个选在第三段，没有密钥那组", () => {
    state.openAppId = "daka";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("只有我");
    expect(html).toContain("有密钥的人");
    expect(html).toContain("任何人");
    expect(html).toMatch(/--seg-count:3/);
    expect(html).toMatch(/--seg-index:2/);
    expect(html).not.toContain("复制带密钥的链接");
  });

  it("有密钥的人：下面多一组，密钥默认打码、不写出密钥本身，有复制链接和换密钥两个按钮", () => {
    state.openAppId = "notes";
    state.appLog = [];
    state.appKey = { id: "notes", key: "k2Jf9QxLmZ8wY3vR7tN1bC4dE6gH0pSa", url: "https://notes.apps.example.com/?hob_key=k2Jf9QxLmZ8wY3vR7tN1bC4dE6gH0pSa" };
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toMatch(/--seg-index:1/);
    expect(html).toContain("访问密钥");
    expect(html).toContain("复制带密钥的链接");
    expect(html).toContain("换一个密钥");
    expect(html).toContain("•".repeat(32));
    expect(html).not.toContain("k2Jf9QxLmZ8wY3vR7tN1bC4dE6gH0pSa");
  });

  it("对话里的卡片也标出公开和凭密钥", () => {
    expect(renderToStaticMarkup(<AppCard appId="daka" fresh={false} itemId="i1" />)).toContain("公开");
    expect(renderToStaticMarkup(<AppCard appId="notes" fresh={false} itemId="i2" />)).toContain("凭密钥");
    expect(renderToStaticMarkup(<AppCard appId="stock" fresh={false} itemId="i3" />)).not.toContain("凭密钥");
  });
});
