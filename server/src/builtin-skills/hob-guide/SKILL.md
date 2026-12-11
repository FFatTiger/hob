---
name: hob-guide
description: 用户问 Hob 自己的功能怎么用、在哪设置，或者要你帮他调整、操作 Hob 本身（换模型、接服务商、开关功能、备份恢复、更新）之前读：每项功能是什么、在界面哪里、你能直接代办哪些。
metadata:
  title: Hob 使用手册
  checked: 2026-12-11
  sources: web/src/settings-nav.ts web/src/route.ts server/src/settings-areas.ts server/src/settings-tools.ts server/src/feed.ts web/src/components/FeedWatchList.tsx
---

这是 Hob 功能与设置手册目录。按下面清单找到主题，用 read 读同目录 `references/<文件名>.md` 后再回答或动手；开发实现细节改读对应专门技能。

- **首页、导航、对话列表与收藏**：桌面与手机首页、编辑首页、左栏/底栏入口、置顶对话、搜索消息与收藏 —— `references/home-and-nav.md`
- **服务商与模型**：内置服务商与兼容接口、本机导入、Claude 订阅、默认模型、思考档与可用模型 —— `references/models-and-providers.md`
- **助手**：新建助手、职责与提示词、能力开关、工作目录、单会话与多话题、转交、收起与归档 —— `references/assistants.md`
- **群与话题**：建群、沿用群、群主成员、发言模式、成员模型、综合与话题、规则技能 —— `references/groups-and-topics.md`
- **任务、待办、卡片与页面**：运行与停止、并发超时、任务记录、待办、卡片、文件与展示页面 —— `references/jobs-and-interactions.md`
- **定时任务**：cron 定时、跟进、检查脚本、发到指定话题、立即运行与暂停删除 —— `references/routines.md`
- **Webhook**：外部触发任务或收消息、鉴权与投递记录 —— `references/webhooks.md`
- **规则**：全局与助手/群/话题规则、优先级、确认与照做、确认卡保存 —— `references/rules.md`
- **技能**：三档作用域、停用启用、回退与归档、导入、沉淀技能 —— `references/skills.md`
- **记忆**：本地记忆、Kioku、Lore 与关闭、共享与自动提取、导入 —— `references/memory.md`
- **知识库**：管理、上传分类、指定助手可用、向量模型（关闭时关键词检索） —— `references/knowledge.md`
- **联网搜索与图像生成**：多服务商搜索与抓取、兼容接口生图与测试图 —— `references/search-and-image.md`
- **云桌面与填写登录**：部署接管、网页操作、密码库填写、两步验证码 —— `references/desktop-and-login.md`
- **插件与市场**：安装搜索、自定义 MCP、服务商登录、多套配置与市场源 —— `references/plugins-and-market.md`
- **应用**：长期程序与网页应用、状态日志、访问控制、四种对外地址 —— `references/apps.md`
- **动态、关注清单与主动联系**：动态阅读与反馈、关注清单与取消关注、主动联系、后台功能 —— `references/feed-and-proactive.md`
- **外观与头像**：深浅主题、配色、界面样式、界面语言、头像系列与设计导出 —— `references/appearance.md`
- **通知与添加到主屏幕**：本机推送、已订阅设备、浏览器权限恢复、iPhone 添加到主屏幕与新版本刷新 —— `references/notifications-and-pwa.md`
- **消耗、存储清理与备份恢复**：token 与花费统计、单价、存储占用与清理、四种备份目标与恢复 —— `references/usage-storage-backup.md`
- **通用设置、登录密码与更新 Hob**：时区、网络代理、个人信息、修改登录密码、版本与更新 Hob —— `references/general-auth-about.md`
