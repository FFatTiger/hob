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

      // 顶栏与抽屉视觉层级：整个右上角仅「接管/交还」一颗主按钮，抽屉头无主按钮、文件打开态无橙底
      expect(await page.locator(".desktop-overlay .desktop-bar .hob-btn-primary").count()).toBe(1);
      expect(await page.locator("#desktop-files-drawer .hob-btn-primary").count()).toBe(0);
      expect(await page.locator(".desktop-bar .desktop-del-btn").count()).toBe(0);
      const filesBtnOnBg = await page.locator(".desktop-files-btn.on").evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(filesBtnOnBg).not.toContain("255, 106, 43");
      // 抽屉头收起按钮与顶栏关闭云桌面按钮语义清晰区分
      expect(await page.locator('#desktop-files-drawer button[aria-label="收起文件抽屉"]').count()).toBe(1);
      expect(await page.locator('.desktop-bar button[aria-label="关闭云桌面"]').count()).toBe(1);

      // 长期屏 / 主屏抽屉不显示临时屏清理提醒
      expect(await page.locator("#desktop-files-drawer .desktop-files-notice").count()).toBe(0);

      // 单文件删除确认：首帧即红底白字（无透明过渡闪烁），悬停后也保持高对比红底白字，切文件/切标签自动取消
      const firstRow = page.locator("#desktop-files-drawer .desktop-file-row", { hasText: "release-notes.pdf" });
      const secondRow = page.locator("#desktop-files-drawer .desktop-file-row", { hasText: "example-report.csv" });
      await firstRow.locator('button[aria-label="删除文件"]').click();
      const firstConfirm = firstRow.locator(".desktop-file-confirm");
      expect(await firstConfirm.count()).toBe(1);
      const firstFrameStyle = await firstConfirm.evaluate((el) => {
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, color: s.color };
      });
      expect(firstFrameStyle.bg).not.toBe("rgba(0, 0, 0, 0)");
      expect(firstFrameStyle.bg).not.toBe("rgb(234, 234, 230)");
      await firstConfirm.hover();
      await page.waitForTimeout(150);
      const hoverConfirmStyle = await firstConfirm.evaluate((el) => {
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, color: s.color };
      });
      expect(hoverConfirmStyle.bg).not.toBe("rgb(234, 234, 230)");
      expect(hoverConfirmStyle.bg).not.toBe("rgba(0, 0, 0, 0)");
      expect(hoverConfirmStyle.color).toBe("rgb(255, 255, 255)");

      await secondRow.locator('button[aria-label="删除文件"]').click();
      expect(await firstRow.locator(".desktop-file-confirm").count()).toBe(0);
      expect(await secondRow.locator(".desktop-file-confirm").count()).toBe(1);

      // 点击某行的「复制桌面路径」
      await firstRow.locator('button[aria-label="复制桌面路径"]').click();
      const copied = await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts);
      expect(copied[copied.length - 1]).toMatch(/^\/data\/files\/[a-z0-9-]+\/downloads\/release-notes\.pdf$/);

      // 键盘 ArrowRight 切到「收件」标签：上一个标签的删除确认自动清零，查看 inbox 文件
      await page.locator('#desktop-files-drawer button[role="tab"]', { hasText: "下载" }).focus();
      await page.keyboard.press("ArrowRight");
      expect(await page.locator('#desktop-files-drawer button[role="tab"][aria-selected="true"]').textContent()).toContain("收件");
      expect(await page.locator("#desktop-files-drawer .desktop-file-confirm").count()).toBe(0);
      expect(await page.locator("#desktop-files-drawer .desktop-files-list").textContent()).toContain("contract-draft.docx");

      // 抽屉头上传按钮可见且可用（不靠 hover）
      const uploadBtn = page.locator('#desktop-files-drawer button[aria-label="上传文件"]');
      expect(await uploadBtn.isVisible()).toBe(true);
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
      await uploadedRow.locator(".desktop-file-confirm").click();
      await page.waitForFunction(() => !document.querySelector("#desktop-files-drawer .desktop-files-list")?.textContent?.includes("qa-spec.md"));

      // 切到主屏：主屏无可删除项，不渲染「更多」按钮，绝不留空菜单
      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "主屏" }).click();
      expect(await page.locator(".desktop-bar .desktop-more-btn").count()).toBe(0);
      expect(await page.locator("#desktop-more-menu").count()).toBe(0);

      // 切回长期屏：通过键盘打开「更多」菜单，核验图标与文字水平单行对齐，Escape 关闭并焦点回按钮，回车打开弹窗
      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "项目演示后台" }).click();
      const moreBtn = page.locator(".desktop-bar .desktop-more-btn");
      expect(await moreBtn.count()).toBe(1);
      await moreBtn.focus();
      await page.keyboard.press("ArrowDown");
      await page.waitForSelector("#desktop-more-menu");
      const menuItem = page.locator('#desktop-more-menu button[role="menuitem"]');
      await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem");
      const menuLayout = await menuItem.evaluate((el) => {
        const cs = getComputedStyle(el);
        const svg = el.querySelector("svg")!.getBoundingClientRect();
        const span = el.querySelector("span")!.getBoundingClientRect();
        return {
          display: cs.display,
          height: el.getBoundingClientRect().height,
          centerDiff: Math.abs((svg.top + svg.height / 2) - (span.top + span.height / 2)),
          horizontalOrder: svg.right <= span.left + 1,
        };
      });
      expect(menuLayout.display).toBe("flex");
      expect(menuLayout.height).toBeLessThanOrEqual(40);
      expect(menuLayout.centerDiff).toBeLessThanOrEqual(2);
      expect(menuLayout.horizontalOrder).toBe(true);

      // Escape 关闭菜单并将焦点还给「更多」按钮（含点击触发后 220ms 复核，且抽屉保持打开）
      await page.keyboard.press("Escape");
      expect(await page.locator("#desktop-more-menu").count()).toBe(0);
      await page.waitForTimeout(220);
      expect(await page.evaluate(() => document.activeElement?.classList.contains("desktop-more-btn"))).toBe(true);
      expect(await page.locator("#desktop-files-drawer").count()).toBe(1);

      // 鼠标点击「更多」→ 等菜单出现 → Esc → 220ms 后焦点仍回到 .desktop-more-btn 且抽屉保持打开
      await moreBtn.click();
      await page.waitForSelector("#desktop-more-menu");
      await page.keyboard.press("Escape");
      expect(await page.locator("#desktop-more-menu").count()).toBe(0);
      await page.waitForTimeout(220);
      expect(await page.evaluate(() => document.activeElement?.classList.contains("desktop-more-btn"))).toBe(true);
      expect(await page.locator("#desktop-files-drawer").count()).toBe(1);

      // 点外部关闭菜单
      await moreBtn.click();
      await page.waitForSelector("#desktop-more-menu");
      await page.locator(".desktop-title").click();
      expect(await page.locator("#desktop-more-menu").count()).toBe(0);

      // 再次经键盘打开菜单并回车弹出删屏确认窗，核验文件区清理说明与确认红按钮悬停对比度
      await moreBtn.focus();
      await page.keyboard.press("ArrowDown");
      await page.waitForSelector("#desktop-more-menu");
      await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem");
      await page.keyboard.press("Enter");
      await page.waitForSelector(".desktop-delete-dialog .gcreate-note");
      const namedDeleteNote = await page.locator(".desktop-delete-dialog .gcreate-note").textContent();
      expect(namedDeleteNote).toContain("收件箱和下载目录中的所有文件，无法恢复");
      const dialogDanger = page.locator(".desktop-delete-dialog .hob-btn.hob-btn-danger");
      await dialogDanger.hover();
      await page.waitForTimeout(150);
      const dialogDangerBg = await dialogDanger.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(dialogDangerBg).not.toBe("rgb(234, 234, 230)");
      expect(dialogDangerBg).not.toBe("rgba(0, 0, 0, 0)");
      await page.locator('.desktop-delete-dialog button', { hasText: "取消" }).click();

      // 在当前屏打开「更多」菜单并点一个文件待确认删除，再切换屏幕：菜单、旧上传提示与待确认删除全部清空
      await page.locator('#desktop-files-drawer button[role="tab"]', { hasText: "下载" }).click();
      await page.locator('#desktop-files-drawer .desktop-file-row button[aria-label="删除文件"]').first().click();
      expect(await page.locator("#desktop-files-drawer .desktop-file-confirm").count()).toBe(1);
      await moreBtn.click();
      await page.waitForSelector("#desktop-more-menu");

      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "临时（文档站核查）" }).click();
      expect(await page.locator("#desktop-more-menu").count()).toBe(0);
      expect(await page.locator(".desktop-file-banner").count()).toBe(0);
      expect(await page.locator("#desktop-files-drawer .desktop-file-confirm").count()).toBe(0);
      await page.waitForFunction(() => document.querySelector("#desktop-files-drawer .desktop-files-list")?.textContent?.includes("site-audit-summary.csv"));

      // 临时屏抽屉明确提醒任务结束会清理文件
      const ephemeralNotice = await page.locator("#desktop-files-drawer .desktop-files-notice").textContent();
      expect(ephemeralNotice).toContain("任务结束后一并清理");
      expect(ephemeralNotice).toContain("先下载到本机");

      // 临时屏「关闭临时屏」经「更多」菜单打开确认弹窗，明示清除收件箱与下载目录文件
      await page.locator(".desktop-bar .desktop-more-btn").click();
      await page.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "关闭临时屏" }).click();
      await page.waitForSelector(".desktop-delete-dialog .gcreate-note");
      const ephemeralDeleteNote = await page.locator(".desktop-delete-dialog .gcreate-note").textContent();
      expect(ephemeralDeleteNote).toContain("收件箱和下载目录中的所有文件，无法恢复");
      await page.locator('.desktop-delete-dialog button', { hasText: "取消" }).click();

      // 点击抽屉头「收起文件抽屉」只收起抽屉，云桌面保持打开
      await page.locator('#desktop-files-drawer button[aria-label="收起文件抽屉"]').click();
      expect(await page.locator("#desktop-files-drawer").count()).toBe(0);
      expect(await page.locator(".desktop-overlay").count()).toBe(1);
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
      expect(await page.locator(".desktop-more-btn").count()).toBe(0);
      expect(await page.locator("[data-desktop-drop-zone]").count()).toBe(0);
      expect(await page.locator("#desktop-files-drawer").count()).toBe(0);

      await dispatchFileDrag(page, ".desktop-overlay .desktop-stage", "dragenter", [{ name: "a.txt", content: "hi" }]);
      expect(await page.locator(".desktop-drop-mask").count()).toBe(0);

      // 旧镜像无 screen-delete 能力时（即便有非主屏），不留空「更多」菜单
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", {
          detail: {
            screens: [
              { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
              { id: "sc-nodelete", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true, ephemeral: false },
            ],
            profiles: { hob: "hob" },
            catalog: [
              { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
              { id: "sc-nodelete", assistantId: "hob", kind: "named", name: "无删能力屏", loginIsolation: "isolated" },
            ],
            users: {},
            connected: true,
            capabilities: [],
          },
        }));
      });
      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "无删能力屏" }).click();
      expect(await page.locator(".desktop-bar .desktop-more-btn").count()).toBe(0);
      expect(await page.locator(".desktop-bar .desktop-files-btn").count()).toBe(0);

      // 旧镜像含非主屏且支持 screen-delete 时，经「更多」菜单打开确认弹窗，文案保持原状不提文件区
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
      await page.locator(".desktop-bar .desktop-more-btn").click();
      await page.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "删除屏幕" }).click();
      await page.waitForSelector(".desktop-delete-dialog .gcreate-note");
      expect(await page.locator(".desktop-delete-dialog .gcreate-note").textContent()).toBe("删除后将清除该屏幕保存的浏览器登录态与标签页，无法恢复。");
      await page.locator('.desktop-delete-dialog button', { hasText: "取消" }).click();

      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "旧版临时屏" }).click();
      await page.locator(".desktop-bar .desktop-more-btn").click();
      await page.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "关闭临时屏" }).click();
      await page.waitForSelector(".desktop-delete-dialog .gcreate-note");
      expect(await page.locator(".desktop-delete-dialog .gcreate-note").textContent()).toBe("将立即停止并销毁该临时环境。");
      await page.locator('.desktop-delete-dialog button', { hasText: "取消" }).click();

      // 没有屏幕时（空 catalog / profiles）不留空菜单、不显示文件按钮
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", {
          detail: {
            screens: [],
            profiles: {},
            catalog: [],
            users: {},
            connected: true,
            capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files"],
          },
        }));
      });
      await page.waitForFunction(() => document.querySelectorAll(".desktop-bar .desktop-more-btn").length === 0);
      expect(await page.locator(".desktop-bar .desktop-more-btn").count()).toBe(0);
      expect(await page.locator(".desktop-bar .desktop-files-btn").count()).toBe(0);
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

    // 窄屏内嵌 800×900 / 900×900：关闭 X 不掉第三行，上传提示条按容器宽度换行且首帧不向右越出视口
    for (const width of [900, 800]) {
      const narrowPage = await newPage({ width, height: 900 });
      try {
        await narrowPage.goto(`${server.url}/?mock=1&mock_desktop=multi`, { waitUntil: "load" });
        await narrowPage.waitForSelector(".now-desk .now-screen");
        await narrowPage.locator(".now-desk .now-btn", { hasText: "接管" }).click();
        await narrowPage.waitForSelector(".desktop-overlay.embedded .desktop-bar-acts");

        const barCheck = await narrowPage.locator(".desktop-overlay.embedded").evaluate((root) => {
          const acts = root.querySelector(".desktop-bar-acts")!;
          const openRect = acts.querySelector(".desktop-open")!.getBoundingClientRect();
          const closeRect = acts.querySelector(".desktop-close-btn")!.getBoundingClientRect();
          return {
            sameRow: Math.abs(openRect.top - closeRect.top) <= 2,
            actsOverflow: acts.scrollWidth > acts.clientWidth,
            barHeight: root.querySelector(".desktop-bar")!.getBoundingClientRect().height,
          };
        });
        expect(barCheck.sameRow).toBe(true);
        expect(barCheck.actsOverflow).toBe(false);
        expect(barCheck.barHeight).toBeLessThanOrEqual(96);

        // 拖放上传触发提示条：立即测首帧边界与换行后正文宽度
        await dispatchFileDrag(narrowPage, ".desktop-overlay.embedded .desktop-stage", "drop", [
          { name: "narrow-banner-check.pdf", content: "pdf" },
        ]);
        await narrowPage.waitForSelector(".desktop-file-banner.done");
        const bannerCheck = await narrowPage.evaluate(() => {
          const banner = document.querySelector(".desktop-file-banner.done")!;
          const main = banner.querySelector(".desktop-file-banner-main")!;
          const rect = banner.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            viewportW: window.innerWidth,
            mainW: main.getBoundingClientRect().width,
          };
        });
        expect(bannerCheck.right).toBeLessThanOrEqual(bannerCheck.viewportW + 1);
        expect(bannerCheck.left).toBeGreaterThanOrEqual(0);
        expect(bannerCheck.mainW).toBeGreaterThanOrEqual(200);
      } finally {
        await narrowPage.context().close();
      }
    }

    // 手机端 390×844 核查：顶栏两行以内且 .desktop-bar-acts 零横向溢出，上传控件可达且可上传，确认删除首帧高对比
    const mobilePage = await newPage(MOBILE);
    try {
      await mobilePage.goto(`${server.url}/?mock=1&mock_desktop=multi#/chat/hob`, { waitUntil: "load" });
      await mobilePage.waitForSelector('.mpane.chat button[title="助手信息"]');
      await mobilePage.locator('.mpane.chat button[title="助手信息"]').click();
      await mobilePage.waitForSelector(".now-desk .now-screen");
      await mobilePage.locator('.now-desk .now-btn[aria-label="全屏查看云桌面"]').click();
      await mobilePage.waitForSelector(".desktop-overlay .desktop-files-btn");

      const barRect = await mobilePage.locator(".desktop-bar").evaluate((el) => {
        const acts = el.querySelector(".desktop-bar-acts")!;
        const openRect = acts.querySelector(".desktop-open")!.getBoundingClientRect();
        const closeRect = acts.querySelector(".desktop-close-btn")!.getBoundingClientRect();
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          actsScrollWidth: acts.scrollWidth,
          actsClientWidth: acts.clientWidth,
          sameRowClose: Math.abs(openRect.top - closeRect.top) <= 2,
          height: el.getBoundingClientRect().height,
        };
      });
      expect(barRect.scrollWidth).toBeLessThanOrEqual(barRect.clientWidth);
      expect(barRect.actsScrollWidth).toBeLessThanOrEqual(barRect.actsClientWidth);
      expect(barRect.sameRowClose).toBe(true);
      expect(barRect.height).toBeLessThanOrEqual(96);

      await mobilePage.locator(".desktop-files-btn").click();
      await mobilePage.waitForSelector("#desktop-files-drawer .desktop-file-row");
      const drawerBox = await mobilePage.locator("#desktop-files-drawer").boundingBox();
      expect(drawerBox!.width).toBeGreaterThanOrEqual(380);
      expect(await mobilePage.locator('#desktop-files-drawer button[aria-label="上传文件"]').isVisible()).toBe(true);

      await mobilePage.locator('#desktop-files-drawer input[type="file"]').setInputFiles({
        name: "mobile-reach-check.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("mobile ok"),
      });
      await mobilePage.waitForSelector("#desktop-files-drawer .desktop-file-row", { hasText: "mobile-reach-check.txt" });
      const row = mobilePage.locator("#desktop-files-drawer .desktop-file-row", { hasText: "mobile-reach-check.txt" });
      await row.locator('button[aria-label="删除文件"]').click();
      const mConfirmStyle = await row.locator(".desktop-file-confirm").evaluate((el) => {
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, color: s.color };
      });
      expect(mConfirmStyle.bg).not.toBe("rgba(0, 0, 0, 0)");
      expect(mConfirmStyle.bg).not.toBe("rgb(234, 234, 230)");
      expect(mConfirmStyle.color).toBe("rgb(255, 255, 255)");
    } finally {
      await mobilePage.context().close();
    }
  }, TIMEOUT);

  it("非主屏从非空 catalog 消失时幂等处理且零更新循环，关闭更多菜单并支持恢复后再次消失与切回主屏", async () => {
    const page = await newPage(DESKTOP);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    const pushDesktop = (detail: Record<string, unknown>) =>
      page.evaluate((payload) => {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: payload }));
      }, detail);
    try {
      await page.goto(`${server.url}/?mock=1&mock_desktop=multi`, { waitUntil: "load" });
      await page.waitForSelector(".now-desk .now-screen");

      // 全屏打开非主屏临时屏 ep-task01（文档站核查），并先打开「更多」菜单
      await page.locator(".now-screen-tab", { hasText: "文档站核查" }).click();
      await page.locator('.now-desk button[aria-label="全屏查看云桌面"]').click();
      await page.waitForSelector(".desktop-overlay .desktop-more-btn");
      await page.locator(".desktop-overlay .desktop-more-btn").click();
      await page.waitForSelector("#desktop-more-menu");

      const caps = ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files"];
      const baseCatalog = [
        { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
        { id: "sc-demo01", assistantId: "hob", kind: "named", name: "项目演示后台", loginIsolation: "isolated" },
      ];
      const epMeta = { id: "ep-task01", assistantId: "hob", kind: "ephemeral", name: "文档站核查", loginIsolation: "shared" };
      const withoutEp = {
        screens: [
          { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
          { id: "sc-demo01", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true, ephemeral: false },
        ],
        profiles: { hob: "hob" },
        catalog: baseCatalog,
        users: {},
        connected: true,
        capabilities: caps,
      };

      // 1. 临时屏从非空 catalog 消失：提示出现、「更多」菜单自动关闭；重复推非空 catalog 快照仍保持幂等，零 React 无限循环报错
      await pushDesktop(withoutEp);
      await page.waitForSelector(".desktop-vanished", { timeout: 5_000 });
      expect(await page.locator(".desktop-vanished").textContent()).toContain("该临时屏幕已随任务结束关闭");
      expect(await page.locator("#desktop-more-menu").count()).toBe(0);

      await pushDesktop({
        ...withoutEp,
        catalog: [...baseCatalog],
      });
      await page.waitForTimeout(200);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);

      // 2. 屏幕恢复回 catalog：消失提示自动清除，操作恢复可用
      await pushDesktop({
        ...withoutEp,
        screens: [
          ...withoutEp.screens,
          { id: "ep-task01", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: false, ephemeral: true },
        ],
        catalog: [...baseCatalog, epMeta],
      });
      await page.waitForFunction(() => document.querySelectorAll(".desktop-vanished").length === 0, undefined, { timeout: 5_000 });
      expect(await page.locator(".desktop-bar .desktop-more-btn").isVisible()).toBe(true);

      // 3. 恢复后再次从非空 catalog 消失：仍能正常再次提示，且保持零错误
      await pushDesktop(withoutEp);
      await page.waitForSelector(".desktop-vanished", { timeout: 5_000 });
      expect(await page.locator(".desktop-vanished").textContent()).toContain("该临时屏幕已随任务结束关闭");
      await page.waitForTimeout(200);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);

      // 4. 点「切回主屏」恢复主屏视图
      await page.locator(".desktop-vanished button", { hasText: "切回主屏" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".desktop-vanished").length === 0, undefined, { timeout: 5_000 });
      expect(await page.locator(".desktop-bar .desktop-primary-btn").isDisabled()).toBe(false);

      // 5. 切到长期非主屏 sc-demo01 并从非空 catalog 移除：同样幂等处理且零循环报错，切回主屏恢复
      await page.locator(".desktop-bar .select-trigger").click();
      await page.locator('[role="option"]', { hasText: "项目演示后台" }).click();
      await page.waitForSelector(".desktop-iso-tag", { timeout: 5_000 });

      await pushDesktop({
        screens: [{ id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null }],
        profiles: { hob: "hob" },
        catalog: [{ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" }],
        users: {},
        connected: true,
        capabilities: caps,
      });
      await page.waitForSelector(".desktop-vanished", { timeout: 5_000 });
      expect(await page.locator(".desktop-vanished").textContent()).toContain("该屏幕已被删除");
      await page.waitForTimeout(200);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);

      await page.locator(".desktop-vanished button", { hasText: "切回主屏" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".desktop-vanished").length === 0, undefined, { timeout: 5_000 });
      expect(await page.locator(".desktop-bar .desktop-primary-btn").isDisabled()).toBe(false);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);
});
