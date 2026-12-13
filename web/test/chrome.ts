import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer, type InlineConfig, type ViteDevServer } from "vite";

const CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

/** 解析测试可用的 Chrome / Chromium 路径，兼容 Linux、macOS 与自定义 HOB_TEST_CHROME。 */
export function findChromeExecutable(): string | undefined {
  return process.env.HOB_TEST_CHROME ?? CANDIDATES.find((path) => existsSync(path));
}

/** 启动供前端集成测试使用的 Chromium 实例。 */
export function launchTestBrowser(extraArgs: string[] = []): Promise<Browser> {
  const executablePath = findChromeExecutable();
  // macOS 上 Google Chrome 默认开启 MacAppCodeSignClone，每次启动都会把整个 .app 克隆到
  // com.google.Chrome.code_sign_clone 并顺手清理旧目录；多 worker 并发起 Chrome 时克隆与清理会撞车，
  // 导致子进程 dyld 找不到 Google Chrome Framework 而 SIGABRT。测试场景关掉即可，Playwright 会自动合并 --disable-features。
  const darwinArgs = process.platform === "darwin" ? ["--disable-features=MacAppCodeSignClone"] : [];
  return chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ["--no-sandbox", ...darwinArgs, ...extraArgs],
  });
}

export interface TestViteServer {
  server: ViteDevServer;
  url: string;
  close: () => Promise<void>;
}

/**
 * 启动带独立依赖预构建缓存（cacheDir）的 Vite 开发服务器。
 * 多 worker 并发跑浏览器测试时共用 node_modules/.vite 会互相顶掉预构建结果（504 Outdated Optimize Dep），导致页面白屏超时。
 */
export async function startTestVite(prefix = "hob-web-vite-", config: InlineConfig = {}): Promise<TestViteServer> {
  const cacheDir = mkdtempSync(join(tmpdir(), prefix));
  const server = await createServer({
    ...config,
    cacheDir,
    server: { port: 0, host: "127.0.0.1", ...config.server },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") {
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
    throw new Error("测试服务器没有端口");
  }
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    },
  };
}

/**
 * 把页面里的时钟钉在一个固定时刻（本地时间 2026-03-15 02:30）。
 * 演示数据按页面加载那一刻的真实时间算「今天」，首页又按真实时间算「今天做完」「下一个定时」；
 * 跑测试跨过午夜，「今天」的条目就落到前一天，这两个模块忽然变空。
 * 钉住时钟后，测试结果和跑测试的真实时刻无关。
 */
export async function freezeClock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Real = Date;
    const skew = new Real(2026, 2, 15, 2, 30, 0, 0).getTime() - Real.now();
    class FixedDate extends Real {
      constructor(...values: any[]) {
        super(...(values.length === 0 ? [Real.now() + skew] : values));
      }
      static now(): number {
        return Real.now() + skew;
      }
    }
    (globalThis as { Date: DateConstructor }).Date = FixedDate as unknown as DateConstructor;
  });
}
