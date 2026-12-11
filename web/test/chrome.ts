import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";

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
  return chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ["--no-sandbox", ...extraArgs],
  });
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
