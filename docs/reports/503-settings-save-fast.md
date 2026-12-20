# 503 设置保存响应修复

## 服务端依赖审计

统一入口 `server/src/settings-areas.ts:applySettingsPatch` 对比校验、归一化后的新旧设置。HTTP `PUT /api/settings` 与 `update_settings` 各设置块共用这条路径；冲突、校验失败不重载。

| 模块 / 操作 | 设置依赖 | 保存后何时执行 |
| --- | --- | --- |
| 首页推荐 `homeSuggestions.reload` | `backgroundSettings(general).homeSuggestions`、`general.timezone` 决定开关和定时；模型、个人资料等在刷新时读取 | 开关的有效值或时区实际变化才重载。关闭清空推荐，开启立即刷新；模型等其他变更等下一轮定时刷新 |
| 定时任务 `routines.reload` | `general.timezone` | 时区实际变化才重读全部定时文件、重建调度 |
| 插件重连 / 网络代理 | `general.proxy`、`general.noProxy` | 归一化后的地址实际变化才重连；重复提交相同值不重连 |
| Router 会话释放 | `models`、`general.showPage` | 实际变化才释放；沿用原有模型变更生效边界 |
| 任务队列 `jobs.pump` | `work.maxJobs` | 并发数实际变化才唤醒队列；其他入队、结束触发点不变 |
| 推荐提问清理 | `backgroundSettings(general).followUp` | 从开启变成关闭才清空旧推荐、发布会话摘要 |
| 主动联系 `proactive.reload` | `general.proactive.enabled/intervalMinutes`、时区；额度等运行时读取 | 保留每次保存重建 cron（无材料扫描） |
| 动态 `feed.reload` | `general.feed.enabled`、时区；预算等运行时读取 | 保留每次保存重建 cron（无巡查与会话扫描） |
| 备份 `backup.reload` | 备份开关、时间、部署覆盖、时区 | 保留每次保存重建 cron；专用备份接口也只重建自身计划 |
| 清理 `cleanup.reload` | 时区；清理规则运行时读取 | 保留轻量 cron 重建；仅补丁含 cleanup 时记录配置变更时间，不同步统计或清理 |
| 语言初始化 | `general.locale` | 沿用语言切换与首次语言初始化 |

另审查了独立设置入口：服务商新增/修改/删除、导入及思考档只应用模型注册表并释放会话；云桌面更新连接及必要的屏幕重启（后台）；备份保存校验配置并重排自己的 cron；规则写盘发规则事件；搜索、图像、向量及记忆设置只更新各自资源。它们均不调用首页推荐材料扫描或无关模块的整串 reload，无需增加旁路改动。导入服务商当前走 `providers.importFromLocal`，不是 `applySettingsPatch`。

## 验证

- 服务端新增 `server/test/settings-reload.test.ts`：makeHob + 550 条会话 + 假模型，开启首页推荐，主题、主动间隔、后台开关和工作模型四次 HTTP 保存均断言 <100ms；实际材料扫描入口 `collectFacts`、会话读取 `allItems` 与首页推荐 reload 均为 0 次。
- 同模块内调用导出的 `homeMaterial` 无法用普通导出 spy 拦截，故监视它无条件调用的第一步 `collectFacts`，并检查 `allItems` 与 reload；没有为测试改推荐逻辑或添加会话缓存。
- 开关同值、关闭、重新开启、时区变化、无效时区和 409 均有对照；另覆盖主助手设置工具、重复代理、重复模型、并发数与推荐清理。
- 第一步相关测试：4 文件、29 用例通过。

## 网页保存队列

`web/src/store.ts` 在调用 `saveSettings` 时立即求值函数补丁并加入待写队列，以服务端最后确认的设置为基底投影全部待写补丁。网络串行写入；每次使用最新确认 revision。失败只移除失败补丁，后面的补丁重新叠加；409 拉取新基底后重放后续补丁，保留既有「设置已在别处修改，已刷新」提示。失败的冲突请求本身不自动覆盖别人写入的值，沿用原有冲突行为。刷新失败如实显示错误，不声称刷新成功。

实时 settings 事件和重连 bootstrap 使用同一确认与投影逻辑，旧 revision 不会倒退覆盖；主题、语言、DOM 和浏览器存储随投影同步。补齐后台开关的逐项合并、cleanup 与 models.compaction 的乐观更新。

`web/src/store-settings.test.tsx` 覆盖立即双击、函数补丁、串行 revision、首项及中间失败、同字段后点优先、409 刷新期间新增操作、刷新失败、语言与主题回滚、实时事件早于 HTTP / 旧事件晚到。第二步相关测试 2 文件、15 用例通过，typecheck 通过。

## 控件与截图

- `Settings.tsx` 取消外观、展示页面、模型、任务与后台功能共享 busy 的禁用；代理、文本和时区输入保留本控件的提交锁。保存反馈按最新操作显示，旧请求完成不会提前显示「已保存」。
- `StorageBackupSettings.tsx` 的清理开关、勾选和数值不再互相锁住。清理、后台开关、主动联系和动态仅发送实际编辑的字段，避免后续补丁夹带前一次失败的值。
- `shared/types.ts` 将主动联系和动态补丁标为逐字段可选，服务端沿用原有逐字段归一化；网页与显式 mock 同步合并语义。
- 新增独立浏览器夹具与 `web/test/settings-save-ui.test.ts`：保存 Promise 由测试释放，覆盖不同开关、同一开关连续点击、主题保存期间语言可用、清理控件独立及请求顺序。相关验证通过。
- 有意改变交互的页面：外观、通用设置、模型、任务、后台功能、存储与备份（自动清理部分）。没有 CSS 或布局改动；按要求不跑 macOS 视觉基准，合并时在 Linux 核对并按需重拍基准。

截图已检查：`docs/reports/503-settings-light.png`、`docs/reports/503-settings-dark.png`，后台功能页面，显式 `?mock=1` 数据，1440×900 CSS 像素、2 倍像素比例。仅使用 31503 的独立 Vite；Chrome 使用独立临时 profile。额外设置虚拟屏幕尺寸，避免 macOS headless 在 2 倍比例下把屏幕宽度误报成手机宽度；没有改页面或截图基准。

## 最终验证记录

- 类型检查通过；真实 Chrome 的延迟保存测试 2 个通过；网页状态、重连、mock 与存储页相关测试通过。重连测试同时检查状态、DOM 语言和 localStorage，避免 bootstrap 之后再把旧主题、语言套回页面。
- 首轮全量：491 文件，4124 用例通过、6 失败、1 跳过。5 个应用相关失败是工作目录内临时目录继承根 `package.json` 的 ESM 类型，临时 CommonJS 脚本无法启动；为临时目录添加独立 CommonJS 包边界后，应用与应用统计 72 用例单 worker 全过。另一失败为新增 mock 断言未容纳旧数据归一化补默认值，修正后该文件 8 用例通过。
- 第二轮全量：491 文件，4128 用例通过、2 失败、1 跳过。卡片展示测试在源码热更新时遇到 `Execution context was destroyed`；另一个插件测试的无扩展名 ESM 脚本受临时目录显式 CommonJS 类型影响。最终用空 `package.json` 隔断仓库类型继承，保留 Node 在普通临时目录中的自动识别行为。
- 最终串行复验：`apps`、`app-stats`、`plugin-commands`、`card-showcase-fixes`、`settings-save-ui`、`settings-mock`，6 文件 / 92 用例全部通过（`--maxWorkers=1`）。全量与逐文件复验合起来没有未解决失败；原有 1 个跳过用例保留。没有为通过验证改动应用、插件或卡片实现。

与票面测试写法的区别只有 `homeMaterial` spy 的实际调用边界替代（原因见上文）。未增加依赖；没有修改会话读取方式、添加缓存或修改后台功能逻辑及提示词。所有运行时数据、浏览器 profile、测试缓存均放在工作目录内创建的临时目录；没有使用本机线上实例。
