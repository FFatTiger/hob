---
name: hob-guide
description: 用户问 Hob 自己的功能怎么用、在哪设置，或者要你帮他调整、操作 Hob 本身（换模型、接服务商、开关功能、备份恢复、更新）之前读：每项功能是什么、在界面哪里、你能直接代办哪些。
metadata:
  title: Hob 使用手册
  sources: web/src/settings-nav.ts web/src/route.ts server/src/settings-areas.ts server/src/settings-tools.ts
---

这是 Hob 功能与设置手册目录。按下面清单找到对应主题，用 read 读取同目录下的 `references/<文件名>.md`，读完再回答或动手。涉及开发实现细节（如写应用、卡片语法、展示页面、写技能、写检查脚本）时改读对应的专门技能。

- **首页、导航、对话列表与收藏**：桌面与手机首页、编辑首页、左栏/底栏入口、置顶对话、搜索消息与收藏 —— `references/home-and-nav.md`
- **服务商与模型**：内置服务商与兼容接口、从本机导入、Claude 订阅、默认模型、思考档与可用模型 —— `references/models-and-providers.md`
- **助手**：新建助手、职责与补充提示词、能力开关、工作目录、单会话与多话题、转交、收起与归档 —— `references/assistants.md`
- **群与话题**：建群、沿用群创建、群主与成员、发言模式、成员选模型、群综合与话题、群规则与技能 —— `references/groups-and-topics.md`
- **任务、待办、卡片与展示页面**：后台任务运行与停止、并发与超时、任务记录、待办、卡片、文件与展示页面 —— `references/jobs-and-interactions.md`
- **定时任务**：cron 定时、跟进提醒、检查脚本、发到指定话题、立即运行与暂停删除 —— `references/routines.md`
- **Webhook**：外部程序叫助手起任务或收消息、鉴权与投递记录 —— `references/webhooks.md`
- **规则**：全局规则与助手/群/话题规则、优先级、执行前确认与一律照做、确认卡保存规则 —— `references/rules.md`
- **技能**：三档作用域、停用与启用、版本回退与归档、从其他工具导入、沉淀技能 —— `references/skills.md`
- **记忆**：本地记忆、Kioku、Lore 与关闭、记忆共享与自动提取、导入记忆 —— `references/memory.md`
- **知识库**：知识库页管理、上传与分类、指定助手可用、向量模型（关闭时按关键词检索） —— `references/knowledge.md`
- **联网搜索与图像生成**：多服务商兜底搜索与网页抓取、兼容接口图像生成与测试图片 —— `references/search-and-image.md`
- **云桌面与填写登录**：部署接管、网页操作、填写登录、两步验证码、通行密钥 —— `references/desktop-and-login.md`
- **插件与市场**：安装与搜索插件、自定义 MCP、服务商插件登录、多套配置与市场源 —— `references/plugins-and-market.md`
- **应用**：长期程序与网页应用、状态数据日志、访问控制、四种对外地址 —— `references/apps.md`
- **动态、关注清单与主动联系**：动态页阅读与反馈、关注清单、主动联系与安静时段、后台功能开关与花费 —— `references/feed-and-proactive.md`
- **外观与头像**：深浅主题、配色、界面样式、界面语言、头像系列与设计导出 —— `references/appearance.md`
- **通知与添加到主屏幕**：本机推送、已订阅设备、浏览器权限恢复、iPhone 添加到主屏幕与新版本刷新 —— `references/notifications-and-pwa.md`
- **消耗、存储清理与备份恢复**：token 与花费统计、单价、存储占用与清理、四种备份目标与恢复 —— `references/usage-storage-backup.md`
- **通用设置、登录密码与更新 Hob**：时区、网络代理、个人信息、修改登录密码、版本与更新 Hob —— `references/general-auth-about.md`
