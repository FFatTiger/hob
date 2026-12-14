---
name: hob-guide
description: 用户问 Hob 自己的功能怎么用、在哪设置，或者要你帮他调整、操作 Hob 本身（换模型、接服务商、开关功能、备份恢复、更新）之前读：每项功能是什么、在界面哪里、你能直接代办哪些。
metadata:
  title: Hob 使用手册
  # 2026-12-14 核过：desktop_screen 对用不上的多余参数改为忽略并附「已忽略」说明，手册没写过拒绝多余参数的旧行为，说法照旧成立
  checked: 2026-12-14
  sources: web/src/settings-nav.ts web/src/route.ts server/src/settings-areas.ts server/src/settings-tools.ts server/src/desktop-tools.ts server/src/desktop-browser-ui.ts server/src/desktop-screen-tools.ts server/src/desktop-files.ts server/src/desktop-windows.ts server/src/login.ts server/src/login-flow.ts
---

按主题读取对应手册。写应用、卡片、页面、技能或检查脚本时读专门技能。

- **首页、导航与收藏**：桌面与手机首页、编辑首页、左栏/底栏、置顶、搜索与收藏 —— `references/home-and-nav.md`
- **服务商与模型**：内置服务商与兼容接口、导入、Claude 订阅、默认模型与思考档 —— `references/models-and-providers.md`
- **助手**：新建助手、职责与提示词、能力开关、工作目录、多话题、转交与归档 —— `references/assistants.md`
- **群与话题**：建群、群主与成员、发言模式、成员模型、综合与话题、群规则与技能 —— `references/groups-and-topics.md`
- **任务、待办、卡片与页面**：后台任务并发超时与记录、待办、卡片、文件与展示页面 —— `references/jobs-and-interactions.md`
- **定时任务**：cron 定时、跟进提醒、检查脚本、指定话题、立即运行与暂停删除 —— `references/routines.md`
- **Webhook**：外部程序触发任务或收消息、鉴权与投递记录 —— `references/webhooks.md`
- **规则**：全局与助手/群/话题规则、优先级、执行前确认与确认卡保存 —— `references/rules.md`
- **技能**：三档作用域、停用启用、版本回退与归档、导入与沉淀技能 —— `references/skills.md`
- **记忆**：本地、Kioku、Lore 与关闭、共享与自动提取、导入记忆 —— `references/memory.md`
- **知识库**：管理、上传分类、绑定助手与向量检索 —— `references/knowledge.md`
- **联网搜索与图像生成**：多服务商搜索抓取、兼容接口生图与测试 —— `references/search-and-image.md`
- **云桌面与填写登录**：多屏、代理、文件、窗口、命令软件、登录与原生界面 —— `references/desktop-and-login.md`
- **插件与市场**：安装搜索、自定义 MCP、服务商插件登录、多套配置与市场源 —— `references/plugins-and-market.md`
- **应用**：长期服务与网页应用、状态日志、访问控制与四种对外地址 —— `references/apps.md`
- **动态与主动联系**：动态页、关注清单、主动联系与安静时段、后台开关与花费 —— `references/feed-and-proactive.md`
- **外观与头像**：主题、配色、界面样式与语言、头像系列与设计导出 —— `references/appearance.md`
- **通知与主屏幕**：本机推送、已订阅设备、权限恢复、iPhone 主屏幕与刷新 —— `references/notifications-and-pwa.md`
- **消耗、清理与备份**：token 与花费、单价、存储清理、四种备份与恢复 —— `references/usage-storage-backup.md`
- **通用设置、密码与更新**：时区、网络代理、个人信息、改密码与更新 Hob —— `references/general-auth-about.md`
