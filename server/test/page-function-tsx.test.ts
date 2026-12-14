// 线上用 `node --import tsx` 跑，tsx 会把函数里的具名函数编成 __name(...)；vitest 的转译不会，所以这里另起一个 tsx 进程，
// 用真 Chrome 跑一遍 Hob 送进网页的扫描函数。没有 Chrome 就跳过。
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));

const src = resolve(import.meta.dirname, "../src");
const script = `
import playwright from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("playwright-core")).href)};
const { chromium } = playwright;
import { pageInfo } from ${JSON.stringify(join(src, "login.ts"))};
import { scanTotpSecret } from ${JSON.stringify(join(src, "totp-setup.ts"))};
const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: '<form method="post"><input name="email" autocomplete="username"><input type="password" name="password"><button>Sign in</button></form><p>Setup key: JBSW Y3DP EHPK 3PXP</p>' }));
  await page.goto("https://login.example.test/");
  const info = await pageInfo(page);
  const secrets = await scanTotpSecret(page.mainFrame());
  console.log(JSON.stringify({ usernameIndex: info.usernameIndex, passwordIndex: info.passwordIndex, secrets: secrets.map((s) => s.value) }));
} finally { await browser.close(); }
`;

describe.skipIf(!chromePath)("page functions under tsx", () => {
  it("run in the page without __name errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-tsx-page-"));
    try {
      const file = join(dir, "run.mts");
      writeFileSync(file, script);
      const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", file], {
        cwd: resolve(import.meta.dirname, "../.."),
        env: { ...process.env, CHROME: chromePath, HOB_HOME: dir },
        timeout: 60_000,
      });
      const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
      expect(result).toMatchObject({ usernameIndex: 0, passwordIndex: 1 });
      expect(result.secrets).toContain("JBSW Y3DP EHPK 3PXP");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});

// 新写的送进网页的函数也要过 pageFunction，否则只在线上（tsx）坏、测试里看不出来。
it("every page evaluate in server/src goes through pageFunction", () => {
  const offenders = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .flatMap((name) => readFileSync(join(src, name), "utf8").split("\n").map((line, i) => ({ name, line, i })))
    .filter(({ line }) => /\.(evaluate|evaluateAll|evaluateHandle|waitForFunction)\(/.test(line) && !/\.(evaluate|evaluateAll|evaluateHandle|waitForFunction)\(pageFunction\(/.test(line))
    .map(({ name, i }) => `${name}:${i + 1}`);
  expect(offenders).toEqual([]);
});
