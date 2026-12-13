import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { inspectLocalMemory } from "../../server/src/memory/providers/kioku-client.ts";
import type { LocalMemorySummary } from "../../shared/types.ts";
import { launchTestBrowser } from "./chrome.ts";

let server: ViteDevServer;
let browser: Browser;
let page: Page;
let base: string;
const home = mkdtempSync(join(tmpdir(), "local-migrate-"));
const dir = join(home, "system", "memory");
const file = join(dir, "MEMORY.md");
const backupFile = "MEMORY.pi-memory.bak";

beforeAll(async () => {
  mkdirSync(dir, { recursive: true });
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await launchTestBrowser();
  page = await browser.newPage();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  rmSync(home, { recursive: true, force: true });
});

async function open(localMemory: LocalMemorySummary, lang = "en", canWrite = true) {
  await page.unroute("**/api/memory");
  await page.route("**/api/memory", (route) => route.fulfill({ json: {
    revision: 1, provider: "kioku", providerExplicit: true,
    kioku: { configured: true, baseUrl: "https://kioku.example.test", deployed: true, keyConfigured: true, canWrite },
    localMemory,
  } }));
  await page.goto(`${base}/test/local-migrate-fixture.html?lang=${lang}`);
  const button = page.getByRole("button", { name: /Import to Kioku|一键导入到 Kioku/ });
  await button.waitFor();
  return button;
}

it.each(["MEMORY.md", backupFile])("%s 超出 64 MiB 时按界面语言说明原因，禁止导入", async (name) => {
  writeFileSync(file, "A memory");
  if (name === backupFile) {
    writeFileSync(join(dir, ".legacy-import.json"), JSON.stringify({ version: 1, backupFile, sourceMemorySha256: "a".repeat(64) }));
    writeFileSync(join(dir, backupFile), "");
  }
  truncateSync(join(dir, name), 64 * 1024 * 1024 + 1);
  const summary = inspectLocalMemory(home);
  expect(summary.incomplete).toBe(true);
  expect(await (await open(summary)).isDisabled()).toBe(true);
  const en = await page.locator("body").innerText();
  expect(en).not.toMatch(/[\u3400-\u9fff]|have been imported/);
  expect(en).toContain("64 MiB");
  expect(en).toMatch(name === backupFile ? /backup.*keep/i : /MEMORY\.md.*split/i);
  expect(await (await open(summary, "zh-CN")).isDisabled()).toBe(true);
  const zh = await page.locator("body").innerText();
  expect(zh).toContain("64 MiB");
  expect(zh).toMatch(name === backupFile ? /备份.*保留/ : /MEMORY\.md.*拆分/);
  expect(zh).not.toContain("已全部导入");
});

it("旧服务端原因不直接展示，恢复后仍遵守只读权限，提交中禁用按钮并重新核对读取状态", async () => {
  const pending = { hasEntries: true, entryCount: 1, migratedCount: 0, remainingCount: 1 };
  const unsafe = "读取失败 /private/test/MEMORY.md";
  const blocked = { ...pending, incomplete: true, incompleteReason: unsafe };
  expect(await (await open(blocked)).isDisabled()).toBe(true);
  expect(await page.locator("body").innerText()).not.toContain(unsafe);
  expect(await (await open(pending, "en", false)).isDisabled()).toBe(true);
  expect(await page.locator("body").innerText()).toContain("read-only and cannot write");

  const button = await open(pending);
  expect(await button.isEnabled()).toBe(true);
  const post = "**/api/memory/kioku/migrate-local";
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route(post, async (route) => {
    await wait;
    await route.fulfill({ status: 400, json: { error: unsafe } });
  }, { times: 1 });
  await button.click();
  expect(await page.getByRole("button", { name: "Importing…" }).isDisabled()).toBe(true);
  Object.assign(pending, blocked, { incompleteCode: "backup_too_large" });
  release();
  await page.getByText(/backup exceeds 64 MiB/).waitFor({ timeout: 5000 });
  expect(await button.isDisabled()).toBe(true);
  expect(await page.locator("body").innerText()).not.toMatch(/private|导入|Imported 1|has been imported/);
});

it("提交后摘要读不完整时不展示过期成功提示或原始异常", async () => {
  const pending = { hasEntries: true, entryCount: 1, migratedCount: 0, remainingCount: 1 };
  const button = await open(pending);
  await page.route("**/api/memory/kioku/migrate-local", (route) => route.fulfill({ json: {
    total: 1, imported: 1, skipped: 0, failed: 0, errors: [],
    localMemory: { ...pending, incomplete: true, incompleteCode: "memory_read_failed" },
  } }), { times: 1 });
  await button.click();
  await page.getByText(/Could not read all of MEMORY.md/).waitFor({ timeout: 5000 });
  expect(await button.isDisabled()).toBe(true);
  expect(await page.locator("body").innerText()).not.toContain("Imported 1");
});

it.each([
  ["marker_read_failed", /upgrade record.*permissions/, /升级记录.*读取权限/],
  ["backup_missing", /backup is missing.*previous imports/, /缺少旧版记忆备份.*原始备份/],
  ["backup_checksum_failed", /backup checksum.*Keep/, /备份校验失败.*保留/],
  ["entry_too_large", /50000-character limit.*split/, /50000 字符.*拆分/],
] as const)("%s 阻止导入并按界面语言提示恢复操作", async (incompleteCode, en, zh) => {
  const summary = { hasEntries: true, entryCount: 1, migratedCount: 0, remainingCount: 1, incomplete: true, incompleteCode };
  expect(await (await open(summary)).isDisabled()).toBe(true);
  expect(await page.locator("body").innerText()).toMatch(en);
  expect(await (await open(summary, "zh-CN")).isDisabled()).toBe(true);
  expect(await page.locator("body").innerText()).toMatch(zh);
});

it.each(["en", "zh-CN"])("%s：切换连接后只展示原批次进度，刷新前禁用再次导入", async (lang) => {
  const pending = { hasEntries: true, entryCount: 2, migratedCount: 0, remainingCount: 2 };
  const button = await open(pending, lang);
  await page.route("**/api/memory/kioku/migrate-local", (route) => route.fulfill({ json: {
    total: 2, imported: 1, skipped: 0, failed: 0, errors: [], stopReason: "configuration_changed", unattempted: 1,
    localMemory: { ...pending, migratedCount: 1, remainingCount: 1 },
  } }), { times: 1 });
  await button.click();
  await page.getByText(/Imported 1|已导入 1/).waitFor({ timeout: 5000 });
  expect(await button.isDisabled()).toBe(true);
  const text = await page.locator("body").innerText();
  expect(text).toMatch(lang === "en" ? /connection changed.*[Rr]efresh/ : /连接已变更.*刷新/);
  expect(text).toContain(lang === "en" ? "not attempted 1" : "未尝试 1");
  expect(text).not.toMatch(/have been imported|已全部导入|尚有 1 条/);
  expect(await (await open(pending, lang)).isEnabled()).toBe(true);
});
