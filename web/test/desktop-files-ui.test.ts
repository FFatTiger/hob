import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { findChromeExecutable, launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

const CHROME = findChromeExecutable();
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const TIMEOUT = 90_000;

let server: TestViteServer;
let browser: Browser;

beforeAll(async () => {
  if (!CHROME) return;
  server = await startTestVite("hob-desktop-files-vite-");
  browser = await launchTestBrowser();
}, TIMEOUT);

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function newPage(viewport = DESKTOP): Promise<Page> {
  const context = await browser.newContext({ viewport, locale: "zh-CN" });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  await page.addInitScript(() => {
    localStorage.setItem("hob.push-prompt-dismissed", "1");
    (window as unknown as { __copiedTexts: string[] }).__copiedTexts = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedTexts: string[] }).__copiedTexts.push(text);
        },
      },
    });
  });
  return page;
}

/** 在页面内派发带真实 File 的 DragEvent，测试 DropFiles 与 DesktopView 的拖拽协同。 */
async function dispatchFileDrag(
  page: Page,
  selector: string,
  type: "dragenter" | "dragover" | "dragleave" | "drop",
  files: Array<{ name: string; content: string; mime?: string }>,
) {
  await page.locator(selector).first().evaluate((el, payload) => {
    const dt = new DataTransfer();
    for (const item of payload.files) {
      dt.items.add(new File([item.content], item.name, { type: item.mime ?? "text/plain" }));
    }
    const event = new DragEvent(payload.type, {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
    });
    el.dispatchEvent(event);
  }, { type, files });
}

describe.skipIf(!CHROME)("云桌面拖放上传与顶栏文件抽屉（真实浏览器集成验证）", () => {
  it("DropFiles 对云桌面区域放行并清除聊天遮罩，聊天区拖拽仍照常附到输入框", async () => {
    const page = await newPage(DESKTOP);
    try {
      await page.goto(`${server.url}/?mock=1&mock_desktop=multi`, { waitUntil: "load" });
      await page.waitForSelector(".now-desk .now-screen");

      // 在右栏原地接管，使 embedded DesktopView 与聊天区左右并排同时存在
      await page.locator(".now-desk .now-btn", { hasText: "接管" }).click();
      await page.waitForSelector('.desktop-overlay.embedded[data-desktop-drop-zone="1"]');

      const sample = [{ name: "deploy-plan.md", content: "# Release checklist\n" }];

      // 1. 先拖到聊天区：弹出整页聊天 dropmask，不触发云桌面局部遮罩
      await dispatchFileDrag(page, "main.chat", "dragenter", sample);
      await dispatchFileDrag(page, "main.chat", "dragover", sample);
      await page.waitForSelector(".dropmask");
      expect(await page.locator(".desktop-drop-mask").count()).toBe(0);

      // 2. 拖入云桌面区域：立即清除聊天 dropmask，仅显示云桌面局部上传遮罩
      await dispatchFileDrag(page, ".desktop-overlay.embedded .desktop-stage", "dragenter", sample);
      await dispatchFileDrag(page, ".desktop-overlay.embedded .desktop-stage", "dragover", sample);
      await page.waitForSelector(".desktop-drop-mask");
      expect(await page.locator(".dropmask").count()).toBe(0);
      expect(await page.locator(".desktop-drop-mask").textContent()).toContain("松开即可传到当前屏幕 inbox/");

      // 3. 松开落到云桌面（多文件按顺序上传）：上传至当前屏幕 inbox/，展示完成提示条且聊天输入框未附带文件
      const batch = [
        { name: "deploy-plan.md", content: "# Release checklist\n" },
        { name: "config-sample.json", content: '{"ok":true}\n' },
      ];
      await dispatchFileDrag(page, ".desktop-overlay.embedded .desktop-stage", "drop", batch);
      await page.waitForSelector(".desktop-file-banner.done");
      expect(await page.locator(".desktop-drop-mask").count()).toBe(0);
      const bannerText = await page.locator(".desktop-file-banner.done").textContent();
      expect(bannerText).toContain("已上传 2 个文件");
      expect(bannerText).toContain("/inbox/config-sample.json");
      expect(await page.locator(".att-pending, .catt, .comp-atts").count()).toBe(0);

      // 4. 点「复制桌面路径」写入剪贴板（含两个文件的桌面路径）
      await page.locator(".desktop-file-banner.done button", { hasText: "复制桌面路径" }).click();
      const copied = await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts);
      const lines = copied[copied.length - 1]!.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^\/data\/files\/[a-z0-9-]+\/inbox\/deploy-plan\.md$/);
      expect(lines[1]).toMatch(/^\/data\/files\/[a-z0-9-]+\/inbox\/config-sample\.json$/);

      // 5. 拖文件到聊天区松手：仍照常交给 DropFiles 附进输入框
      await dispatchFileDrag(page, "main.chat", "drop", [{ name: "chat-note.txt", content: "hello" }]);
      await page.waitForFunction(() => document.body.textContent?.includes("chat-note.txt"));
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);

  it("只看模式下也可打开文件抽屉：分下载/收件查看、下载中标记、点选上传、复制路径、删除、切屏自动刷新", async () => {
    const page = await newPage(DESKTOP);
    try {
      await page.goto(`${server.url}/?mock=1&mock_desktop=multi`, { waitUntil: "load" });
      await page.waitForSelector(".now-desk .now-screen");

      // 点「全屏」进入只看模式（未接管）
      await page.locator('.now-desk button[aria-label="全屏查看云桌面"]').click();
      await page.waitForSelector('.desktop-overlay:not(.embedded)[data-desktop-drop-zone="1"]');
      expect(await page.locator(".desktop-bar .hob-tag").first().textContent()).toBe("只看");

      // 打开顶栏文件抽屉
      await page.locator(".desktop-files-btn").click();
      await page.waitForSelector("#desktop-files-drawer .desktop-file-row");

      // 默认在「下载」标签：能看到下载文件与「下载中」标记
      const downloadsText = await page.locator("#desktop-files-drawer .desktop-files-list").textContent();
      expect(downloadsText).toContain("release-notes.pdf");
      expect(downloadsText).toContain("example-report.csv");
      expect(await page.locator("#desktop-files-drawer .desktop-file-badge", { hasText: "下载中" }).count()).toBeGreaterThan(0);

      // 校验下载链接包含 download 属性与有效 href
      const dlLink = page.locator('#desktop-files-drawer a[download="release-notes.pdf"]');
      expect(await dlLink.count()).toBe(1);
      expect(await dlLink.getAttribute("href")).toBeTruthy();

      // 长期屏 / 主屏抽屉不显示临时屏清理提醒
      expect(await page.locator("#desktop-files-drawer .desktop-files-notice").count()).toBe(0);

      // 切换单文件删除确认：点文件 A 的删除再点文件 B 或切标签，A 的确认自动取消不误删
      const firstRow = page.locator("#desktop-files-drawer .desktop-file-row", { hasText: "release-notes.pdf" });
      const secondRow = page.locator("#desktop-files-drawer .desktop-file-row", { hasText: "example-report.csv" });
      await firstRow.locator('button[aria-label="删除文件"]').click();
      expect(await firstRow.locator("button", { hasText: "确认删除" }).count()).toBe(1);
      await secondRow.locator('button[aria-label="删除文件"]').click();
      expect(await firstRow.locator("button", { hasText: "确认删除" }).count()).toBe(0);
      expect(await secondRow.locator("button", { hasText: "确认删除" }).count()).toBe(1);

      // 点击某行的「复制桌面路径」
      await firstRow.locator('button[aria-label="复制桌面路径"]').click();
      const copied = await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts);
      expect(copied[copied.length - 1]).toMatch(/^\/data\/files\/[a-z0-9-]+\/downloads\/release-notes\.pdf$/);

      // 切到「收件」标签：上一个标签的删除确认自动清零，查看 inbox 文件
      await page.locator('#desktop-files-drawer button[role="tab"]', { hasText: "收件" }).click();
      expect(await page.locator("#desktop-files-drawer button", { hasText: "确认删除" }).count()).toBe(0);
      expect(await page.locator("#desktop-files-drawer .desktop-files-list").textContent()).toContain("contract-draft.docx");

      // 点击「上传文件」（经隐藏 file input 选文件）
      await page.locator('#desktop-files-drawer input[type="file"]').setInputFiles({
        name: "qa-spec.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# QA Spec\n"),
      });
      await page.waitForSelector(".desktop-file-banner.done");
      await page.waitForFunction(() => document.querySelector("#desktop-files-drawer .desktop-files-list")?.textContent?.includes("qa-spec.md"));

      // 轻量二次确认删除刚上传的文件
      const uploadedRow = page.locator("#desktop-files-drawer .desktop-file-row", { hasText: "qa-spec.md" });
      await uploadedRow.locator('button[aria-label="删除文件"]').click();
      await uploadedRow.locator("button", { hasText: "确认删除" }).click();
      await page.waitForFunction(() => !document.querySelector("#desktop-files-drawer .desktop-files-list")?.textContent?.includes("qa-spec.md"));

      // 长期屏「删除屏幕」确认弹窗应明示会清除收件箱与下载目录中的文件且无法恢复
      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "项目演示后台" }).click();
      await page.locator(".desktop-bar .desktop-del-btn").click();
      await page.waitForSelector(".gcreate-note");
      const namedDeleteNote = await page.locator(".gcreate-note").textContent();
      expect(namedDeleteNote).toContain("收件箱和下载目录中的所有文件，无法恢复");
      await page.locator('.gcreate button', { hasText: "取消" }).click();

      // 在当前屏点一个文件待确认删除，再切换屏幕：旧上传提示与待确认删除同时清空，切到临时屏展示清理提醒
      await page.locator('#desktop-files-drawer button[role="tab"]', { hasText: "下载" }).click();
      await page.locator('#desktop-files-drawer .desktop-file-row button[aria-label="删除文件"]').first().click();
      expect(await page.locator("#desktop-files-drawer button", { hasText: "确认删除" }).count()).toBe(1);

      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "临时（文档站核查）" }).click();
      expect(await page.locator(".desktop-file-banner").count()).toBe(0);
      expect(await page.locator("#desktop-files-drawer button", { hasText: "确认删除" }).count()).toBe(0);
      await page.waitForFunction(() => document.querySelector("#desktop-files-drawer .desktop-files-list")?.textContent?.includes("site-audit-summary.csv"));
      // 临时屏抽屉明确提醒任务结束会清理文件
      const ephemeralNotice = await page.locator("#desktop-files-drawer .desktop-files-notice").textContent();
      expect(ephemeralNotice).toContain("任务结束后一并清理");
      expect(ephemeralNotice).toContain("先下载到本机");

      // 临时屏「关闭临时屏」确认弹窗也应明示会清除收件箱与下载目录文件
      await page.locator(".desktop-bar .desktop-del-btn").click();
      await page.waitForSelector(".gcreate-note");
      const ephemeralDeleteNote = await page.locator(".gcreate-note").textContent();
      expect(ephemeralDeleteNote).toContain("收件箱和下载目录中的所有文件，无法恢复");
      await page.locator('.gcreate button', { hasText: "取消" }).click();
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);

  it("旧版镜像不含 screen-files 能力时：不显示文件按钮、不标记拖放区、不拦截拖拽", async () => {
    const page = await newPage(DESKTOP);
    try {
      await page.goto(`${server.url}/?mock=1&desktop=ready`, { waitUntil: "load" });
      await page.waitForSelector(".now-desk .now-screen");

      await page.locator('.now-desk button[aria-label="全屏查看云桌面"]').click();
      await page.waitForSelector(".desktop-overlay:not(.embedded)");

      expect(await page.locator(".desktop-files-btn").count()).toBe(0);
      expect(await page.locator("[data-desktop-drop-zone]").count()).toBe(0);
      expect(await page.locator("#desktop-files-drawer").count()).toBe(0);

      await dispatchFileDrag(page, ".desktop-overlay .desktop-stage", "dragenter", [{ name: "a.txt", content: "hi" }]);
      expect(await page.locator(".desktop-drop-mask").count()).toBe(0);

      // 旧镜像含非主屏时，删屏与关闭临时屏确认文案保持原状，不提文件区
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", {
          detail: {
            screens: [
              { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
              { id: "sc-legacy", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true, ephemeral: false },
              { id: "ep-legacy", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: false, ephemeral: true },
            ],
            profiles: { hob: "hob" },
            catalog: [
              { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
              { id: "sc-legacy", assistantId: "hob", kind: "named", name: "旧版长期屏", loginIsolation: "isolated" },
              { id: "ep-legacy", assistantId: "hob", kind: "ephemeral", name: "旧版临时屏", loginIsolation: "shared" },
            ],
            users: {},
            connected: true,
            capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral"],
          },
        }));
      });
      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "旧版长期屏" }).click();
      await page.locator(".desktop-bar .desktop-del-btn").click();
      await page.waitForSelector(".gcreate-note");
      expect(await page.locator(".gcreate-note").textContent()).toBe("删除后将清除该屏幕保存的浏览器登录态与标签页，无法恢复。");
      await page.locator('.gcreate button', { hasText: "取消" }).click();

      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "旧版临时屏" }).click();
      await page.locator(".desktop-bar .desktop-del-btn").click();
      await page.waitForSelector(".gcreate-note");
      expect(await page.locator(".gcreate-note").textContent()).toBe("将立即停止并销毁该临时环境。");
      await page.locator('.gcreate button', { hasText: "取消" }).click();
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);

  it("QA 补修验证：接管临时屏消失且余屏休眠时保留 .panelwrap.focus，主按钮悬停保持 --accent 且手机端抽屉不挤爆顶栏", async () => {
    const desktopPage = await newPage(DESKTOP);
    try {
      await desktopPage.goto(`${server.url}/?mock=1&mock_desktop=multi`, { waitUntil: "load" });
      await desktopPage.waitForSelector(".now-desk .now-screen");

      // 在右栏原地接管临时屏
      await desktopPage.locator(".now-screen-tab", { hasText: "文档站核查" }).click();
      await desktopPage.locator(".now-desk .now-btn", { hasText: "接管" }).click();
      await desktopPage.waitForSelector(".panelwrap.focus .desktop-overlay.embedded");

      // 模拟该临时屏消失且其余屏幕全部休眠
      await desktopPage.evaluate(() => {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", {
          detail: {
            screens: [],
            profiles: { hob: "hob" },
            catalog: [{ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" }],
            users: {},
            connected: true,
            capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files"],
          },
        }));
      });
      await desktopPage.waitForSelector(".desktop-vanished");
      // .panelwrap 仍保有 .focus，不会退回窄栏
      expect(await desktopPage.locator(".panelwrap.focus").count()).toBe(1);

      // 悬停主按钮「切回主屏」，背景保持 --accent 而非半透明白
      const primaryBtn = desktopPage.locator(".desktop-vanished .hob-btn.hob-btn-primary");
      const beforeBg = await primaryBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
      await primaryBtn.hover();
      const hoverBg = await primaryBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(hoverBg).toBe(beforeBg);
      expect(hoverBg).not.toBe("rgba(255, 255, 255, 0.188)");
    } finally {
      await desktopPage.context().close();
    }

    // 手机端 390×844 核查：顶栏两行以内不横向溢出，文件抽屉铺满且可操作
    const mobilePage = await newPage(MOBILE);
    try {
      await mobilePage.goto(`${server.url}/?mock=1&mock_desktop=multi#/chat/hob`, { waitUntil: "load" });
      await mobilePage.waitForSelector('.mpane.chat button[title="助手信息"]');
      await mobilePage.locator('.mpane.chat button[title="助手信息"]').click();
      await mobilePage.waitForSelector(".now-desk .now-screen");
      await mobilePage.locator('.now-desk button[aria-label="全屏查看云桌面"]').click();
      await mobilePage.waitForSelector(".desktop-overlay .desktop-files-btn");

      const barRect = await mobilePage.locator(".desktop-bar").evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        height: el.getBoundingClientRect().height,
      }));
      expect(barRect.scrollWidth).toBeLessThanOrEqual(barRect.clientWidth + 1);
      expect(barRect.height).toBeLessThanOrEqual(96);

      await mobilePage.locator(".desktop-files-btn").click();
      await mobilePage.waitForSelector("#desktop-files-drawer .desktop-file-row");
      const drawerBox = await mobilePage.locator("#desktop-files-drawer").boundingBox();
      expect(drawerBox!.width).toBeGreaterThanOrEqual(380);
    } finally {
      await mobilePage.context().close();
    }
  }, TIMEOUT);
});
