import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { engineDir, loadConfig, resolveHome } from "./config.ts";
import { DrainController } from "./drain.ts";
import { createApp, crossOrigin } from "./http.ts";
import { watchWebRelease } from "./web-release.ts";
import { appsResponse } from "./apps-serve.ts";
import { acquireHobLock, applyPendingRestore } from "./backup-restore.ts";
import { prepareHome } from "./layout.ts";
import { createDesktopUpgrade } from "./desktop-control.ts";
import { createEventsUpgrade } from "./events-ws.ts";
import { PiHost } from "./pi.ts";
import { createRuntime, type HobRuntime } from "./runtime.ts";
import { generalSkillsDir, syncGeneralIndex } from "./skills.ts";
import { ensurePlaywrightCli } from "./playwright-cli.ts";
import { readLegacyModels } from "./settings.ts";
import { releaseIdleTodosAtStartup } from "./todos.ts";
import { seedBuiltinVault, seedDefaultPlugins } from "./dev-team.ts";
import { retirePluginCards } from "./actions.ts";
import { t } from "../../shared/i18n.ts";

export interface StartOptions {
  home?: string;
  port?: number;
  pi?: PiHost;
  webDir?: string;
  drainTimeoutMs?: number;
  onDrainExit?: () => void;
}

export interface HobServer {
  runtime: HobRuntime;
  port: number;
  close: () => Promise<void>;
  requestDrain: (onExit?: () => void) => boolean;
}

/** 统一分发 WebSocket 升级：未知路径一律回 404 并销毁 socket，避免泄漏或客户端 RST 拖垮进程。 */
export function attachWebSockets(server: ReturnType<typeof serve>, runtime: HobRuntime, options?: { desktopHandshakeTimeoutMs?: number }): () => void {
  const desktop = createDesktopUpgrade(runtime, { handshakeTimeoutMs: options?.desktopHandshakeTimeoutMs });
  const events = createEventsUpgrade(runtime);
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // 握手不受 CORS 管：别的网站的页面不能借浏览器的 cookie 连上来
    const forwarded = req.headers["x-forwarded-host"];
    if (crossOrigin(req.headers.origin, [Array.isArray(forwarded) ? forwarded[0] : forwarded, req.headers.host])) {
      socket.on("error", () => undefined);
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    let pathname = "";
    try { pathname = new URL(req.url ?? "/", "http://localhost").pathname; } catch { /* 非法 URL 当未匹配处理 */ }
    if (pathname === "/api/events/ws") { events.handle(req, socket, head); return; }
    if (pathname === "/api/desktop/vnc") { desktop.handle(req, socket, head); return; }
    socket.on("error", () => undefined);
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  };
  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
    events.close();
    desktop.close();
  };
}

/** 起一个 Hob 进程内全部服务（HTTP + Router + 任务 + 定时）。试跑和测试都走这里。 */
export async function startHob(options: StartOptions = {}): Promise<HobServer> {
  const home = options.home ?? resolveHome();
  // 待恢复内容必须在加载任何数据之前套用（boot.ts 调过时这里为幂等）
  applyPendingRestore(home);
  // 从 boot.ts 进来时已经迁过（幂等）；直接从 main 起的路径也补上
  prepareHome(home);
  ensurePlaywrightCli(engineDir(home));
  const env = process.env;
  const pi = options.pi ?? new PiHost({ home, engineDir: engineDir(home) });
  // config.json 里的旧模型字段在 loadConfig 里被清掉，所以先读出来搬进设置
  const legacyModels = readLegacyModels(home);
  const config = loadConfig(home, env);
  const port = options.port ?? Number(env.HOB_PORT ?? config.port);
  const runtime = createRuntime({
    home,
    config,
    pi,
    ...(legacyModels ? { legacyModels } : {}),
  });
  // 配置错要在启动插件、定时这些后台工作之前报，不然抛错以后它们还在跑
  runtime.apps.hobPort = port;
  // 应用端口：不写就是 Hob 端口 + 1；和 Hob 端口相同是配置错，直接不启动
  const appsPort = runtime.apps.appsPort;
  if (appsPort && appsPort === port) throw new Error(`应用端口和 Hob 端口都是 ${port}。把 apps.port（或 HOB_APPS_PORT）改成别的端口，或填 false 关掉应用端口。`);

  seedBuiltinVault(runtime.plugins.store, id => retirePluginCards(runtime, id));
  seedDefaultPlugins(runtime.plugins.store);
  runtime.delegations.recovering = true;
  // 通用技能目录里可能放着从别处来的技能：启动时给没登记的补上索引，之后改、删、回退都按索引走
  syncGeneralIndex(generalSkillsDir(home));
  runtime.jobs.recover();
  runtime.delegations.recover();
  // 重启后插件那边挂着的请求没了：开着的表单卡作废（回调卡不靠它，照常能点）
  const restarted = t("服务已重启，这项确认已失效，请让助手重新发起。");
  for (const plugin of runtime.plugins.store.list()) retirePluginCards(runtime, plugin.id, restarted);
  runtime.groups.recoverHandovers();
  await runtime.router.recover();
  // 重启后没有在跑的一轮（且不在等待自动续跑），任务按中断、转交按中断处理过了：手上没活的待办这时候收起
  releaseIdleTodosAtStartup(runtime);
  void runtime.plugins.start().catch(error => console.error("插件连接启动失败：", error));
  runtime.routines.start();
  runtime.proactive.start();
  runtime.homeSuggestions.start();
  runtime.feed.start();
  runtime.jobs.startWatchdog();
  runtime.desktopEvents.restart();
  // 消耗统计第一次要扫一遍会话文件（几百 MB）：先异步跑起来，服务不等它
  runtime.usage.warmup();
  // 版本检查只在真正启动服务时跑（启动查一次，之后每 6 小时查一次）
  runtime.update.start();
  runtime.pluginUpdates.start();
  runtime.backup.start();
  runtime.cleanup.start();

  const webDir = options.webDir ?? fileURLToPath(new URL("../../dist/web", import.meta.url));
  const app = createApp(runtime, { webDir, home });
  const stopWebWatch = watchWebRelease(webDir, {
    onChange: (version) => runtime.bus.emit({ type: "web-update", version }),
  });
  const server = serve({ fetch: async (request, env) => (await appsResponse(runtime, request, "hob", env.incoming.socket.remoteAddress)) ?? app.fetch(request), port, hostname: config.host });
  // 要的是临时端口（0）时等它分好，调用方拿到的 port 才是真地址
  if (port === 0) await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const actualPort = port === 0 ? (server.address() as AddressInfo).port : port;
  const releaseHobLock = acquireHobLock(home, actualPort);
  const detachWebSockets = attachWebSockets(server, runtime);
  // 应用端口：起不来（被占用等）不影响 Hob，应用标成不可用，原因写进地址
  let appsServer: ReturnType<typeof serve> | undefined;
  if (appsPort !== false) {
    appsServer = serve({ fetch: async (request, env) => (await appsResponse(runtime, request, "apps", env.incoming.socket.remoteAddress)) ?? new Response("Not found", { status: 404 }), port: appsPort, hostname: config.host });
    appsServer.on("error", (error: NodeJS.ErrnoException) => {
      runtime.apps.listenError = error.code === "EADDRINUSE"
        ? `应用端口 ${appsPort} 被占用，应用打不开。改 apps.port（或 HOB_APPS_PORT）换一个端口，再重启 Hob。`
        : `应用端口 ${appsPort} 没能打开：${error.message}`;
      console.error(runtime.apps.listenError);
    });
  }
  void runtime.apps.resume();

  const drain = new DrainController(runtime, env);
  const closeHttp = (srv?: ReturnType<typeof serve>) => new Promise<void>((resolve) => {
    if (!srv) {
      resolve();
      return;
    }
    const forceTimer = setTimeout(() => {
      (srv as { closeAllConnections?: () => void }).closeAllConnections?.();
    }, 500);
    forceTimer.unref?.();
    srv.close(() => {
      clearTimeout(forceTimer);
      resolve();
    });
    (srv as { closeIdleConnections?: () => void }).closeIdleConnections?.();
  });

  const closeServer = async () => {
    drain.stop();
    stopWebWatch();
    detachWebSockets();
    runtime.backup.stop();
    runtime.update.stop();
    runtime.pluginUpdates.stop();
    runtime.cleanup.stop();
    runtime.desktopEvents.stop();
    runtime.desktopControl.dispose();
    runtime.routines.stop();
    runtime.proactive.stop();
    runtime.homeSuggestions.stop();
    runtime.feed.stop();
    runtime.scriptTools.close();
    await runtime.apps.close();
    runtime.jobs.disposeAll();
    runtime.router.recordShutdownTurns();
    runtime.router.disposeAll();
    await runtime.memory.close();
    await runtime.providerPlugins.close();
    await runtime.plugins.close();
    await closeHttp(server);
    await closeHttp(appsServer);
    releaseHobLock();
  };

  return {
    runtime,
    port: actualPort,
    close: closeServer,
    requestDrain: (onExit) => drain.requestDrain(
      onExit ?? options.onDrainExit ?? (() => void closeServer().finally(() => process.exit(0))),
      options.drainTimeoutMs ? { timeoutMs: options.drainTimeoutMs } : undefined,
    ),
  };
}

export function formatStartupMessage(server: HobServer): string {
  const appsPort = server.runtime.apps.appsPort;
  const appsPart = appsPort !== false && appsPort > 0 ? `，应用端口 ${appsPort}` : "";
  return `Hob 在 http://${server.runtime.config.host}:${server.port}${appsPart}（数据目录 ${server.runtime.home}）`;
}

/** 收到退出信号时执行优雅关机（SIGINT/SIGTERM 立即停并记下被打断回合；SIGUSR2 先排空再正常退出）。 */
export function attachShutdownSignals(server: HobServer): () => void {
  let closing = false;
  const onSignal = () => {
    if (closing) return;
    closing = true;
    void server.close().finally(() => process.exit(0));
  };
  const onDrain = () => {
    if (closing) return;
    server.requestDrain(() => {
      if (closing) return;
      closing = true;
      void server.close().finally(() => process.exit(0));
    });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGUSR2", onDrain);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGUSR2", onDrain);
  };
}

const isMain = process.argv[1]?.endsWith("main.ts") || process.argv[1]?.endsWith("main.js");
if (isMain) {
  startHob()
    .then((server) => {
      console.log(formatStartupMessage(server));
      attachShutdownSignals(server);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
