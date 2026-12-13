<!-- covers: settings/desktop, area:desktop -->

# 云桌面与填写登录

## 是什么

云桌面是单独部署的 Linux 容器（`hob-desktop`）。你能看到助手操作浏览器或其他软件，随时接管。密码管理插件可代填登录信息，密码不经过聊天。

本机命令用 `bash`，网页和后台服务用 `start_app`（见 `references/apps.md`）。桌面命令用 `desktop_exec`，托管桌面图形程序用 `desktop_app`。未托管程序不会自动重启。
各屏共享容器权限和 `/data`。独立登录只隔离浏览器登录态，不是容器内进程或磁盘安全隔离。

## 在哪

在「设置 → 云桌面」点「测试连接」或「打开桌面」。启用后也可从对话右栏小屏进入。

顶栏可切屏、查看占用、接管或交还。接管时可「复制到本机」，从登录卡进入则点「完成」。非主屏可在「更多」确认删除长期屏或关闭临时屏。

点「桌面文件」打开文件抽屉，查看「下载」和「收件」，可上传、刷新、复制路径、下载或确认删除。拖入本机文件也能上传。临时屏幕的文件会在任务结束后一并清理，需要保留的文件请先下载到本机。

## 怎么用

1. **连接、权限与持久化（设置 → 云桌面）**
   - 用 `docker compose --profile desktop up -d` 启动。填写地址、令牌并启用保存。由 `HOB_DESKTOP_URL` 和 `HOB_DESKTOP_TOKEN`（或 `HOB_DESKTOP_TOKEN_FILE`）指定的连接显示「由部署配置」。
   - 默认用户 `hob`（uid 1000）可免密 `sudo`。仅开放给本机、私网或安全反代，勿加 `--privileged` 或挂载敏感目录。设 `DESKTOP_ALLOW_SUDO=0` 可禁提权，仍可在用户目录装软件。
   - 挂载 `/data` 保留用户目录 `/data/home`、每屏配置与文件。命令可装在 `~/.local/bin`、`/data/apps/bin`。系统包由 dpkg 钩子记入 `/data/system-packages/manifest.json`。用 `hob-pkg` 归档本地 `.deb` 和软件源。用 `hob-pkg list` 查看清单，用 `hob-pkg restore` 手动补装。重建后后台尝试补装（`DESKTOP_AUTO_RESTORE_PACKAGES=0` 可关闭），未持久化的改动会丢失。
   - 页面下方的「出口代理预设」和「屏幕区域与网络」默认收起。展开后可给空闲长期屏改时区、语言和出口代理。运行中的空闲屏会重启，先保存工作。主屏沿用默认设置，临时屏和使用中的屏幕只读。代理只用于独立登录屏，账号密码单独存入本机密钥库，保存后不回显。
2. **多屏、文件与接管**
   - 日常用主屏（不可删）。临时屏随任务或会话结束清理。长期屏留存登录态、标签页、文件。默认最多同时运行 6 屏（`DESKTOP_MAX_SCREENS`），每个助手最多 4 长期、3 临时，全局 20 长期。满额时只尝试让一块完全空闲的屏休眠再重试一次，数据保留。有人观看或接管、有活跃任务或浏览器连接、待答登录卡或运行中的托管程序时都不能让位。
   - 若要离开后让软件继续运行，在主屏或长期屏点「更多」→「保持运行」。默认关闭。开启后整块屏幕免于闲置休眠，运行时占用一个屏幕名额。软件无需登记，意外退出也不会因此自动重启。关闭开关会重新计算闲置时间，不会立即停止程序。临时屏不支持这个开关。
   - 每屏文件在 `/data/files/<id>/`，下载进 `downloads/`，上传到 `inbox/`。默认单文件 100 MiB（`DESKTOP_MAX_FILE_BYTES`）、每屏 1 GiB（`DESKTOP_MAX_SCREEN_FILES_BYTES`），同名自动加序号，不接受文件夹或符号链接。剪贴板和中文粘贴上限 512 KB。
3. **填写登录、独立登录、两步验证与通行密钥**
   - Hob 核对域名后出批准卡；同时开着多个标签页或弹出窗口时，会按目标网站域名先匹配对应页面。有多个账号时按条目名和文件夹选，没存过就用录入卡。扫码或第三方登录点「去登录」，接管后登完点「完成」。
   - 默认共享登录的屏幕每 5 秒同步 Cookie，支持「这个网站以后都允许」。**独立登录**创建后不可改、跳过双向同步、不继承永久允许，密码/验证码/通行密钥卡均隐藏并拒收「以后都允许」，只给「不允许」「这次允许」「我自己登录」，同屏同账号同站点保留 10 分钟内短时两步复用。
   - 在「插件 → 密码管理插件」里，默认关闭「代填两步验证码」与「使用通行密钥」。开启后可代填验证码或临时挂载通行密钥（批准后仅挂 2 分钟），配合 `save_2fa_secret` 与 `add_passkey`。

## 助手能代办什么

- 开启「执行命令」后，用 `playwright-cli` 接续网页；遇到浏览器原生弹窗（DOM 外），输出尾部会附带提示，并用 `desktop_browser_ui` 处理：`action="inspect"` 查看待选 FedCM、权限状态、摄像头/麦克风数量与通行密钥指引；`action="request_fedcm"` / `action="request_permission"` / `action="request_http_auth"` 先出批准卡（密码不经模型），批准后由 Hob 经 CDP `FedCm`、`Browser.setPermission`、`Fetch.continueWithAuth` 执行（`action="dismiss_fedcm"` 直接关闭）。JS 对话框用 `dialog-accept`，普通文件框用 `upload`（读 Hob 本机路径，容器文件先用 `desktop_files` 拉回）；`showOpenFilePicker()` 受 CDP 拦截限制不支持自动传文件；网站已弹出「插入安全密钥」后不能中途注认证器，需关闭或刷新再走 `login` / `add_passkey` 预挂。用 `desktop_window`、`desktop_screenshot` 和 `desktop_action` 管理窗口、裁剪截图及定向输入（非 ASCII 自动粘贴）。
- `desktop_exec` 在当前屏跑命令（绑 `DISPLAY`，默认 `/data/home`，1–600 秒，单流 128 KiB）。`desktop_app` 托管非浏览器图形程序，支持日志、启停、退避重启；长期屏可自启，临时屏仅一次性运行。
- `desktop_files` 支持 `list`、`push`、`pull`（需「修改文件」）、`delete`。`start_job` 的 `desktop` 可指定屏；任务可切同助手长期屏或管自有临时屏，删长期屏先发确认卡并永久清空登录态与文件。
- 主屏沿用默认环境；建屏可设 IANA 时区、BCP 47 语言及出口代理（`desktop_screen(action="create", proxy_preset="office")` 或无认证 `proxy`，自动启独立登录，仅浏览器及遵循代理变量的程序生效）。临时屏环境固定，空闲长期屏可用 `desktop_screen(action="update")` 修改（传 `null` 恢复默认，空串忽略）。
- 禁「执行命令」后仅留分屏、文件和登录交接；接管时桌面操作暂停。助手/任务 `bash` 脚本仅可调 `desktop_files`，定时检查与 Hob 应用无桌面工具。
- 登录用 `login`，注册改密用 `fill_new_password`。主助手用 `show_settings` 查配置、`update_settings(area="desktop", changes={proxyPresets: [...]})` 存无凭据预设；需认证时用 `request_secret(area="desktop", field="proxy:<预设id>", reason="…")` 收账密，不经聊天或参数。

## 常见情况

- 连不上云桌面时，先用「测试连接」核对地址和令牌。跨容器访问请用局域网地址或服务名，反代需放行 `/api/desktop/vnc` 的 WebSocket 升级。休眠的屏幕点开即可。
- **旧版 `hob-desktop` 镜像升级提示**
  缺少多屏、文件、命令、托管、保持运行（`screen-keep-running`）、代理（`screen-proxy`）或区域（`screen-locale`）能力时，拉取或重建最新镜像并重启容器。旧版仍可用主屏与浏览器。缺 `windows` 时不支持窗口控制、窗口/区域裁剪缩放截图和窗口定向输入，仍可不带参数整屏截图、按屏幕绝对坐标点击。
- 代理屏启动失败时，检查预设是否还在、需要认证的预设是否已填凭据。缺预设或所需凭据时拒绝启动，不自动切回直连。
- 429 时先关闲置屏。文件传输失败时检查配额、写权限和下载进度，等 `.crdownload` 完成。
- 软件补装失败先查权限、软件源和包清单。登录失败时核对域名。两步验证只显示二维码时点「手动输入」显示文字密钥。通行密钥挂载超时请重新调用 `login`。
