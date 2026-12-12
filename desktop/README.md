# Hob 云桌面（hob-desktop）

Hob 的可选云桌面服务：一个容器按需为每个助手启动独立的 Xtigervnc、openbox、dock 和浏览器。浏览器登录状态保存在 `/data/profiles/<屏幕 id>`；容器启动时不预开屏幕。amd64 和 arm64 使用官方 Google Chrome；其他架构回退 Chromium，实际浏览器由 `/api/health` 报告。Hob 通过「地址 + 令牌」连接，观看画面也经 Hob 转发。

桌面带 dock：底部居中的 tint2 里有预装软件（浏览器 / 终端 / 文件 / 文本编辑 / 图片 / 计算器）、正在运行的窗口和时钟，背景是一张随镜像打包的壁纸，桌面上不放图标。

## 起停

```sh
cd desktop
docker compose up -d          # 默认只监听 127.0.0.1:6080
# 或不用 compose：
docker run -d --name hob-desktop -p 127.0.0.1:6080:6080 --shm-size=1g --stop-timeout=60 -v hob-desktop-data:/data ghcr.io/ffattiger/hob-desktop:latest
```

环境变量：`TZ`（IANA 时区名，默认 `UTC`）、`DESKTOP_LANG`（BCP 47 语言标签，默认 `zh-CN`，如 `en-US`、`ja-JP`）、`DESKTOP_RESOLUTION`（默认 `1280x800`）、`DESKTOP_TOKEN`（自定义令牌）、`DESKTOP_PORT`（容器内端口，默认 6080）、`DESKTOP_IDLE_MINUTES`（空闲回收分钟数，默认 30，允许小数）、`DESKTOP_MAX_SCREENS`（同时运行上限，默认 6）、`DESKTOP_EPHEMERAL_ORPHAN_MINUTES`（孤儿临时屏清理阈值，默认 60 分钟，允许小数）、`DESKTOP_MAX_FILE_BYTES`（单文件上传上限字节数，默认 `104857600` 即 100 MiB）、`DESKTOP_MAX_SCREEN_FILES_BYTES`（单屏文件区总配额字节数，默认 `1073741824` 即 1 GiB）、`DESKTOP_ALLOW_SUDO`（默认 `1`，开启容器内 uid 1000 `hob` 免密 `sudo`；设为 `0`/`false` 时移除 sudoers 并在降权时加 `--no-new-privs` 锁死 setuid 提权）、`DESKTOP_AUTO_RESTORE_PACKAGES`（默认 `1`，容器重启/重建时在后台非阻塞自动补装 `/data/system-packages/manifest.json` 声明的系统包；设为 `0` 关闭）。时区、语言、分辨率一起决定桌面环境：网站会对照 IP 所在地、时区、语言和屏幕，出口不在国内就别把前三项留在默认值。`DESKTOP_LANG` 写法不合法，或镜像里做不出这个语言的 locale 时，容器启动就报错并说明原因，不会退回中文。有观看者或 CDP 连接的屏幕不会被回收；右栏预览（VNC 带 `preview=1`）照常推画面，但不算观看者、不刷新最近活动时间，屏幕到点照样回收，回收时预览一起断开。关闭屏幕保留登录数据；已停止的临时屏（`ephemeral: true`）超过 `DESKTOP_EPHEMERAL_ORPHAN_MINUTES` 后会由后台定时任务（默认每 5 分钟扫描一次）自动清理目录与元数据。可用 `docker compose config` 检查配置。

## 令牌

首次启动自动生成（32 字节随机数，0600 存 `/data/token`）：

```sh
docker exec hob-desktop cat /data/token
```

在 Hob 的 设置 → 云桌面 里填：地址 `http://<这台机器>:6080` + 这个令牌。设了 `DESKTOP_TOKEN` 就以环境变量为准，`/data/token` 不再生成。

## 和 Hob 一起部署

在 Hob 根目录 `compose.yaml` 旁边的 `.env` 里写好 `HOB_PASSWORD`，一条命令同时启动 Hob 和云桌面：

```sh
docker compose --profile desktop up -d
```

桌面端口不映射到宿主机；Hob 从共享卷读取自动生成的令牌，设置 → 云桌面 显示「由部署配置」。时区和语言（`TZ`、`DESKTOP_LANG`）也写在这个 `.env` 里。不加 profile 时 Hob 单独运行，云桌面显示未配置。

单独部署（见上面的「起停」）时，在 Hob 的设置里填地址和令牌。没有启动 desktop profile、共享令牌文件不存在或为空时，Hob 用设置里填的云桌面；令牌文件出现后，以 Compose 部署为准。

- 每个助手的屏幕在第一次使用时启动，默认和同容器内其他共享屏幕共用浏览器登录状态（每 5 秒同步一次 cookie，其他共享浏览器的同网站页面会在登录态变化后刷新，任务正在使用时延后刷新）。启动屏幕时也可通过可选请求体 `{ isolated?, ephemeral?, title? }` 开启独立登录隔离、标记临时屏或设置展示标题；元数据以 `0600` 持久化在 `/data/screen-meta/<屏幕 id>.json`（与 `/data/profiles/` 同级），`isolated` 与 `ephemeral` 创建后不可变。`isolated: true` 的屏幕完全跳过首次迁移、定时同步、跨屏推送与关闭同步（`browser/sync` 返回 `{ cookies: 0, skipped: true }`）。支持 `PATCH /api/screens/:id/meta` 更新展示标题，以及 `DELETE /api/screens/:id` 幂等停屏并彻底删除 profile、元数据、每屏文件交换区 `/data/files/<屏幕 id>` 与同步追踪记录（保留全局共享 cookie 本体）。`/api/health` 返回 `capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "system-packages", "exec", "desktop-apps", "windows"]`、`sudoAvailable`、`packagesRestore` 及 `limits: { maxFileBytes, maxScreenFilesBytes }`，`health.screens[]` 与 `WS /api/events` 同步报告各屏的 `isolated` 与 `ephemeral` 标志。
- **每屏文件交换区与流式传输 API**：每块屏幕拥有独立的 `/data/files/<屏幕 id>/{inbox,downloads}`（`0700`，与 `/data/profiles`、`/data/shared-login`、`/data/screen-meta`、`/data/token` 物理隔离）。启动浏览器前预写 `Default/Preferences`（下载目录指向 `downloads/`、免弹窗、文件选择默认打开 `inbox/`），连上 CDP 后再执行 `Browser.setDownloadBehavior` 双保险对齐；进程环境注入 `DESKTOP_FILES_DIR=/data/files/<屏幕 id>`，dock「文件」图标默认打开当前屏幕的文件交换区（未设置时回退 `/data/home`）。HTTP 接口严格仅限总令牌（`dock` 令牌一律 `401`），严拒路径穿越（`400`）与任何层级的符号链接（`403 symlink_forbidden`）：
  - `GET /api/screens/:id/files`：列目录（支持 `dir=inbox|downloads|<子目录>`、`prefix`、`recursive=1`、`limit` 最大 500），返回 `{ root, dir, entries, truncated, totalBytes }`，`.crdownload`/`.part`/`.tmp` 标记 `incomplete: true`。
  - `PUT /api/screens/:id/files/content?path=...`：原始字节流上传（支持 `conflict=rename|overwrite|fail` 或 `overwrite=true|false`，默认冲突自动追加 `-2`、`-3`），边写临时文件边计字节并原子 `rename`，超单文件上限返回 `413`、超单屏配额返回 `507` 且不留半截临时文件，返回 `201 { path, desktopPath, name, size, sha256 }`。
  - `GET /api/screens/:id/files/content?path=...`：流式下载（`O_RDONLY | O_NOFOLLOW` + `fstat().isFile()`），附带安全 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 与 `X-Desktop-Path`。
  - `DELETE /api/screens/:id/files/content?path=...`：幂等删除单个文件或空目录（禁止删除 `inbox`/`downloads` 顶层目录自身）。
  - 孤儿临时屏 GC 同步清扫对应的 `/data/files/<id>` 与过期孤儿 `/data/files/ep-*` 目录。
- **非浏览器 GUI 窗口控制、裁剪缩放截图与定向输入（能力标记 `"windows"`，严格仅限总令牌，`dock` 令牌一律 `401`）**：
  - `GET /api/screens/:id/windows`：列出当前屏真实可见的普通应用窗口（稳定十六进制 ID、标题、类别、PID、真实几何、聚焦/最小化/最大化状态，过滤桌面和 `tint2` dock；屏幕未运行时返回 `{ screenRunning: false, windows: [] }`）。
  - `POST /api/screens/:id/windows/:wid/focus`、`geometry`（`{ x?, y?, width?, height?, state?: "normal"|"maximized"|"minimized" }`）、`close`（发送 `WM_DELETE_WINDOW` 正常关闭请求）：均经独立 argv 调用 `wmctrl`/`xdotool`/`xprop`（不经 shell），先校验目标窗口仍在当前屏且非系统窗口，避免误操作其他窗口。
  - `GET /api/screens/:id/screenshot`：兼容无参原始全屏 PNG，同时支持 `windowId` 或 `x,y,w,h` 裁剪、`maxWidth` 等比缩小（纯 Node 内置 zlib PNG 处理，零新增依赖）与 `focus=1|0`，并通过 ASCII 安全 JSON 响应头 `X-Hob-Screenshot-Meta` 返回区域原点、原始/输出尺寸和缩放比。
  - `POST /api/screens/:id/input`：保留原有 `{ actions }` 与 ASCII 输入协议，新增可选 `windowId`、`coordSpace: "screen"|"window"`（自动校验窗口边界并换算为屏幕坐标）、显式 `paste` 动作（支持自定义快捷键如 `ctrl+shift+v`），以及 `type` 含中文或其他非 ASCII 字符时自动复用同屏串行剪贴板粘贴。
- 登录 Hob 的人都能观看和接管任意一块屏幕；普通接管和登录卡接管都在同一个带调试口的浏览器里操作，交还时同步一次 cookie（独立登录屏自动跳过同步）。

Hob 前面有反向代理时，桌面画面需要 `/api/desktop/vnc` 支持 WebSocket 升级；同时建议把实时事件 `/api/events/ws` 一并放行升级（不配时实时事件会自动退回 SSE，但配好可避免 HTTP/1.1 的 6 连接上限）。nginx 示例：

```nginx
location ~ ^/api/(desktop/vnc|events/ws)$ {
    proxy_pass http://127.0.0.1:30148;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

资源占用（桌面 v2，一台 amd64 机器上实测）：镜像占用 2.03 GB；不开屏幕时内存 23.5 MiB，一块 Chrome 屏幕打开 example.com 时 354.9 MiB，三块 Chrome 屏幕打开新标签页时 1017 MiB。实际占用随机器和页面而变。

## 桌面

- dock（tint2）和壁纸由 desktopd 拉起：壁纸是一次性的 `hsetroot -fill`（按窗口比例裁切铺满，改分辨率也满屏），dock 挂了会在 2 秒后自动重启，都不是关键进程，不会让容器退出。配置在 `dock/` 和 `openbox/rc.xml`，随镜像走，不依赖 `/data/home` 里的用户配置。
- dock 的「浏览器」通过本机 desktopd 接口启动并置前当前屏幕的浏览器，复用相同 profile 和沙箱降级逻辑，不会创建另一份登录状态；`dock` 令牌仅允许以空请求体调用当前屏幕的 `browser/start` 与 `browser/focus`，不能修改屏幕元数据、访问 `/windows*`、`/files*` 或 `/api/packages*`、或调用 `DELETE /api/screens/:id`。
- 浏览器窗口类名为 `hob-<屏幕 id>`；标题优先使用屏幕元数据里的自定义标题（单行裁剪 ≤64 字），生成「`<标题>` 的浏览器 — `<网页标题>`」，未设置时回退「`<屏幕 id>` 的浏览器」。
- 每块屏幕启动独立的 `dbus-daemon --session`（随屏停而停并清理 socket），并通过 `/tmp/runtime-hob`（`0700`）提供 `XDG_RUNTIME_DIR`，确保 Electron / GTK / LibreOffice 等桌面程序正常运行。
- 界面语言由 `DESKTOP_LANG` 定：dock、文件管理器、终端等所有程序的 `LANG`/`LANGUAGE`，浏览器界面语言（`--lang`），以及浏览器发给网站的 `Accept-Language` 和 `navigator.languages`（`--accept-lang`）。入口脚本以 root 启动时初始化 `/usr/lib/locale` 与 `/data` 持久目录属主并按 `DESKTOP_ALLOW_SUDO` 配置 sudoers，随后通过 `setpriv` 降权到 uid 1000（`hob`，shell 为 `/bin/bash`）运行 `desktopd`（部署方显式使用 `--user 1000:1000` 启动时会自动跳过 root 步骤直接运行）；对应的 `xx_RR.UTF-8` 镜像里没有时，`desktopd` 启动阶段用 `localedef` 补编。已有的浏览器 profile 也按部署配置，用户在浏览器设置里自己改的语言会被盖掉。图标统一用 Adwaita。

## 软件安装与跨重建持久化

- **用户级目录（天然落 `/data`，重建零重装）**：默认环境与 `/etc/profile.d/hob-path.sh` 统一将 `/data/home/.local/bin` 与 `/data/apps/bin` 置于 `PATH` 最前，并设置 `HOME=/data/home`、`npm_config_prefix=/data/home/.local`、`APPIMAGE_EXTRACT_AND_RUN=1`（支持在标准 Docker 容器内免 FUSE 运行 AppImage）。
- **系统级 `apt` / 本地 `.deb` 声明式持久化（`/data/system-packages/`）**：
  - 镜像构建时将基础包列表固化在 `/app/base-packages.list`，并安装 `/etc/apt/apt.conf.d/99hob-persist` 钩子：每次普通 `sudo apt install` / `remove` 后自动增量同步到 `/data/system-packages/manifest.json`。
  - 容器内提供 `/usr/local/bin/hob-pkg`：`hob-pkg install <pkg...>`、`hob-pkg install-deb <file.deb>`（将本地 `.deb` 连同 SHA-256 归档到 `/data/system-packages/debs/`，确保镜像重建时可离线可靠补装）、`hob-pkg add-repo <name> <list-file> [keyring]`、`hob-pkg remove <pkg...>`、`hob-pkg list`、`hob-pkg sync`、`hob-pkg restore`。
  - **非阻塞启动补装**：`desktopd` 启动立即监听 6080，不阻塞健康检查，同时后台异步核对并补装缺失包（全部已装时走快速路径，毫秒级进入 `done`；`sudo` 不可用且存在缺失包时明确报告失败原因）。
  - 提供总令牌鉴权接口（严禁 `dock` 令牌访问）：`GET /api/packages`、`POST /api/packages/restore`、`DELETE /api/packages/:name`（可选 `?uninstall=1` 同时卸载）；`/api/health` 同步汇报 `sudoAvailable` 与 `packagesRestore` 状态。

## 安全

- **完全开放云电脑边界（诚实说明）**：`hob-desktop` 默认采用「完全开放的 Linux 云电脑容器」模型——容器内以 uid 1000（`hob`）运行并默认开启免密 `sudo`，助手和后台任务可在容器内自由执行命令、安装持久化系统软件并运行桌面应用；容器内各进程共享同一个 `/data` 持久化卷（包含浏览器登录态 Cookie 与已装软件），**安全边界由 Docker 容器与宿主机隔离承担，而非容器内强沙箱**。部署建议：
  - **不要**给容器加 `--privileged` 或挂载宿主机敏感目录；
  - 保持默认 `127.0.0.1:6080` 绑定，跨机器访问务必走 HTTPS 反向代理或私网隧道；
  - 如希望关闭容器内提权，请设置 `DESKTOP_ALLOW_SUDO=0`（入口脚本删除 `/etc/sudoers.d/hob` 并在 `setpriv` 降权时附加 `--no-new-privs` 内核级锁死 setuid），或显式以 `--user 1000:1000` 运行容器。
- **环境变量严格脱敏**：桌面内进程（浏览器、openbox、终端、命令执行等）的环境构造彻底剥离 `DESKTOP_TOKEN`、`DESKTOP_TOKEN_EXPORT`、`DESKTOP_DOCK_TOKEN`、其他内部 `DESKTOP_*` 配置及全部 `HOB_*` 前缀变量；仅 `tint2` dock 进程持有最小权限的本屏 `DESKTOP_DOCK_TOKEN`（仅限空请求体调用本屏 `browser/start` 与 `browser/focus`），且 dock 启动的终端、文件管理器、编辑器、看图与计算器等非浏览器启动器均通过 `env -u DESKTOP_DOCK_TOKEN` 清除该变量。
- 所有 HTTP / WebSocket 请求都要 `Authorization: Bearer <令牌>`（常量时间比较），不支持 URL 传令牌；VNC(5900+) 和 CDP（随机端口）只监听容器内回环，不要映射它们。
- 令牌以明文走 HTTP，同一网络内可被嗅探：跨机器访问请走 HTTPS 反向代理或内网/隧道；默认端口只绑 `127.0.0.1`。
- 容器通过 Chromium 托管策略 `CommandLineFlagSecurityWarningsEnabled: false` 隐藏命令行安全提示条，策略只控制警告显示，不启用沙箱。某些宿主或容器策略不允许 Chromium 沙箱创建命名空间，服务会记录警告并退回 `--no-sandbox`；此时浏览器隔离只剩容器边界。建议在可信站点使用，敏感用途应部署在独立虚拟机或支持浏览器沙箱的宿主；不要用 privileged 或关闭 seccomp 来绕过。
- 关闭时须留足时间让浏览器保存登录态：Compose 已设置 60 秒，手动运行也要加 `--stop-timeout=60`。
- `/data` 里有浏览器登录态（cookie、密码管理器数据），和密码一样敏感：备份、迁移、删除卷时注意。
- 站点登录要由人在桌面里手动完成（Hob 的「打开桌面」）；agent 不代登，浏览器使用统一启动设置，不做随机指纹。

## English

Hob's optional cloud desktop: an open Linux cloud-computer container that creates a separate Xtigervnc, openbox, per-screen `dbus-daemon --session`, dock and browser on demand for each assistant. No screens start at container boot. Official Google Chrome is used on amd64 and arm64; other architectures fall back to Chromium. `TZ` (IANA zone, default UTC) and `DESKTOP_LANG` (BCP 47 tag, default `zh-CN`) set the desktop's timezone and language, and `DESKTOP_RESOLUTION` sets the screen size: websites compare the IP's location with timezone, language and screen, so keep them consistent with the egress network. The language drives `LANG`/`LANGUAGE` of every desktop program, the browser UI language, and the `Accept-Language` / `navigator.languages` the browser sends. The entrypoint starts as `root` to configure passwordless `sudo` (controlled by `DESKTOP_ALLOW_SUDO`, default `1`) and initialize ownership on `/data` persistent directories, `/tmp/runtime-hob` (`0700`) and `/usr/lib/locale` (never following symlinks), then drops privileges via `setpriv` to uid 1000 (`hob`, shell `/bin/bash`; adding `--no-new-privs` when `DESKTOP_ALLOW_SUDO=0`). Running explicitly with `--user 1000:1000` skips root initialization for full backward compatibility. A missing `xx_RR.UTF-8` locale is generated at startup; an invalid `DESKTOP_LANG` stops the container with the reason instead of falling back. Existing browser profiles follow the deployment setting, so a language picked in browser settings gets overridden. `DESKTOP_IDLE_MINUTES` (default 30, fractional values allowed) controls idle reclamation, `DESKTOP_MAX_SCREENS` (default 6) limits concurrent screens, `DESKTOP_EPHEMERAL_ORPHAN_MINUTES` (default 60, fractional values allowed) controls periodic orphan GC (scanned every 5 minutes by default) that deletes stopped `ephemeral` screen profiles, metadata, and per-screen file exchange directories (plus stale orphaned `/data/files/ep-*` directories) after the threshold elapses, `DESKTOP_MAX_FILE_BYTES` (default `104857600`, 100 MiB) and `DESKTOP_MAX_SCREEN_FILES_BYTES` (default `1073741824`, 1 GiB) bound per-file upload size and per-screen total file exchange storage, and `DESKTOP_AUTO_RESTORE_PACKAGES` (default `1`) controls non-blocking background restoration of persisted system packages on boot. Connected viewers or CDP clients prevent reclamation. A sidebar preview (VNC with `preview=1`) still receives the screen but does not count as a viewer and does not refresh the activity time, so the screen is reclaimed on schedule and the preview closes with it. Browser profiles persist under `/data/profiles/<screen-id>`, optional per-screen metadata (`isolated`, `ephemeral`, `title`, timestamps) persists at `/data/screen-meta/<screen-id>.json` (`0600`), and per-screen file exchange storage lives under `/data/files/<screen-id>/{inbox,downloads}` (`0700`, physically isolated from `/data/profiles`, `/data/shared-login`, `/data/screen-meta`, and `/data/token`). `GET /api/health` advertises `capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "system-packages", "exec", "desktop-apps", "windows"]`, `sudoAvailable`, `packagesRestore`, and `limits: { maxFileBytes, maxScreenFilesBytes }`, and both `/api/health` and `WS /api/events` include `isolated` and `ephemeral` on every screen entry. Before launching Chromium/Chrome, `desktopd` pre-populates `Default/Preferences` (`download.default_directory`, `prompt_for_download: false`, `savefile.default_directory`, `selectfile.last_directory`) and invokes CDP `Browser.setDownloadBehavior` after connect; child processes receive `DESKTOP_FILES_DIR=/data/files/<screen-id>` and the dock Files launcher opens `$DESKTOP_FILES_DIR` (falling back to `/data/home`). Master-token-only streaming file endpoints (`dock` tokens always receive `401`; path traversal returns `400`; symlinks at any segment return `403 symlink_forbidden`) provide `GET /api/screens/:id/files` (optional `dir`, `prefix`, `recursive=1`, `limit` ≤ 500; marks `.crdownload`/`.part`/`.tmp` as `incomplete: true`), `PUT /api/screens/:id/files/content?path=...` (raw byte stream, `conflict=rename|overwrite|fail` or `overwrite=true|false`, atomic temp-file rename, `413` on per-file limit and `507` on per-screen quota without leftover temp files), `GET /api/screens/:id/files/content?path=...` (streaming download via `O_RDONLY | O_NOFOLLOW` + `fstat().isFile()`, safe `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `X-Desktop-Path`), and `DELETE /api/screens/:id/files/content?path=...` (idempotent deletion of a single file or empty directory; refuses deleting top-level `inbox`/`downloads`). `POST /api/screens/:id/start` and `POST /api/screens/:id/browser/start` accept an optional JSON body `{ isolated?, ephemeral?, title? }` (empty bodies remain fully backward-compatible; `isolated` and `ephemeral` are immutable once created and reject conflicts with `409`). Screens with `isolated: true` are bidirectionally isolated from shared cookie migration, 5-second sync, cross-browser pushes, and close sync, and return `200 { cookies: 0, skipped: true }` from `POST /api/screens/:id/browser/sync`. `PATCH /api/screens/:id/meta` updates the display title (single-line, trimmed to ≤64 chars, preferred for browser window titles) while rejecting `isolated`/`ephemeral` edits. `DELETE /api/screens/:id` (master token only) idempotently stops the screen, removes `/data/profiles/<id>`, `/data/screen-meta/<id>.json`, and `/data/files/<id>`, and removes the profile's sync marker while keeping shared cookies intact.

**Persistent software installation.** User-level tools automatically persist under `/data` (`/data/home/.local/bin` and `/data/apps/bin` are prepended to `PATH` via both desktopd env and `/etc/profile.d/hob-path.sh`, with `npm_config_prefix=/data/home/.local` and `APPIMAGE_EXTRACT_AND_RUN=1` for FUSE-free AppImages). System-level `apt` packages and local `.deb` installers persist declaratively under `/data/system-packages/` (`manifest.json`, `debs/`, `sources/`, `keyrings/`): a `DPkg::Post-Invoke` hook incrementally records manual `apt` packages beyond `/app/base-packages.list`, and `/usr/local/bin/hob-pkg` (`install`, `install-deb`, `add-repo`, `remove`, `list`, `sync`, `restore`) archives local `.deb` files with SHA-256 verification so container rebuilds restore offline reliably. On boot, `desktopd` binds port 6080 immediately and reconciles missing packages asynchronously without blocking readiness; `GET /api/packages`, `POST /api/packages/restore`, and `DELETE /api/packages/:name` (`?uninstall=1`) are strictly master-token only.

**Security boundary (open cloud computer model).** By default `hob-desktop` operates as a fully open Linux cloud-computer container: uid 1000 `hob` has passwordless `sudo`, assistants and jobs can run arbitrary commands, install system software, and run desktop applications, and processes inside the container share the `/data` volume (browser cookies and installed software). **The security boundary is Docker container isolation from the host, not a sandbox inside the container.** Never pass `--privileged`, never bind-mount sensitive host directories, and keep the default `127.0.0.1:6080` binding (or use an HTTPS reverse proxy / private tunnel). Set `DESKTOP_ALLOW_SUDO=0` (removes `/etc/sudoers.d/hob` and applies `setpriv --no-new-privs`) or run with `--user 1000:1000` if you want to disable privilege escalation inside the container. Child process environments are strictly scrubbed (`DESKTOP_TOKEN`, `DESKTOP_TOKEN_EXPORT`, `DESKTOP_DOCK_TOKEN`, internal `DESKTOP_*` config vars, and all `HOB_*` variables are stripped from screen processes; only the `tint2` dock receives its per-screen `DESKTOP_DOCK_TOKEN`, which is stripped again when launching the terminal, file manager, and other non-browser dock launchers). The per-screen dock token is restricted to empty-body `browser/start` and `browser/focus` for its own screen and cannot access `PATCH /meta`, `DELETE`, `/windows*`, `/files*`, or `/api/packages*`. Master-token-only window control endpoints (`GET /api/screens/:id/windows`, `POST /api/screens/:id/windows/:wid/(focus|geometry|close)`) filter out desktop and `tint2` dock windows, validate target windows on the requested screen's `DISPLAY`, and invoke `wmctrl`/`xdotool`/`xprop` with explicit argv arrays; `GET /api/screens/:id/screenshot` remains compatible with raw full-screen PNG while adding `windowId`, `x,y,w,h`, `maxWidth` downscaling, and the `X-Hob-Screenshot-Meta` header; `POST /api/screens/:id/input` adds `windowId`, `coordSpace: "screen"|"window"`, explicit `paste` actions, and automatic serialized clipboard paste for non-ASCII `type` input while preserving ASCII typing. `desktopd` exposes one token-protected HTTP/WS port (default 6080). The desktop comes with a bottom dock (tint2: launchers for browser / terminal / files / text editor / images / calculator, plus running windows and a clock) and a bundled wallpaper; desktopd starts both and restarts the dock if it dies. Deploy it on any Docker host (amd64/arm64) with `docker compose up -d` or `docker run -d --name hob-desktop -p 127.0.0.1:6080:6080 --shm-size=1g --stop-timeout=60 -v hob-desktop-data:/data ghcr.io/ffattiger/hob-desktop:latest`. Every request (including WebSocket upgrades) must carry `Authorization: Bearer <token>`; the token is auto-generated on first start — read it with `docker exec hob-desktop cat /data/token` — or set your own via `DESKTOP_TOKEN`. VNC (5900+) and CDP (random port) bind to the container's loopback only and must never be published. The token travels in cleartext over HTTP, so use an HTTPS reverse proxy or a private network for cross-machine access; keep the default loopback binding otherwise. `/data` holds browser login state (cookies) and is as sensitive as a password. Log into websites manually via Hob's desktop view — the agent never drives logins.

**Running it with Hob.** With `HOB_PASSWORD` set in the `.env` next to Hob's root `compose.yaml`, `docker compose --profile desktop up -d` starts Hob and the desktop together. The desktop is not published to the host network; Hob reads the generated token from a shared volume and shows **由部署配置** in Settings → Cloud desktop. `TZ` and `DESKTOP_LANG` go in the same `.env`. Without the profile Hob runs alone and the desktop is unconfigured. For a separate deployment, enter the URL and token in Hob's settings; while the profile is not running and the shared token file is absent or empty, Hob uses the settings, and once the token file appears the Compose deployment takes precedence. Each assistant's screen starts on first use and shares its browser login state with that assistant's jobs; desktopd checks cookies every 5 seconds, pushes changes to other open browsers, and refreshes pages on the same site after a login-state change. A browser in use by a job or assistant is refreshed when it becomes idle. Anyone signed into Hob can view and take over any screen. Login-card takeover uses the same remote-debugging browser and returns to the assistant after one cookie sync. Behind a reverse proxy, Hob's desktop view needs WebSocket upgrades on `/api/desktop/vnc`, and upgrading `/api/events/ws` as well is recommended so live events use WebSocket instead of falling back to SSE (see the nginx example above). Measured for desktop v2 on an amd64 host: the image used 2.03 GB of disk; memory was 23.5 MiB with no screens, 354.9 MiB with one Chrome screen on example.com, and 1017 MiB with three Chrome screens on new tabs. Actual usage depends on the host and the pages.
