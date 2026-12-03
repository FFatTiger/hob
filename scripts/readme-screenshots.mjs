// Run after npm run build. All screenshots use the browser-only mock backend.
// Chinese screenshots go to docs/screenshots, English ones to docs/screenshots/en.
// Pass --lang=zh or --lang=en to do only one language, --only=avatars to do only those shots.
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { mkdir, readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

const chrome = process.env.CHROME_PATH;
if (!chrome) throw new Error("Set CHROME_PATH to the Chrome or Chromium executable.");
const langArg = process.argv.find((arg) => arg.startsWith("--lang="))?.slice("--lang=".length) ?? "both";
if (!["zh", "en", "both"].includes(langArg)) throw new Error(`Unknown --lang: ${langArg}`);
const languages = langArg === "both" ? ["zh", "en"] : [langArg];
const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length).split(",");
const pick = (name) => !only || only.includes(name);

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

let browser;
try {
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox", "--disable-gpu"] });

  for (const lang of languages) {
    const output = resolve(lang === "en" ? "docs/screenshots/en" : "docs/screenshots");
    await mkdir(output, { recursive: true });
    const query = lang === "en" ? "&lang=en" : "";

    async function open(scene, mobile = false, hash = "", width = 1440) {
      const context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width, height: 900 },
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

    async function save(page, name) {
      const path = resolve(output, `${name}.png`);
      await page.screenshot({ path, type: "png", animations: "disabled" });
      const size = (await stat(path)).size;
      if (size > 600 * 1024) throw new Error(`${path}: ${size} bytes exceeds 600 KiB`);
      console.log(`${path}: ${size} bytes`);
    }

    if (pick("chat")) {
      const pc = await open("readme-group-now");
      await pc.page.getByText(WAIT[lang].group, { exact: true }).first().waitFor();
      await save(pc.page, "chat");
      await pc.context.close();
    }

    if (pick("plugins")) {
      const plugins = await open("readme-plugins", false, "#/plugins/market");
      await plugins.page.getByText(WAIT[lang].plugins, { exact: true }).first().waitFor();
      await save(plugins.page, "plugins");
      await plugins.context.close();
    }

    if (pick("mobile")) {
      const phones = [];
      for (const scene of ["readme-mobile-list", "readme-mobile-chat", "readme-mobile-todos"]) {
        const mobile = await open(scene, true);
        phones.push(await mobile.page.screenshot({ type: "png", animations: "disabled" }));
        await mobile.context.close();
      }
      const composite = await browser.newPage({ viewport: { width: 1270, height: 900 }, deviceScaleFactor: 2 });
      await composite.setContent("<style>body{margin:0;background:#f2f1ed;display:flex;justify-content:center;gap:20px;padding:28px 0}img{width:390px;height:844px;border-radius:22px;box-shadow:0 5px 24px #0002}</style>");
      for (const image of phones) {
        await composite.evaluate((bytes) => {
          const img = document.createElement("img");
          img.src = `data:image/png;base64,${bytes}`;
          document.body.append(img);
        }, image.toString("base64"));
      }
      await composite.evaluate(() => Promise.all([...document.images].map((img) => img.decode())));
      await save(composite, "mobile");
      await composite.close();
    }

    // 头像：上面是首页（整套换成像素画风，左栏一直看到收起的助手），下面是「自己设计」生成的一组（画风、描述、全家福是同一套机器人）
    if (pick("avatars")) {
      const home = await open("avatar-pixel", false, "", 1000);
      const homeShot = await home.page.screenshot({ clip: { x: 0, y: 0, width: 1000, height: 640 }, animations: "disabled" });
      await home.context.close();
      const design = await open("cast-lineup", false, "#/settings/appearance/series/user-cast302");
      await design.page.getByText(WAIT[lang].lineup, { exact: true }).first().waitFor();
      // 裁到有内容的那一段：标题、你填的、画其余的、全家福和下面两个按钮；下面的「每一张」列表不要。
      // 英文的每一行都短一点，整页矮 37px，高度按语言分开定
      const designClip = { x: 340, y: 48, width: 980, height: lang === "en" ? 608 : 645 };
      const designShot = await design.page.screenshot({ clip: designClip, animations: "disabled" });
      await design.context.close();
      // 1.5 倍：两块都是大面积浅色，2 倍的 PNG 会超过 600 KiB
      const designHeight = Math.round((designClip.height * 1000) / designClip.width);
      const avatars = await browser.newPage({ viewport: { width: 1048, height: 24 + 640 + 20 + designHeight + 24 }, deviceScaleFactor: 1.5 });
      await avatars.setContent("<style>body{margin:0;background:#f2f1ed;padding:24px;display:grid;gap:20px}img{display:block;width:1000px;border-radius:14px;box-shadow:0 5px 24px #0002}</style>");
      for (const [bytes, height] of [[homeShot, 640], [designShot, designHeight]]) {
        await avatars.evaluate(({ b64, height }) => new Promise((ok) => {
          const img = document.createElement("img");
          img.height = height;
          img.onload = () => ok();
          img.src = `data:image/png;base64,${b64}`;
          document.body.append(img);
        }), { b64: bytes.toString("base64"), height });
      }
      await save(avatars, "avatars");
      await avatars.close();
    }
  }
} finally {
  await browser?.close();
  await new Promise((ok) => server.close(ok));
}
