// 演示数据：助手做出来的页面和动态（票 326）。只在 ?mock=1 里用。
// 页面正文照 show_page 的写法：只写正文片段，标题和摘要由 pageHtml 包在外面。
import { pageHtml } from "../../shared/page-shell.ts";
import type { FeedItem, PageSummary } from "../../shared/types.ts";

type When = (daysAgo: number, h: number, m?: number) => string;
type Ago = (minutes: number) => string;

/** 演示页面的正文。键是假的页面路径，打开时按它换成整页 HTML。 */
const BODIES: Record<string, { title: string; summary: string; body: string }> = {
  "/mock/pages/weekly-menu.html": {
    title: "每周菜单",
    summary: "周一到周日的菜，按冰箱里现成的排，周五顺路买一次。",
    body: `<h2>这周吃什么</h2>
<p>按冰箱里还剩的菜排，重复的食材一次用完；周五下班顺路买一次就够。</p>
<table>
<thead><tr><th>星期</th><th>主菜</th><th>配菜</th></tr></thead>
<tbody>
<tr><td>周一</td><td>番茄牛腩</td><td>凉拌黄瓜</td></tr>
<tr><td>周二</td><td>清蒸鱼</td><td>蒜蓉青菜</td></tr>
<tr><td>周三</td><td>香菇鸡</td><td>炒时蔬</td></tr>
<tr><td>周四</td><td>剩饭炒饭</td><td>紫菜蛋汤</td></tr>
<tr><td>周五</td><td>红烧豆腐</td><td>清炒豆芽</td></tr>
<tr><td>周六</td><td>小炒肉</td><td>冬瓜汤</td></tr>
<tr><td>周日</td><td>面条</td><td>凉拌木耳</td></tr>
</tbody>
</table>
<div class="note">周三的鱼提前一天从冷冻室挪到冷藏室；周四用前一天的剩饭，不用另煮。</div>
<h2>要买的</h2>
<ul>
<li>青菜两把、豆芽一袋</li>
<li>豆腐一块、冬瓜半个</li>
<li>葱姜蒜各一小份</li>
</ul>`,
  },
  "/mock/pages/fund-nav.html": {
    title: "基金净值对比",
    summary: "四只基金的净值和涨跌，每小时取一次，和自己的定投计划对照。",
    body: `<h2>四只基金</h2>
<div class="kpis">
<div class="kpi"><b>1.0842</b><span>组合净值</span></div>
<div class="kpi"><b>+0.6%</b><span>近一周</span></div>
<div class="kpi"><b>-2.1%</b><span>最大回撤</span></div>
</div>
<table>
<thead><tr><th>基金</th><th>净值</th><th>近一周</th><th>近一月</th></tr></thead>
<tbody>
<tr><td>货币 A</td><td>1.0213</td><td class="ok">+0.1%</td><td class="ok">+0.4%</td></tr>
<tr><td>债券 B</td><td>1.1046</td><td class="ok">+0.3%</td><td class="ok">+1.2%</td></tr>
<tr><td>指数 C</td><td>0.9847</td><td class="bad">-0.8%</td><td class="ok">+2.6%</td></tr>
<tr><td>混合 D</td><td>1.2318</td><td class="ok">+1.1%</td><td class="bad">-1.4%</td></tr>
</tbody>
</table>
<div class="note">指数 C 这周跌了，离定投日还有两天；按计划照常买入，不改额度。</div>
<h2>和定投计划对照</h2>
<table>
<thead><tr><th>计划</th><th>已投</th><th>下次</th></tr></thead>
<tbody>
<tr><td>货币 A 每月 1,000</td><td>12 期</td><td>每月 8 日</td></tr>
<tr><td>指数 C 每月 1,500</td><td>12 期</td><td>每月 8 日</td></tr>
</tbody>
</table>
<p class="muted">净值取自公开数据，这里只做记录，不构成建议。</p>`,
  },
  "/mock/pages/move-list.html": {
    title: "搬家的清单和进度",
    summary: "按房间排的打包清单，已打包 18 箱，还剩书房和阳台。",
    body: `<h2>进度</h2>
<div class="kpis">
<div class="kpi"><b>18</b><span>已打包（箱）</span></div>
<div class="kpi"><b>6</b><span>还剩（箱）</span></div>
<div class="kpi"><b>4 月 12 日</b><span>搬家日</span></div>
</div>
<ol class="steps">
<li><b>厨房</b>餐具和锅具已装箱，调料单独一箱，搬完第一天就能做饭。</li>
<li><b>卧室</b>衣物被褥装好，标了房间；床和衣柜留到最后一天拆。</li>
<li><b>客厅</b>书按箱编号，箱外写了起止编号，方便上架时对着找。</li>
<li><b>书房</b>还差两箱：文件和显示器支架。文件先拍照存档再装箱。</li>
<li><b>阳台</b>花盆最后搬，搬之前两天少浇水。</li>
</ol>
<h2>还要办的</h2>
<table>
<thead><tr><th>事</th><th>什么时候</th><th>状态</th></tr></thead>
<tbody>
<tr><td>约搬家车</td><td>4 月 8 日</td><td class="ok">已约</td></tr>
<tr><td>改快递地址</td><td>搬家前一天</td><td>待办</td></tr>
<tr><td>退宽带</td><td>搬家后一周</td><td>待办</td></tr>
</tbody>
</table>
<div class="note">宽带退订要带设备，搬完先把路由器单独留在一个箱子里。</div>`,
  },
  "/mock/pages/submissions.html": {
    title: "论文投稿截止日期汇总",
    summary: "四个期刊和会议的截止时间、要补的材料，按截止时间排。",
    body: `<h2>按截止时间排</h2>
<table>
<thead><tr><th>期刊 / 会议</th><th>截止</th><th>要补的材料</th></tr></thead>
<tbody>
<tr><td>应用统计期刊</td><td>4 月 30 日</td><td>补充实验的对照表</td></tr>
<tr><td>数据工程会议</td><td>5 月 15 日</td><td>摘要、作者信息</td></tr>
<tr><td>机器学习会议</td><td>5 月 28 日</td><td>复现说明</td></tr>
<tr><td>交叉学科期刊</td><td>6 月 10 日</td><td>伦理审查表</td></tr>
</tbody>
</table>
<div class="note">数据工程会议要匿名投稿，投稿前把致谢和基金号删掉。</div>
<h2>顺序</h2>
<div class="cards">
<div class="card"><h3>先做对照表</h3><p>补充实验的数据已经跑完，只差整理成表，预计两天。</p></div>
<div class="card"><h3>投稿系统改版了</h3><p>作者信息拆成两页，旧模板提交会卡在第三步。</p></div>
</div>`,
  },
};

function bodyOf(path: string): { title: string; summary: string; body: string } | undefined {
  return BODIES[path];
}

/** 假路径 → 整页 HTML：页面卡片预览和「页面」里打开都走这里。 */
export function mockPageFileHtml(path: string): string | undefined {
  const entry = bodyOf(path);
  return entry ? pageHtml(entry.title, entry.summary, entry.body) : undefined;
}

/** 四个演示页面：两个定时更新（每周菜单、基金净值对比），两个只做了一次。 */
export function demoPages(at: When, ago: Ago): PageSummary[] {
  return [
    { id: "page-menu", title: "每周菜单", summary: bodyOf("/mock/pages/weekly-menu.html")!.summary, assistantId: "house", updatedAt: ago(2 * 60), path: "/mock/pages/weekly-menu.html", itemId: "i-home-menu", schedule: { every: "daily", at: "08:00" } },
    { id: "page-fund", title: "基金净值对比", summary: bodyOf("/mock/pages/fund-nav.html")!.summary, assistantId: "coin", updatedAt: ago(35), path: "/mock/pages/fund-nav.html", itemId: "i-coin-fund", schedule: { every: "hourly" } },
    { id: "page-move", title: "搬家的清单和进度", summary: bodyOf("/mock/pages/move-list.html")!.summary, assistantId: "hob", updatedAt: ago(5 * 60), path: "/mock/pages/move-list.html", itemId: "i-hob-move" },
    { id: "page-submissions", title: "论文投稿截止日期汇总", summary: bodyOf("/mock/pages/submissions.html")!.summary, assistantId: "page", updatedAt: at(1, 19, 20), path: "/mock/pages/submissions.html", itemId: "i-page-submissions" },
  ];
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
