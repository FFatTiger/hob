import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppLogLine, AppSummary, AssistantSummary, GroupSummary } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [] as AssistantSummary[],
  assistantTopics: [] as { id: string; name: string }[],
  groups: [] as GroupSummary[],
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
  closeApp: vi.fn(), controlApp: vi.fn(), deleteApp: vi.fn(), getAppsListScroll: () => 0, goHome: vi.fn(), openApp: vi.fn(),
  openSettingsSection: vi.fn(), probeApps: vi.fn(),
  setAppAccess: vi.fn(), setAppAutostart: vi.fn(), setAppsFilter: vi.fn(), setAppsListScroll: vi.fn(), setNotice: vi.fn(), showAppInChat: vi.fn(), loadAppKey: vi.fn(), resetAppKey: vi.fn(),
}));
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span className="avatar" /> }));
vi.mock("./SettingsParts.tsx", () => ({ SetNavHead: ({ title }: { title: string }) => <div>{title}</div> }));

import { AppCard, appsInPlace, AssistantApps, Apps } from "./Apps.tsx";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const apps: AppSummary[] = [
  { id: "notes", name: "共享笔记", summary: "几个人一起记的笔记。", assistantId: "hob", status: "stopped", since: ago(600), autostart: true, web: { access: "key" }, url: "https://notes.apps.example.com/" },
  { id: "daka", name: "每日打卡", summary: "点一下记今天。", assistantId: "hob", status: "running", since: ago(3 * 1440), autostart: true, web: { access: "public" }, url: "https://apps.example.com/daka/" },
  { id: "orders", name: "小店订单", summary: "一直接着网店推来的订单。", assistantId: "hob", status: "failed", since: ago(40), autostart: true },
  { id: "stock", name: "库存盘点", summary: "扫一件记一件。", assistantId: "hob", status: "running", since: ago(3 * 1440), autostart: true, web: { access: "private" }, unavailable: "应用端口 30149 没对外开放。" },
];
const groups: GroupSummary[] = [
  { id: "g-home", name: "家里机器", purpose: "", ownerId: "hob", members: ["hob", "house"], createdAt: "2026-01-01", unread: 0, busy: [] },
  { id: "g-nas", name: "备份脚本", purpose: "", ownerId: "hob", members: ["hob", "house"], createdAt: "2026-01-01", parentId: "g-home", unread: 0, busy: [] },
];
const placed: AppSummary[] = [
  ...apps,
  { id: "nas-panel", name: "状态板", summary: "", assistantId: "house", status: "running", since: ago(50), autostart: true, place: { groupId: "g-home" }, web: { access: "private" }, url: "https://apps.example.com/nas-panel/" },
  { id: "backup", name: "备份进度", summary: "", assistantId: "hob", status: "running", since: ago(30), autostart: true, place: { groupId: "g-nas" } },
  { id: "packlist", name: "打包清单", summary: "", assistantId: "hob", status: "stopped", since: ago(20), autostart: false, place: { topicId: "tp-move" } },
];

beforeEach(() => {
  // 浏览器里才有 location：测试里给一个 Hob 的源，用来判断应用能不能嵌
  vi.stubGlobal("location", { origin: "https://hob.example.com" });
  state.assistants = [{ id: "hob", name: "Hob", duty: "", primary: true, createdAt: "2026-01-01" }, { id: "house", name: "家里 NAS", duty: "", primary: false, createdAt: "2026-01-01" }] as AssistantSummary[];
  state.groups = [];
  state.assistantTopics = [];
  state.apps = apps;
  state.appsError = null;
  state.openAppId = null;
  state.appLog = null;
  state.appKey = null;
  state.appsProbe = null;
  state.appsFilter = null;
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
    state.apps = [...apps, { id: "far", name: "别处的应用", summary: "", assistantId: "hob", status: "running", since: ago(10), autostart: true, web: { access: "public" }, url: "https://far.other.net/" }];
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

  it("右栏「应用」页签：主对话只列 place 为空的，话题只列自己的，群列群里的（综合连话题一起）", () => {
    const ids = (list: AppSummary[]) => list.map((app) => app.id);
    expect(ids(appsInPlace(placed, { assistantId: "hob" }, groups))).toEqual(["daka", "stock", "orders", "notes"]);
    expect(ids(appsInPlace(placed, { assistantId: "hob", topicId: "tp-move" }, groups))).toEqual(["packlist"]);
    expect(ids(appsInPlace(placed, { assistantId: "house", topicId: "tp-move" }, groups))).toEqual([]);
    expect(ids(appsInPlace(placed, { assistantId: "g-home", groupId: "g-home" }, groups))).toEqual(["nas-panel", "backup"]);
    expect(ids(appsInPlace(placed, { assistantId: "g-nas", groupId: "g-nas" }, groups))).toEqual(["backup"]);
    // 右栏里群的应用每行带助手名；手动启动的有标记
    const html = renderToStaticMarkup(<AssistantApps apps={appsInPlace(placed, { assistantId: "g-home", groupId: "g-home" }, groups)} showAssistant />);
    expect(html).toContain("家里 NAS");
    expect(html).toContain("状态板");
  });

  it("应用页每行写它在哪：群名、话题名；手动启动的有标记；左栏可按群筛，选了助手连话题里的一起列", () => {
    state.apps = placed;
    state.groups = groups;
    state.assistantTopics = [{ id: "tp-move", name: "下月搬家" }];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("家里机器");
    expect(html).toContain("备份脚本");
    expect(html).toContain("下月搬家");
    expect(html).toContain("手动启动");
    expect(html).not.toContain("tp-move");
    state.appsFilter = "g-home";
    const filtered = renderToStaticMarkup(<Apps narrow={false} />);
    expect(filtered).toContain("状态板");
    expect(filtered).toContain("备份进度");
    expect(filtered).not.toContain("每日打卡");
    state.appsFilter = "hob";
    const mine = renderToStaticMarkup(<Apps narrow={false} />);
    expect(mine).toContain("每日打卡");
    expect(mine).toContain("打包清单");
    expect(mine).not.toContain("状态板");
  });

  it("打开的应用有「Hob 启动时自动运行」开关，照 autostart 开或关", () => {
    state.apps = placed;
    state.openAppId = "packlist";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("Hob 启动时自动运行");
    expect(html).toContain('role="switch" aria-checked="false"');
    expect(html).toContain("tog off");
    state.openAppId = "daka";
    expect(renderToStaticMarkup(<Apps narrow={false} />)).toContain('role="switch" aria-checked="true"');
  });

  it("助手资料栏里列出这个助手负责的应用", () => {
    const html = renderToStaticMarkup(<AssistantApps apps={appsInPlace(apps, { assistantId: "hob" })} />);
    expect(html).toContain("每日打卡");
    expect(html).toContain("小店订单");
  });

  it("谁能打开是三段：只有我、有密钥的人、任何人；公开的那个选在第三段，没有密钥那组", () => {
    state.openAppId = "daka";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("只有我");
    expect(html).toContain("凭密钥");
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
    expect(html).toContain("•".repeat(20));
    expect(html).not.toContain("k2Jf9QxLmZ8wY3vR7tN1bC4dE6gH0pSa");
  });

  it("对话里的卡片也标出公开和凭密钥", () => {
    expect(renderToStaticMarkup(<AppCard appId="daka" fresh={false} itemId="i1" />)).toContain("公开");
    expect(renderToStaticMarkup(<AppCard appId="notes" fresh={false} itemId="i2" />)).toContain("凭密钥");
    expect(renderToStaticMarkup(<AppCard appId="stock" fresh={false} itemId="i3" />)).not.toContain("凭密钥");
  });
});
