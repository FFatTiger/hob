// Run after npm run build. All screenshots use the browser-only mock backend.
// Chinese screenshots go to docs/screenshots, English ones to docs/screenshots/en.
// Pass --lang=zh or --lang=en to do only one language, --only=avatars to do only those shots.
//
// Every picture is laid on the same light stage as the README clips (see readme-stage.mjs):
// the window at 1440x900, 1600px wide output, 4% margin, rounded corners and a soft shadow.
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { mkdir, readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { PAD, WIDTH, windowBox, stageCss } from "./readme-stage.mjs";

const chrome = process.env.CHROME_PATH;
if (!chrome) throw new Error("Set CHROME_PATH to the Chrome or Chromium executable.");
const langArg = process.argv.find((arg) => arg.startsWith("--lang="))?.slice("--lang=".length) ?? "both";
if (!["zh", "en", "both"].includes(langArg)) throw new Error(`Unknown --lang: ${langArg}`);
const languages = langArg === "both" ? ["zh", "en"] : [langArg];
const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length).split(",");
const pick = (name) => !only || only.includes(name);

const VIEW = { width: 1440, height: 900 };
const WIN = windowBox(VIEW); // 窗口在成品里的位置和大小：1480 × 925
const GAP = 32;
const LIMIT = 1024 * 1024;

const root = resolve("dist/web");
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff" };
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    let path = resolve(root, `.${pathname}`);
    if (!path.startsWith(root + sep) && path !== root) throw new Error("bad path");
    if (pathname === "/") path = resolve(root, "index.html");
    const bytes = await readFile(path);
    res.writeHead(200, { "content-type": mime[extname(path)] ?? "application/octet-stream" });
    res.end(bytes);
  } catch {
    res.writeHead(404);
    res.end();
  }
});

// 截图里等这些文字出现，说明那段数据已经渲染好了；换成英文截图时等英文文字
const WAIT = {
  zh: { group: "网站加深色模式", plugins: "Cloudflare", lineup: "全家福" },
  en: { group: "Dark mode for the website", plugins: "Cloudflare", lineup: "All characters" },
};

const kb = (bytes) => `${(bytes / 1024).toFixed(0)} KB`;

let browser;
try {
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox", "--disable-gpu"] });

  for (const lang of languages) {
    const output = resolve(lang === "en" ? "docs/screenshots/en" : "docs/screenshots");
    await mkdir(output, { recursive: true });
    const query = lang === "en" ? "&lang=en" : "";

    async function open(scene, mobile = false, hash = "", width = VIEW.width) {
      const context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width, height: VIEW.height },
        deviceScaleFactor: 2,
        isMobile: mobile,
        hasTouch: mobile,
        // 界面语言没定过时跟浏览器首选语言走，截图时把它定成这一轮要的语言
        locale: lang === "en" ? "en-US" : "zh-CN",
      });
      await context.addInitScript(() => {
        localStorage.setItem("hob.push-prompt-dismissed", "1");
      });
      const page = await context.newPage();
      await page.goto(`${base}?mock=1&scene=${scene}${query}${hash}`);
      await page.waitForTimeout(1300);
      return { page, context };
    }

    /**
     * 把几张图上下摆在舞台上：底色、留白、圆角和阴影都照动图那一套。
     * panels 里每张写成品里的宽高（宽高比和原图一致，图本身是 2 倍，缩下来才清）。
     */
    async function montage(panels, direction = "column") {
      const height = direction === "row"
        ? PAD * 2 + Math.max(...panels.map((panel) => panel.height))
        : PAD * 2 + panels.reduce((sum, panel) => sum + panel.height, 0) + GAP * (panels.length - 1);
      const page = await browser.newPage({ viewport: { width: WIDTH, height }, deviceScaleFactor: 1 });
      await page.setContent(`<!doctype html><meta charset="utf-8"><style>${stageCss()}
        body { width: ${WIDTH}px; padding: ${PAD}px 0; display: flex; flex-direction: ${direction}; align-items: center; justify-content: center; gap: ${GAP}px; }
        .win { flex: none; }
        .win img { display: block; width: 100%; height: 100%; }
      </style>`);
      for (const panel of panels) {
        await page.evaluate(({ bytes, width, height }) => new Promise((ok) => {
          const img = document.createElement("img");
          const win = document.createElement("div");
          win.className = "win";
          win.style.width = `${width}px`;
          win.style.height = `${height}px`;
          img.onload = () => ok();
          img.src = `data:image/png;base64,${bytes}`;
          win.append(img);
          document.body.append(win);
        }), { bytes: panel.bytes.toString("base64"), width: panel.width, height: panel.height });
      }
      return page;
    }

    async function save(page, name, panels, direction = "column") {
      const path = resolve(output, `${name}.png`);
      await page.screenshot({ path, type: "png", animations: "disabled" });
      const size = (await stat(path)).size;
      if (size > LIMIT) throw new Error(`${path}: ${size} bytes exceeds ${kb(LIMIT)}`);
      const shape = panels.map((panel) => `${panel.width}×${panel.height}`).join(" + ");
      const total = direction === "row"
        ? `${WIDTH}×${PAD * 2 + Math.max(...panels.map((panel) => panel.height))}`
        : `${WIDTH}×${PAD * 2 + panels.reduce((sum, panel) => sum + panel.height, 0) + GAP * (panels.length - 1)}`;
      console.log(`${path}: ${total} (${shape}), ${kb(size)}`);
      await page.close();
    }

    /** 整窗截图：抓 2 倍，缩到舞台里的窗口大小。 */
    async function windowShot(page) {
      const bytes = await page.screenshot({ type: "png", animations: "disabled" });
      return { bytes, width: WIN.width, height: WIN.height };
    }

    if (pick("chat")) {
      const pc = await open("readme-group-now");
      await pc.page.getByText(WAIT[lang].group, { exact: true }).first().waitFor();
      const panels = [await windowShot(pc.page)];
      await pc.context.close();
      await save(await montage(panels), "chat", panels);
    }

    // 首页：电脑首页整窗（竖栏、等你处理、在跑的、今天、应用、推荐）
    if (pick("home")) {
      const home = await open("s1");
      await home.page.locator(".side-home").first().click();
      await home.page.locator("main.home .hboard").waitFor();
      await home.page.waitForTimeout(600);
      const panels = [await windowShot(home.page)];
      await home.context.close();
      await save(await montage(panels), "home", panels);
    }

    // 动态：动态整页（两列卡片，带出处）
    if (pick("feed")) {
      const feed = await open("s1", false, "#/feed");
      await feed.page.locator(".feedpage .feed-card").first().waitFor();
      await feed.page.waitForTimeout(600);
      const panels = [await windowShot(feed.page)];
      await feed.context.close();
      await save(await montage(panels), "feed", panels);
    }

    if (pick("plugins")) {
      const plugins = await open("readme-plugins", false, "#/plugins/market");
      await plugins.page.getByText(WAIT[lang].plugins, { exact: true }).first().waitFor();
      const panels = [await windowShot(plugins.page)];
      await plugins.context.close();
      await save(await montage(panels), "plugins", panels);
    }

    if (pick("mobile")) {
      // 三台手机横排：舞台里每台约 466 宽，图是 2 倍抓的，缩下来清楚
      const panelWidth = Math.round((WIDTH - PAD * 2 - GAP * 2) / 3);
      const panelHeight = Math.round((panelWidth * 844) / 390);
      const panels = [];
      for (const scene of ["readme-mobile-list", "readme-mobile-chat", "readme-mobile-todos"]) {
        const mobile = await open(scene, true);
        panels.push({ bytes: await mobile.page.screenshot({ type: "png", animations: "disabled" }), width: panelWidth, height: panelHeight });
        await mobile.context.close();
      }
      await save(await montage(panels, "row"), "mobile", panels, "row");
    }

    // 头像：上面是首页（整套换成像素画风），下面是「自己设计」生成的一组（画风、描述、全家福是同一套机器人）
    if (pick("avatars")) {
      const home = await open("avatar-pixel");
      const phone = await windowShot(home.page);
      await home.context.close();
      const design = await open("cast-lineup", false, "#/settings/appearance/series/user-cast302");
      await design.page.getByText(WAIT[lang].lineup, { exact: true }).first().waitFor();
      // 裁到有内容的那一段：标题、你填的、画其余的、全家福和下面两个按钮；下面的「每一张」列表不要。
      // 英文的每一行都短一点，整页矮 37px，高度按语言分开定
      const designClip = { x: 340, y: 48, width: 980, height: lang === "en" ? 608 : 645 };
      const designBytes = await design.page.screenshot({ clip: designClip, animations: "disabled" });
      await design.context.close();
      // 和整窗同一个缩放：980 宽的设计页在成品里占 980 × (1480 / 1440)
      const designWidth = Math.round((designClip.width * WIN.width) / VIEW.width);
      const panels = [phone, { bytes: designBytes, width: designWidth, height: Math.round((designClip.height * designWidth) / designClip.width) }];
      await save(await montage(panels), "avatars", panels);
    }
  }
} finally {
  await browser?.close();
  await new Promise((ok) => server.close(ok));
}
