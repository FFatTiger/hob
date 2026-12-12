<!-- covers: settings/desktop, area:desktop -->

# 云桌面与填写登录

## 是什么

云桌面是独立部署的 Linux 桌面容器（`hob-desktop`），可在右栏小屏或全屏观看与接管。除用 `playwright-cli` 操作浏览器，开「执行命令」的助手和任务还可操作非浏览器 GUI 窗口、执行容器命令并按权限装软件、托管持续运行的桌面 GUI 软件，并通过多屏与每屏文件区传文件和隔离登录态；配合密码管理插件可不经聊天完成登录、两步验证码与通行密钥。

- **分工**：`bash` 跑在 Hob 本机，`desktop_exec` 跑在云桌面容器内并绑定当前屏 `DISPLAY`；网页或本机后台服务用 Hob 应用 `start_app`（见 `references/apps.md`），云桌面 X11 屏内常驻非浏览器 GUI 软件用 `desktop_app`（未托管程序不会自动重启）。
- **安全边界**：默认完全开放云电脑模型，安全边界靠 Docker 容器与宿主机隔离；同容器各屏和进程共享 `/data` 与容器权限。**独立登录只隔离浏览器登录态，不是容器内进程或磁盘安全隔离。**

## 在哪

- **入口**：设置 → 云桌面（「测试连接」「打开桌面」）；启用后对话右栏顶部显示云桌面（实时 / 空闲 / 已休眠）。
- **顶栏**：左起状态（「只看」/「你在操作」、「临时」、「独立登录」锁标、占用提示、接管时「复制到本机」）、**屏幕下拉**（主屏/长期屏/临时屏与运行态）、**文件抽屉**（「桌面文件」图标）、**「更多」菜单**（非主屏「删除屏幕」/「关闭临时屏」二次确认；主屏不可删）、主按钮（**「接管」/「交还」**，登录卡进入为「完成」）与关闭。
- **文件抽屉**：点「桌面文件」打开，或直接拖入本机文件上传至当前屏 `inbox/`。含「上传」「刷新」与**「下载」**（`downloads/`）、**「收件」**（`inbox/`）页签；每项支持复制桌面路径、下载到本机、行内确认删除（不可删顶层目录），未完下载标「下载中」；临时屏顶部提示「临时屏幕的文件会在任务结束后一并清理，需要保留的文件请先下载到本机」。

## 怎么用

1. **连接、权限与持久化（设置 → 云桌面）**：
   - 单独部署或根 `compose.yaml` `docker compose --profile desktop up -d` 启动；环境变量配置时只读显示「由部署配置」。
   - **部署权限**：默认 uid 1000（`hob`）+ 免密 `sudo`（`DESKTOP_ALLOW_SUDO=1`），勿加 `--privileged` 或挂宿主机敏感目录，保持 `127.0.0.1:6080` 或经 HTTPS 反代/私网。设 `DESKTOP_ALLOW_SUDO=0`（加 `--no-new-privs`）或 `--user 1000:1000` 可禁提权（`sudo`/`apt` 不可用，用户级目录仍可用）。
   - **持久化（`/data`）**：用户级天然持久（`HOME=/data/home`，`/data/home/.local/bin`、`/data/apps/bin` 在 `PATH` 最前，`npm_config_prefix=/data/home/.local`，`APPIMAGE_EXTRACT_AND_RUN=1`）；系统包由 dpkg 钩子记入 `/data/system-packages/manifest.json`，`hob-pkg`（`install`/`install-deb`/`add-repo`/`remove`/`list`/`sync`/`restore`）归档本地 `.deb`（SHA-256）与三方源，重建启动后台补装（`DESKTOP_AUTO_RESTORE_PACKAGES=1`，`0` 关闭）。每屏配置 `/data/profiles/<id>`、文件区 `/data/files/<id>/{inbox,downloads}`、托管表 `/data/desktop-apps.json`；临时屏结束即清空，`/data` 与包清单外改动重建丢失。
2. **多屏、文件与接管**：
   - **主屏**（不可删）日常用；**临时屏**（`ephemeral`）并行或干净环境，随任务/会话结束自动清含文件（观看中消失自动收「更多」菜单并提示切回主屏）；**长期屏**（`named`）持久留登录态、标签页、文件与自启软件。默认并发 6 屏（`DESKTOP_MAX_SCREENS`），单助手 4 长期/3 临时（全局 20 长期）；满额只尝试休眠 1 块完全空闲屏（无观看者/托管应用/任务/CDP/接管/待答登录卡）重试一次且不删数据。
   - 浏览器下载进 `downloads/`，选文件与 dock「文件」默认开 `inbox/` 或本屏目录；单文件 100 MiB（`DESKTOP_MAX_FILE_BYTES`）、单屏 1 GiB（`DESKTOP_MAX_SCREEN_FILES_BYTES`），同名追加 `-2`/`-3`，禁拖文件夹、路径穿越与符号链接。剪贴板与中文粘贴上限 512KB。
3. **填写登录、独立登录、两步验证与通行密钥**：
   - 已有账号核对域名出批准卡（多候选消歧、已答只留选中与结果），无账号出录入卡，扫码/三方点「去登录」接管完点「完成」。
   - **共享 vs 独立登录**：默认共享每 5 秒同步 Cookie，支持「这个网站以后都允许」；**独立登录**创建后不可改、跳过双向同步、不继承永久允许，密码/验证码/通行密钥卡均隐藏并拒收「以后都允许」，只给「不允许」「这次允许」「我自己登录」，同屏同账号同站点保留 10 分钟内短时两步复用。
   - **插件开关（插件 → 密码管理插件）**：默认关闭「代填两步验证码」与「使用通行密钥」。开启后可代填验证码或临时挂载通行密钥（批准后仅挂 2 分钟），配合 `save_2fa_secret` 与 `add_passkey`。

## 助手能代办什么

- **网页与 GUI**（需开「执行命令」）：`playwright-cli` 操作当前屏浏览器（接续当前页，换页再 `goto`/`open`）；`desktop_window`、`desktop_screenshot`、`desktop_action` 管理窗口、裁剪缩放截图与窗口定向输入（非 ASCII 自动粘贴），不强切浏览器。
- **容器命令与桌面软件托管**（需开「执行命令」）：`desktop_exec` 跑容器命令与按权限装软件（默认 `/data/home`、1–600s、单流 128 KiB）；`desktop_app`（`list`/`start`/`stop`/`restart`/`logs`/`remove`）托管常驻非浏览器 GUI 程序，支持退避重启（10 分钟 4 次熔断）、500 行日志、长期屏 `autostart` 与运行期保活（临时屏禁 `autostart=true`）。
- **文件与多屏**：`desktop_files`（`list`/`push`/`pull`/`delete`）互传 `inbox/`/`downloads/`（`pull` 需「修改文件」；**临时屏结束前先拉回要保留的文件**）；`start_job` 的 `desktop` 与 `desktop_screen`（`list`/`create`/`use`/`close`）管理切屏（不删数据；任务仅建关自有临时屏，助手删长期屏发确认卡）。
- **权限与脚本边界**：禁「执行命令」时不注册 `bash`、`desktop_window`、`desktop_screenshot`、`desktop_action`、`desktop_exec`、`desktop_app`、`start_app`（也不列 `playwright-cli` 技能），仅留 `desktop_screen`、`desktop_files` 与登录交接；接管期桌面操作暂停。助手/任务 `bash` 脚本仅放行 `desktop_files`；**定时检查脚本与 Hob 应用均不接入云桌面工具或浏览器环境**。
- **登录与设置**：`login`、`fill_new_password`、`save_2fa_secret`、`add_passkey`；未锁定环境变量时主助手可用 `show_settings`、`update_settings`、`request_secret` 改配置。
- **仅界面可做**：接管点击、文件抽屉手动上传下载、「更多」删屏、审批卡确认、开关插件两步验证/通行密钥、点「打开桌面」。

## 常见情况

- **连不上 `127.0.0.1` 或云桌面**：跨容器改用局域网或服务名；测试连接排地址/令牌，反代放行 `/api/desktop/vnc` WS；已休眠点开即可。
- **旧版 `hob-desktop` 镜像升级提示**：缺 `screen-delete`/`screen-isolation`/`screen-ephemeral` 时主屏可用、多屏/独立登录报错不降级；缺 `screen-files`/`exec`/`desktop-apps` 时对应功能报错；缺 `windows` 时整屏截图与绝对坐标照常、窗口参数提示升级。拉取或重建最新 `hob-desktop` 并重启容器。
- **429 上限 / 临时屏丢文件 / 传输失败**：满额先关闲置屏；临时屏随结束清文件，提前拉回或下载；核对 100 MiB / 1 GiB 配额、勿拖文件夹、等 `.crdownload` 完成并确认写权限。
- **`sudo` 禁用或包未恢复 / 登录异常**：查 `DESKTOP_ALLOW_SUDO=0`、`--user 1000:1000` 或 `DESKTOP_AUTO_RESTORE_PACKAGES=0`，无提权改用 `/data/home/.local`；网址不匹配核域名，二维码页点「手动输入」显密钥，通行密钥 2 分钟超时重调 `login`。
