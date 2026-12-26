---
name: hob-plugins
description: 自己写一个 Hob 插件之前读：把外部服务接成工具、到固定时机自动运行的钩子、接一个新的聊天平台，清单怎么写、怎么试、怎么打包给用户装。
metadata:
  title: 写插件
  requires: exec
  checked: 2026-12-27 07:00
  sources: server/src/plugin-config.ts server/src/plugin-host.ts shared/plugin-hooks.ts server/src/plugin-hooks.ts server/src/channels/plugin.ts server/src/channels/types.ts
---

# 写插件

插件给助手加工具：连一个外部服务、用一个本机程序。先用 `search_plugins` 找现成的；市场里没有，再自己写。只办一次的事用脚本就行；要网页、要一直替用户跑着的，做成应用。

一个插件是一个文件夹，里面是清单 `plugin.json`、服务 `mcp.json`、图标和服务的程序。工具由 MCP 服务提供：服务可以是一个现成的网址，也可以是插件自带的程序。`example/` 里是一个完整能装的例子，复制出来改最快。

## 清单 `plugin.json`

| 字段 | 写什么 |
|---|---|
| `name` | 插件 id：字母、数字、`-`、`_`，最多 64 个字。助手看到的工具名是「插件 id_工具名」，合起来也不能超过 64 个字，所以取短一点 |
| `displayName`、`description`、`version` | 给用户看的名字、一句话说明、版本号（`1.0.0` 这种） |
| `userConfig` | 要用户填的。每项写 `type`（`string` `number` `boolean` `file` `directory`）和 `title`，可以加 `description`（能写 Markdown 链接，说明去哪里拿）、`required`、`default`、`options`、`multiple`、`min`、`max`。密钥、令牌、密码写 `sensitive: true`：加密保存，输出里会打码，也不会给助手看 |
| `extensions["com.hob.plugins"]` | `icon`（文件夹里的图片，建议 SVG）、`categories`、`permissions`（`network` 连网、`subprocess` 启动本机程序、`local_credentials` 读本机已有的登录），照实写，安装前会给用户看 |

插件里可以带 `skills/<名字>/SKILL.md`，和工具一起装上，适合写清这些工具配合起来怎么用。

## 服务 `mcp.json`

- **现成的网址**：`{ "mcpServers": { "main": { "url": "https://…/mcp", "headers": { "Authorization": "Bearer ${user_config.API_KEY}" } } } }`。
- **自带的程序**：写 `command`、`args`、`env`，见 `example/mcp.json`。

能用的变量：`${user_config.名字}` 是用户填的值，`${hob.plugin_root}` 是插件的文件夹，`${hob.plugin_data}` 是存数据的文件夹。更新插件会换掉插件的文件夹，要留下来的东西都存到后一个里。

每次调用工具默认等 15 秒，慢的写 `timeout`（秒）；启动默认等 120 秒，要更久写 `startTimeout`。

## 程序

- 从标准输入读、往标准输出写，一行一条 JSON-RPC。标准输出只放协议的内容，日志写到标准错误：启动失败时，那几行会显示在插件页上。
- Node.js 自带的功能够用就不装依赖。要用依赖的，打包成一个文件放进来，安装插件时不会运行 `npm install`。
- 工具和参数的说明是写给助手看的：做什么、参数填什么、什么时候用。超过 10 个工具时，助手要先搜索才拿得到，所以少而清楚更好用。
- 返回助手接下来用得上的内容，太长的分页。出错时返回 `isError: true`，写清原因和怎么改；密钥、完整的请求头不写进去。
- 工具要用户先点头的，用 MCP 的 `elicitation/create`，Hob 会显示成卡片。

## 试好再交给用户

1. 先单独运行程序，环境变量给测试用的值：
   `printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{}}}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | node server.mjs`
   两行回复都对，再用 `tools/call` 把每个工具试一次，包括参数填错、密钥不对的时候。
2. 打成 zip，`plugin.json` 在最外层，或者在唯一的一层文件夹里。没有 `zip` 命令时用 `python3 -m zipfile -c`。`node_modules`、测试数据和真实的密钥不放进去。
3. 用 `send_file` 发给用户，请他在「插件 → 市场」点「从 zip 安装插件或应用」，再到插件页填配置。密钥由他自己在那里填，不用发到对话里。
4. 装好以后你用新工具真办一件事，确认能用再说做好了。

改过以后，把 `version` 加大，请用户先卸载旧的，再装新的 zip。清单写错时装不上，页面会说明是哪一项；显示「待配置」是还有必填的没填；显示「没有启动起来」就看后面的报错，多半是启动命令或依赖的问题。

## 还能做什么

- **到固定时机自动运行**（开工前补资料、执行命令前检查、一轮结束记一笔）：读 `references/hooks.md`。
- **接一个新的聊天平台**：读 `references/channels.md`。
- **放进自己的插件源、发布到官方市场**：见 https://github.com/FFatTiger/hob-plugins/blob/main/CONTRIBUTING.zh-CN.md 。
