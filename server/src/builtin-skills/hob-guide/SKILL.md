---
name: hob-guide
description: 用户问 Hob 自己的功能怎么用、在哪设置、某一版更新了什么，或者要你帮他调整、操作 Hob 本身（换模型、接服务商、开关功能、备份恢复、更新）之前读：每项功能是什么、在界面哪里、你能直接代办哪些。
metadata:
  title: Hob 使用手册
  checked: 2026-12-27 07:30
  sources: server/src/router.ts server/src/now.ts server/src/cli-acp.ts server/src/cli-acp-turn.ts server/src/cli-acp-format.ts server/src/cli-acp-rpc.ts server/src/approval-answer.ts server/src/proactive.ts server/src/proactive-tools.ts server/src/feed.ts server/src/feed-watch.ts server/src/ideas.ts server/src/jobs.ts shared/proactive.ts web/src/settings-nav.ts web/src/route.ts web/src/components/ web/src/run-steps.ts server/src/settings-areas.ts server/src/settings-tools.ts server/src/auth/multi-user.ts server/src/imports.ts server/src/oauth-policy.ts server/src/providers.ts server/src/pi.ts server/src/secrets.ts server/src/passwords.ts server/src/backup-archive.ts server/src/backup-restore.ts server/src/relocate.ts server/src/db-remote.ts server/src/file-mirror.ts server/src/storage-files.ts server/src/storage-cli.ts server/src/desktop-tools.ts server/src/desktop-agent-glow.ts server/src/desktop-browser-activity.ts server/src/desktop-browser-ui.ts server/src/desktop-screen-tools.ts server/src/desktop-files.ts server/src/desktop-windows.ts server/src/desktop-screens.ts server/src/desktop-browser-observe.ts server/src/login.ts server/src/login-flow.ts server/src/app-env.ts server/src/app-cards.ts server/src/search-market-apps.ts server/src/compaction/ server/src/memory/pre-compact.ts server/src/memory/providers/ server/src/desktop-proxy.ts shared/plugin-hooks.ts server/src/plugin-hooks.ts server/src/channels/ server/src/computers/ server/src/tailscale.ts server/src/hob-address.ts shared/remote-access.ts desktop/ server/src/plugin-sources.ts server/src/plugin-store.ts server/src/quota.ts server/src/search-plugins.ts server/src/agent-session.ts
---

动手做应用、写插件、写卡片、写技能、写检查脚本、登录网站、把任务交给编程助手，另读专门的技能。

- 首页与导航：布局、搜索、收藏 `references/home-and-nav.md`
- 服务商与模型：服务商、导入、思考档 `references/models-and-providers.md`
- 助手：新建、职责、能力、归档 `references/assistants.md`
- 群与话题：建群、成员、发言、群技能 `references/groups-and-topics.md`
- 任务与交付：任务、待办、卡片、文件 `references/jobs-and-interactions.md`
- 定时任务：cron、提醒、检查脚本 `references/routines.md`
- Webhook：外部触发、投递记录 `references/webhooks.md`
- 规则：作用域规则、执行确认 `references/rules.md`
- 技能：作用域、版本、导入、沉淀 `references/skills.md`
- 记忆：本地、Kioku、Lore、导入 `references/memory.md`
- 知识库：上传分类、绑定、检索 `references/knowledge.md`
- 搜索与生图：联网搜索、抓取、生图 `references/search-and-image.md`
- 云桌面与登录：多屏、代理、文件、登录 `references/desktop-and-login.md`
- 接入自己的电脑：在对话里接入、从一台去接另外几台、绑定文件夹 `references/computers.md`
- 接入编辑器（ACP）：通过 `hob acp` 在 Zed、T3 Code 等编辑器里使用 Hob `references/editors-acp.md`
- 插件与市场：安装、MCP、服务商、市场源 `references/plugins-and-market.md`
- 应用：长期服务、网页、环境变量、市场 `references/apps.md`
- 聊天渠道：在对话里接入聊天软件，线路、配对、话题、命令 `references/channels.md`；自带的平台怎么建机器人 `references/channel-setup.md`
- 远程访问：通过 Tailscale 或手动填写 VPN / 反向代理地址开关远程访问、容器用法 `references/remote-access.md`
- 动态、灵感与主动联系：动态、灵感、关注、主动准备与额度、反馈、安静时段 `references/feed-and-proactive.md`
- 外观与头像：主题配色、语言、头像 `references/appearance.md`
- 通知与主屏幕：推送、设备、主屏幕 `references/notifications-and-pwa.md`
- 消耗、清理与备份：花费、清理、备份恢复 `references/usage-storage-backup.md`
- 通用、密码与更新：时区、代理、改密、更新 `references/general-auth-about.md`
- 版本变化：每一版的新增、改动、升级和退回要注意的 `references/changelog.md`
- 给家人同事开账号：开放注册、登录系统、共用模型、停用 `references/multi-user.md`
