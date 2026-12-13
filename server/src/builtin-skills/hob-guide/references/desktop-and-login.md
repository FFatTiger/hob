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

- 开启「执行命令」后，用 `playwright-cli` 接续当前网页。遇到浏览器自己画的界面（DOM 之外、`playwright-cli` 碰不到的弹窗），`playwright-cli` 会在输出尾部附带原生界面提示，并用 `desktop_browser_ui` 处理：
  - **FedCM 联合登录弹窗**：`action="inspect"` 查看正在等待的账号列表或身份提供方确认框；`action="request_fedcm"` 发出用户批准卡，批准后由 Hob 通过 CDP `FedCm.selectAccount` / `FedCm.clickDialogButton` 点选（用户接管云桌面时原生弹窗照常可用）；`action="dismiss_fedcm"` 关闭弹窗。
  - **网页权限（通知、定位、摄像头、麦克风、剪贴板）**：`action="inspect"` 查看当前站点各权限状态及容器内摄像头/麦克风设备数量；`action="request_permission"` 出批准卡请用户允许或拒绝，批准后由 Hob 通过 CDP `Browser.setPermission` 生效。容器无物理摄像头与麦克风硬件，`getUserMedia` 会直接报 `NotFoundError`；无 GPS 源时定位授权后仍可能超时。
  - **HTTP 基本/摘要认证**：遇到 `ERR_INVALID_AUTH_CREDENTIALS` 或 401 弹窗时，调 `action="request_http_auth"` 探测认证域（`Fetch.authRequired`）并出批准卡（匹配密码库条目或请用户提交/接管），批准后由 Hob 通过 `Fetch.continueWithAuth` 完成认证，密码不经过模型。
  - **JS 对话框、文件选择器与通行密钥边界**：`alert` / `confirm` / `prompt` / `beforeunload` 用 `playwright-cli dialog-accept` / `dialog-dismiss`；普通 `<input type="file">` 用 `playwright-cli upload`（注意读取的是 Hob 本机路径，容器内文件先用 `desktop_files(action="pull")` 拉回本机）；新式 `showOpenFilePicker()` 受 Chromium CDP 拦截限制无法自动传文件；网站主动弹出系统「插入安全密钥」框后 Chromium 无法中途注入虚拟认证器，需先关闭/刷新页面，再通过 `login(passkey=true)` 或 `add_passkey` 批准预挂认证器后重试。
- 用 `desktop_window`、`desktop_screenshot` 和 `desktop_action` 管理窗口、裁剪截图及定向输入，非 ASCII 文字自动粘贴。
- `desktop_exec` 在当前屏执行命令（跟随 `DISPLAY`，默认目录 `/data/home`，默认 60 秒，可选 1–600 秒，单流 128 KiB）。`desktop_app` 托管非浏览器图形程序，可查最近 500 行日志、启停、退避重启。长期屏支持自启，临时屏只跑一次性程序（`autostart=false`、`restart="never"`）。
- `desktop_files` 支持 `list`、`push`、`pull`、`delete`。拉回文件需「修改文件」权限。`start_job` 的 `desktop` 可指定屏幕。任务可用 `desktop_screen` 切到同助手已有长期屏，只能创建和关闭自有临时屏。删除长期屏时，助手先发确认卡。确认后，屏内的浏览器登录状态、标签页和收件箱、下载目录中的文件都会永久删除。请先下载需要的文件。
- 主屏沿用默认环境。创建屏幕时可选 IANA 时区、BCP 47 语言及代理，如 `desktop_screen(action="create", kind="ephemeral", timezone="Asia/Tokyo", lang="ja-JP", proxy_preset="office")`。也可改用无认证地址 `proxy`。代理要求独立登录，建屏时自动启用。只有浏览器和遵循代理变量的程序会使用代理。临时屏环境固定，助手可用 `desktop_screen(action="update")` 修改空闲长期屏，某项传 `null` 就清除这一项，回到默认；传空字符串会当成没填。
- 禁「执行命令」后仅保留分屏、文件和登录交接。接管时桌面操作暂停。助手和任务的 `bash` 脚本只能调用 `desktop_files` 这一个桌面工具。定时检查脚本和 Hob 应用均无桌面工具或浏览器环境。
- 登录用 `login`，注册或改密用 `fill_new_password`。主助手先用 `show_settings` 查配置。部署锁定连接地址时仍可改 `desktop.proxyPresets`。用 `update_settings(area="desktop", changes={proxyPresets: [...]})` 保存完整的无凭据预设列表。需认证时用 `request_secret(area="desktop", field="proxy:<预设id>", reason="…")` 请用户在卡片里填账密，勿写进聊天、地址或工具参数。

## 常见情况

- 连不上云桌面时，先用「测试连接」核对地址和令牌。跨容器访问请用局域网地址或服务名，反代需放行 `/api/desktop/vnc` 的 WebSocket 升级。休眠的屏幕点开即可。
- **旧版 `hob-desktop` 镜像升级提示**
  缺少多屏、文件、命令、托管、保持运行（`screen-keep-running`）、代理（`screen-proxy`）或区域（`screen-locale`）能力时，拉取或重建最新镜像并重启容器。旧版仍可用主屏与浏览器。缺 `windows` 时不支持窗口控制、窗口/区域裁剪缩放截图和窗口定向输入，仍可不带参数整屏截图、按屏幕绝对坐标点击。
- 代理屏启动失败时，检查预设是否还在、需要认证的预设是否已填凭据。缺预设或所需凭据时拒绝启动，不自动切回直连。
- 429 时先关闲置屏。文件传输失败时检查配额、写权限和下载进度，等 `.crdownload` 完成。
- 软件补装失败先查权限、软件源和包清单。登录失败时核对域名。两步验证只显示二维码时点「手动输入」显示文字密钥。通行密钥挂载超时请重新调用 `login`。
