# Hob 补丁

来源：`pi-claude-bridge@0.13.3`，MIT，原许可证见 `LICENSE`。上游源码用 `npm pack pi-claude-bridge@0.13.3` 取出后打下列补丁；升级时逐条重打。

- **会话文件隔离（最重要）**：`~/.claude` 只经 `claude` 程序使用，Hob 和桥都不直接读、写、裁剪、分叉、删除 Claude Code 的会话文件（`~/.claude/projects/` 下的 JSONL）。上游 0.10 起的会话同步整体移除：不装 `cc-session-io`，删掉 `session-store.ts`（指针存档）、`session-sync.ts`（历史对照与导入）、`session-transcript.ts`（读转录、切前缀、写新会话文件）、`session-verify.ts`（核对写出的会话文件）、`attachments.ts`（转录里的附件搬运），`cache-trace.ts` 去掉复制会话文件的 `traceSnapshot`，`convert.ts` 只留文本投影（`convertPiMessages` 随导入路径删除）。每个 pi 会话在内存里记一份镜像（CC 会话 id + 已见消息数 cursor）；历史接得上就让 Claude Code 用 `resume` 自己续接，接不上（重启、改写、分叉、中断）就用 SDK 重放 Hob 自己的历史（`replayBlocks`：整段历史装进一条 SDK 用户消息，历史图片不重发、只留文字占位，当前消息的图片照发）。因此上游的这些能力用不上：树状导航/分叉保留 CC 记录、前缀改写续写、fork 继承、跨重启续接、导入时保留 CC 存的大工具结果和 @file 展开——重启或上下文改写后的第一轮要重发整段历史，多花 token。
- **`--safe-mode`**：普通请求和一次性调用（压缩摘要、分支摘要、扩展直调 pi-ai 的 `streamDirectCall`）交给 SDK 的参数都带 `--safe-mode`，不通过全局环境变量设置安全模式，不影响用户在任务里自己启动的 Claude Code（一次性调用路径上游已带；普通请求路径在本仓库补上）。
- **不修改 Hob 进程自己的环境变量**：环境只按子进程传（`ccChildEnv`），`process.env` 只读。上游 0.13.3 亦然，此条已是上游行为。
- **只读 Hob 引擎目录的 `claude-bridge.json`**：上游 0.13.x 已删掉项目级配置合并（「There is no project config」），本条已是上游行为；`loadConfig` 保留一个被忽略的 `cwd` 参数，兼容旧调用方。
- **系统提示词整份转发**：上游 0.13.0 起 provider 把 pi 渲染好的整份提示词接在 Claude Code 预设后面发出（`systemPromptPreset` 默认 `"claude_code"`），不再做 0.9.x 的 prompt-capture 精确匹配。此条已是上游行为，Hob 的快速修（`83ac56ad5`）随之并入上游做法。
- **生命周期清理只影响当前会话**：Hob 的内存会话镜像、重写标记和停机清理都按 pi 会话 id 分键，并行的对话和任务不互相清状态。Hob 在模型目录初始化时预注册模型、所有会话复用同一个扩展模块（`server/src/pi.ts` 的 `configureClaude`）；每个扩展实例通过共享注册表接到对应会话，清理只丢当前会话的内存镜像。
- 上游 0.11 起 AskClaude 拆成单独的包，本仓库不再带；Hob 一直关着它（`configureClaude` 写 `askClaude.enabled: false`，上游只会在配置里还开着时提醒）。
- 重放提示词与占位文案是给模型看的，不翻不包 `t()`。
