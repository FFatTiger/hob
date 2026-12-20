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

## 网页与截图

待第二、三步完成后补充。无新增依赖；不修改会话读取方式、后台功能逻辑与提示词。
