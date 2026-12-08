import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright-core";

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
