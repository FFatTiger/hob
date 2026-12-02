// 演示数据：应用和动态（票 326）。只在 ?mock=1 里用。
import type { AppLogLine, AppSummary, FeedItem } from "../../shared/types.ts";

type When = (daysAgo: number, h: number, m?: number) => string;
type Ago = (minutes: number) => string;

/** 演示用的 Hob 域名：地址栏里显示它，不显示开发服务器的 localhost。 */
export const MOCK_HOST = "hob.example.com";

const BASE = `<meta name="viewport" content="width=device-width,initial-scale=1"><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1d1d1f;--mute:#8a8a8e;--soft:#f2f2f4;--on:#1d1d1f;--on-fg:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#1c1c1e;--fg:#f2f2f4;--mute:#8e8e93;--soft:#2c2c2e;--on:#f2f2f4;--on-fg:#1c1c1e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,"PingFang SC","Noto Sans SC",sans-serif}
main{max-width:440px;margin:0 auto;padding:28px 20px 40px}h1{font-size:22px;margin:0}small,.mute{color:var(--mute);font-size:13px}
</style>`;

/** 打卡页：三件每天做的事，点一下记今天，下面是这个月的格子。 */
function dakaHtml(): string {
  const days = Array.from({ length: 30 }, (_, i) => i < 27 && ![4, 11, 12, 19].includes(i));
  const cells = days.map((on, i) => `<i class="${on ? "on" : ""}${i === 26 ? " today" : ""}"></i>`).join("");
  const habit = (name: string, streak: number, done: boolean) => `<button class="h${done ? " done" : ""}"><span><b>${name}</b><small>连续 ${streak} 天</small></span><em>${done ? "✓" : ""}</em></button>`;
  return `${BASE}<style>
.top{display:flex;align-items:baseline;justify-content:space-between}.big{font-size:44px;font-weight:700;margin:22px 0 2px;letter-spacing:-1px}
.list{display:grid;gap:10px;margin:26px 0}.h{display:flex;align-items:center;justify-content:space-between;width:100%;padding:14px 16px;border:0;border-radius:14px;background:var(--soft);color:inherit;font:inherit;text-align:left}
.h span{display:grid}.h em{width:28px;height:28px;border-radius:50%;background:var(--bg);display:grid;place-items:center;font-style:normal;font-weight:700}
.h.done em{background:var(--on);color:var(--on-fg)}.grid{display:grid;grid-template-columns:repeat(10,1fr);gap:6px;margin-top:10px}
.grid i{aspect-ratio:1;border-radius:6px;background:var(--soft)}.grid i.on{background:var(--on);opacity:.85}.grid i.today{outline:2px solid var(--on);outline-offset:2px}
</style><main><div class="top"><h1>每日打卡</h1><small>11 月</small></div>
<div class="big">23 天</div><div class="mute">这个月打了卡的日子</div>
<div class="list">${habit("跑步 3 公里", 6, true)}${habit("读书 30 分钟", 15, true)}${habit("十一点前睡", 2, false)}</div>
<small>这个月</small><div class="grid">${cells}</div></main>`;
}

/** 家庭账本：这个月花了多少、按类分，记一笔的输入框。 */
function ledgerHtml(): string {
  const row = (name: string, amount: string, pct: number) => `<div class="r"><span>${name}</span><span class="bar"><i style="width:${pct}%"></i></span><b>${amount}</b></div>`;
  return `${BASE}<style>
.sum{display:flex;gap:10px;margin:22px 0}.sum div{flex:1;padding:14px;border-radius:14px;background:var(--soft)}.sum b{display:block;font-size:20px}
.r{display:grid;grid-template-columns:56px 1fr 72px;align-items:center;gap:10px;padding:8px 0}.r b{text-align:right;font-weight:600}
.bar{height:8px;border-radius:4px;background:var(--soft);overflow:hidden}.bar i{display:block;height:100%;background:var(--on);opacity:.8}
form{display:flex;gap:8px;margin-top:22px}input{flex:1;min-width:0;padding:11px 14px;border:0;border-radius:12px;background:var(--soft);color:inherit;font:inherit}
button{padding:0 16px;border:0;border-radius:12px;background:var(--on);color:var(--on-fg);font:inherit}
</style><main><h1>家庭账本</h1><div class="sum"><div><small>这个月花了</small><b>¥ 6,482</b></div><div><small>还能花</small><b>¥ 1,518</b></div></div>
${row("吃饭", "2,310", 82)}${row("房租水电", "2,150", 76)}${row("交通", "640", 23)}${row("孩子", "860", 31)}${row("其他", "522", 19)}
<form><input placeholder="晚饭 86"><button type="button">记一笔</button></form></main>`;
}

/** 出行计划：三天的安排，给同行的人看，不用登录。 */
function tripHtml(): string {
  const day = (title: string, items: string[]) => `<section><h2>${title}</h2>${items.map((item) => `<p>${item}</p>`).join("")}</section>`;
  return `${BASE}<style>
section{margin-top:24px}h2{font-size:15px;margin:0 0 8px}p{margin:0;padding:10px 14px;border-radius:12px;background:var(--soft)}p+p{margin-top:6px}
</style><main><h1>海边三天</h1><div class="mute">12 月 6 日 – 8 日 · 4 个人</div>
${day("周五", ["14:20 到站，打车去民宿，二十分钟", "晚饭在码头边，订了 18:30"])}
${day("周六", ["早上骑车绕湾，租车点九点开门", "下午退潮，去礁石那边看小螃蟹", "晚上自己做饭，菜单在群里"])}
${day("周日", ["睡到自然醒，十二点前退房", "16:05 的车回，提前半小时到站"])}</main>`;
}

const PREVIEWS: Record<string, () => string> = { daka: dakaHtml, ledger: ledgerHtml, trip: tripHtml };

/** 带网页的演示应用打开时显示的整页 HTML。 */
export function mockAppHtml(id: string): string | undefined {
  return PREVIEWS[id]?.();
}

/** 六个演示应用：三个带网页（一个公开），三个只在后台跑（运行中、已停止、出错各一个）。 */
export function demoApps(at: When, ago: Ago): AppSummary[] {
  return [
    { id: "daka", name: "每日打卡", summary: "三件每天做的事，点一下记今天，月底看格子。", assistantId: "hob", status: "running", since: at(3, 21, 40), web: { public: false } },
    { id: "price-watch", name: "降价提醒", summary: "盯着三样东西的价格，低过心里价就告诉你。", assistantId: "coin", status: "running", since: at(5, 10, 5) },
    { id: "trip", name: "海边三天", summary: "这趟出门的安排，同行的人打开就能看。", assistantId: "travel", status: "running", since: at(1, 18, 12), web: { public: true } },
    { id: "ledger", name: "家庭账本", summary: "两个人一起记账，按类看这个月花了多少。", assistantId: "coin", status: "running", since: at(12, 9, 30), web: { public: false } },
    { id: "news-digest", name: "订阅摘要", summary: "每小时把订阅的几个网站过一遍，挑出新文章。", assistantId: "bird", status: "failed", since: ago(40) },
    { id: "photo-dedupe", name: "照片去重", summary: "把相册里重复的照片挪进一个文件夹，等你过目再删。", assistantId: "house", status: "stopped", since: at(1, 2, 18) },
  ];
}

/** 每个演示应用最近的输出。 */
export function demoAppLog(id: string, at: When, ago: Ago): AppLogLine[] {
  const lines: Record<string, AppLogLine[]> = {
    daka: [
      { at: at(3, 21, 40), text: "listening on /apps/daka" },
      { at: at(0, 7, 12), text: "check-in: 跑步 3 公里" },
      { at: at(0, 8, 3), text: "check-in: 读书 30 分钟" },
      { at: ago(26), text: "GET / 200" },
    ],
    "price-watch": [
      { at: ago(95), text: "相机 ¥5,299，心里价 ¥4,800，没到" },
      { at: ago(95), text: "耳机 ¥899，心里价 ¥799，没到" },
      { at: ago(65), text: "相机 ¥5,299，没变" },
      { at: ago(35), text: "耳机 ¥769，低过心里价，已经告诉你" },
      { at: ago(5), text: "相机 ¥5,299，没变" },
    ],
    trip: [
      { at: at(1, 18, 12), text: "listening on /apps/trip" },
      { at: ago(180), text: "GET / 200" },
      { at: ago(42), text: "GET / 200" },
    ],
    ledger: [
      { at: at(12, 9, 30), text: "listening on /apps/ledger" },
      { at: ago(300), text: "add: 买菜 126" },
      { at: ago(90), text: "add: 加油 300" },
    ],
    "news-digest": [
      { at: ago(160), text: "检查 6 个网站，新文章 4 篇" },
      { at: ago(100), text: "检查 6 个网站，新文章 1 篇" },
      { at: ago(41), text: "feeds.example.test: 连接超时（30 秒）", err: true },
      { at: ago(40), text: "重试 3 次都没连上，退出", err: true },
    ],
    "photo-dedupe": [
      { at: at(1, 0, 2), text: "开始扫描：12,480 张" },
      { at: at(1, 1, 30), text: "找到 312 张重复的，挪进「待删除」" },
      { at: at(1, 2, 18), text: "做完了，退出" },
    ],
  };
  return lines[id] ?? [];
}

/** 九条演示动态：有链接、有图、有一条已经「不感兴趣」、有一条收藏过；时间分布在今天、昨天、三天前。 */
export function demoFeed(at: When, ago: Ago): FeedItem[] {
  return [
    {
      id: "feed-hike", assistantId: "travel", at: ago(95), unread: true,
      text: "周末两天都是晴，山里白天 18 度，早上有雾。带了外套就不用赶早出发，十点上路正好。",
      link: { site: "本地气象", title: "周六周日晴，山区早晨有雾", url: "https://weather.example.test/weekend" },
    },
    {
      id: "feed-scheduler", assistantId: "server", at: ago(3 * 60), unread: true,
      text: "那个调度项目发了 3.0，调度器换成新的，配置文件要改两处。我们的部署脚本里正好有这两项，改完不用动别的。",
      link: { site: "开源项目主页", title: "3.0 发布说明：新的调度器和迁移步骤", url: "https://projects.example.test/scheduler/releases/3.0" },
    },
    {
      id: "feed-fish", assistantId: "house", at: ago(4 * 60 + 20), unread: true,
      text: "这道菜可以先把辣椒炒香再下鱼，蒸的时候盘底垫两根筷子，水汽从边上走，鱼肉不散。",
      image: "/mock/photo.jpg",
    },
    {
      id: "feed-trees", assistantId: "book", at: at(1, 20, 10),
      text: "一本按街道分章的树谱，图是手绘的。你上次说想认路边那几棵树，这本从最常见的六种讲起。",
      link: { site: "书店新书单", title: "《街边的树》：按街道分章的树谱", url: "https://books.example.test/new/street-trees" },
    },
    {
      id: "feed-fee", assistantId: "coin", at: at(1, 14, 30),
      text: "货币基金的申购费率这周降到 0.1%，你定投的那两只都在名单里。按现在的额度，一年省下的钱够吃两顿饭。",
      link: { site: "基金公告", title: "申购费率调整公告", url: "https://funds.example.test/notice/fee" },
    },
    {
      id: "feed-forms", assistantId: "page", at: at(1, 11, 5),
      text: "投稿系统把作者信息拆成两页了，原来的模板提交会卡在第三步。要投的那篇正好用旧模板，先改一下再交。",
      link: { site: "投稿系统", title: "作者信息填写的改动", url: "https://submit.example.test/changes/authors" },
    },
    {
      id: "feed-retrieval", assistantId: "bird", at: at(3, 18, 40),
      text: "一篇讲长文本检索的论文，结论是分块方式比换更大的模型影响更明显。附录里给了三种分块的对照，数字挺干净。",
      link: { site: "论文预印本", title: "分块方式对长文本检索的影响", url: "https://papers.example.test/abs/2403.00001" },
    },
    {
      id: "feed-visa", assistantId: "travel", at: at(3, 15, 20),
      text: "短期签证的预约时间从 14 天改成 7 天，材料清单多了一项行程说明。计划里的那一趟按新清单准备就行。",
      link: { site: "签证中心公告", title: "预约与材料清单更新", url: "https://visa.example.test/notice/2024" },
    },
    {
      id: "feed-phone", assistantId: "hob", at: at(3, 9, 15),
      reaction: "less",
      text: "这款手机出了新配色，还有一个联名款，预售在月底。",
    },
  ];
}

/**
 * 演示里那条收藏过的动态：收藏走现有的收藏，会话是动态本身（kind: "feed"），
 * 收藏页按发这条动态的助手归类。
 */
export function demoFeedStar(at: When, ago: Ago) {
  const item = demoFeed(at, ago).find((entry) => entry.id === "feed-trees")!;
  return { conversation: { kind: "feed" as const, id: item.id }, itemId: item.id, speaker: item.assistantId, at: item.at, starredAt: ago(30), text: item.text };
}
