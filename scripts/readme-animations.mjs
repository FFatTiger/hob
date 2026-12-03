// Run after `npm run build`: serves dist/web, opens the browser-only demo scene
// (?mock=1&scene=readme-interactive-cards, English UI) and records answering the card.
// Frames are clipped screenshots taken at a fixed interval; ffmpeg turns them into a GIF
// and an animated WebP. The mouse pointer and the click ripple are injected here only.
//
//   CHROME_PATH=$(which google-chrome) node scripts/readme-animations.mjs
//   ... --check     reopen the two files in an <img> at 880px, screenshot at 0/3/6/9s
//   ... --compare   also encode the parameter variants used in REPORT.md
//
// Output goes to .scratch/v2/readme-anim/a/ (not docs/; the README is changed after the trial).
import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";

const chrome = process.env.CHROME_PATH;
if (!chrome) throw new Error("Set CHROME_PATH to the Chrome or Chromium executable.");
const check = process.argv.includes("--check");
const compare = process.argv.includes("--compare");

const OUTPUT = resolve(".scratch/v2/readme-anim/a");
const ROOT = check ? OUTPUT : resolve("dist/web");
// The demo scene in the desktop layout: 1440x900 like docs/screenshots, English UI.
const VIEWPORT = { width: 1440, height: 900 };
// The whole conversation column at 1440x900: message bubbles are ~560px wide inside it,
// so the capture keeps the column and the encoder crops to the card (see TIGHT).
// y starts in the gap under the DNS card and ends where the conversation does.
const CLIP = { x: 296, y: 384, width: 776, height: 428 };
const SCALE = 2;
// Encoded framing, in captured pixels: 600x428 CSS with the 548px-wide card centred.
// Cropping here instead of at capture time keeps the margin around the card even.
const TIGHT = { x: 16, y: 0, width: 1200, height: CLIP.height * SCALE };

const FINAL = { crop: TIGHT, width: 880, fps: 12, colors: 256, stats: "full", dither: "none" };
const FINAL_WEBP = { crop: TIGHT, width: 880, fps: 12, quality: 80 };
const CHECK_HTML = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#fff}img{display:block;width:880px}</style><img id="shot" src="cards.gif">`;

const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".woff2": "font/woff2", ".woff": "font/woff" };

function serve(root) {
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
  return new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => ok({ server, base: `http://127.0.0.1:${server.address().port}/` }));
  });
}

/** 录屏里看不到鼠标：画一个箭头指针，点下去时补一圈扩散的示意。只在录制脚本里注入。 */
async function installPointer(page) {
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #anim-cursor { position: fixed; left: 0; top: 0; width: 19px; height: 27px; opacity: 0; pointer-events: none; z-index: 2147483000;
        background: #14110f; clip-path: polygon(0 0, 0 100%, 28% 74%, 45% 100%, 58% 94%, 41% 69%, 100% 69%);
        filter: drop-shadow(0 0 1.2px #fff) drop-shadow(0 0 1.2px #fff) drop-shadow(0 1px 2px #0004); transition: transform 70ms linear, opacity 120ms linear; }
      #anim-ring { position: fixed; left: 0; top: 0; width: 48px; height: 48px; margin: -24px 0 0 -24px; border-radius: 50%; opacity: 0;
        border: 2px solid #14110f; background: #14110f14; pointer-events: none; z-index: 2147482999; }
      #anim-ring.hit { animation: anim-hit 460ms ease-out; }
      @keyframes anim-hit { from { opacity: .65; transform: scale(.3); } to { opacity: 0; transform: scale(1); } }
    `;
    document.head.append(style);
    const cursor = document.createElement("div");
    cursor.id = "anim-cursor";
    const ring = document.createElement("div");
    ring.id = "anim-ring";
    document.body.append(cursor, ring);
    const put = (x, y) => {
      cursor.style.transform = `translate(${x}px, ${y}px)`;
      cursor.style.opacity = "1";
    };
    addEventListener("mousemove", (event) => put(event.clientX, event.clientY), true);
    addEventListener("mousedown", (event) => {
      put(event.clientX, event.clientY);
      ring.style.transform = `translate(${event.clientX}px, ${event.clientY}px)`;
      ring.classList.remove("hit");
      void ring.offsetWidth;
      ring.classList.add("hit");
    }, true);
  });
}

/** 指针沿着直线慢慢走，录下来才看得出是在移动，而不是瞬移。 */
async function glide(page, at, pointer, ms) {
  const steps = 14;
  const from = { ...pointer };
  for (let step = 1; step <= steps; step += 1) {
    await page.mouse.move(from.x + ((at.x - from.x) * step) / steps, from.y + ((at.y - from.y) * step) / steps);
    await page.waitForTimeout(ms / steps);
  }
  pointer.x = at.x;
  pointer.y = at.y;
}

const centre = async (locator) => {
  const box = await locator.boundingBox();
  if (!box) throw new Error("element is not on screen");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

async function record(browser, base) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: SCALE, locale: "en-US" });
  await context.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  const page = await context.newPage();
  await page.goto(`${base}?mock=1&scene=readme-interactive-cards&lang=en`);
  await page.getByText("A few details before the weekend release", { exact: true }).first().waitFor();
  await page.waitForTimeout(500);
  await installPointer(page);

  const optionB = page.getByRole("button", { name: "Switch all traffic at once" });
  const optionA = page.getByRole("button", { name: "Canary 10% for 30 min, then full rollout" });
  const title = page.getByPlaceholder("e.g. v2.1 homepage refresh");
  const date = page.locator(".hc-date");
  const submit = page.getByRole("button", { name: "Submit" });

  const frames = [];
  let stopped = false;
  const started = Date.now();
  const capture = (async () => {
    while (!stopped) {
      const at = Date.now() - started;
      frames.push({ at, png: await page.screenshot({ clip: CLIP, type: "png" }) });
    }
  })();

  const pointer = { x: 700, y: 760 };
  const wait = (ms) => page.waitForTimeout(ms);
  const click = async (target) => {
    const at = await centre(target);
    await glide(page, at, pointer, 340);
    await wait(120);
    await page.mouse.down();
    await page.mouse.up();
  };

  await wait(500);
  // A is pre-selected (it is the recommended option), so click B and then back to A:
  // that is the click that visibly moves the choice.
  await click(optionB);
  await wait(400);
  await click(optionA);
  await wait(350);
  await click(title);
  await wait(150);
  await page.keyboard.type("v2.1 homepage refresh", { delay: 42 });
  await wait(250);
  await click(date);
  await wait(200);
  await page.keyboard.press("Escape");
  await wait(150);
  await page.keyboard.type("11252026", { delay: 70 });
  await wait(250);
  await click(submit);
  await wait(2700);
  stopped = true;
  await capture;
  await context.close();
  return frames;
}

/** 按固定间隔重新取样，录的时候偶尔慢一两帧也不会让整段忽快忽慢。 */
async function sampleFrames(frames, dir, fps) {
  await mkdir(dir, { recursive: true });
  const step = 1000 / fps;
  const end = frames.at(-1).at;
  let index = 0;
  let pick = 0;
  for (let time = 0; time <= end - step / 2; time += step) {
    while (pick + 1 < frames.length && frames[pick + 1].at <= time) pick += 1;
    await writeFile(join(dir, `f${String(index).padStart(4, "0")}.png`), frames[pick].png);
    index += 1;
  }
  return { count: index, seconds: (index / fps).toFixed(1) };
}

function ffmpeg(args) {
  return new Promise((ok, fail) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let error = "";
    child.stderr.on("data", (chunk) => (error += chunk));
    child.on("close", (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg exited ${code}\n${error.slice(-2000)}`))));
  });
}

function filter(job) {
  const parts = [];
  if (job.crop) parts.push(`crop=${job.crop.width}:${job.crop.height}:${job.crop.x}:${job.crop.y}`);
  parts.push(`scale=${job.width}:-2:flags=lanczos`);
  return parts.join(",");
}

async function encodeGif(frames, file, job) {
  await ffmpeg([
    "-y", "-framerate", String(job.fps), "-i", join(frames, "f%04d.png"),
    "-filter_complex", `${filter(job)},split[a][b];[a]palettegen=max_colors=${job.colors}:stats_mode=${job.stats ?? "diff"}[p];[b][p]paletteuse=dither=${job.dither}:diff_mode=rectangle`,
    "-loop", "0", file,
  ]);
  return (await stat(file)).size;
}

async function encodeWebp(frames, file, job) {
  await ffmpeg([
    "-y", "-framerate", String(job.fps), "-i", join(frames, "f%04d.png"),
    "-vf", filter(job),
    "-c:v", "libwebp_anim", "-lossless", "0", "-quality", String(job.quality), "-compression_level", "6",
    "-cr_threshold", String(job.crThreshold ?? 0), "-loop", "0", "-an", file,
  ]);
  return (await stat(file)).size;
}

/** 成品放进 <img>（880px，和 GitHub 正文一样宽）里按秒截图，看动画是不是真的在播、每一步对不对。 */
async function freezeFrames(browser, base, file, prefix) {
  const page = await browser.newPage({ viewport: { width: 960, height: 900 }, deviceScaleFactor: 2 });
  await page.goto(`${base}check.html`);
  await page.evaluate((src) => new Promise((ok) => {
    const img = document.getElementById("shot");
    img.onload = () => ok();
    img.src = src;
    if (img.complete) ok();
  }), file);
  const started = Date.now();
  for (const second of [0, 3, 6, 9]) {
    await page.waitForTimeout(Math.max(0, started + second * 1000 - Date.now()));
    const path = resolve(OUTPUT, `${prefix}-t${second}s.png`);
    await page.locator("#shot").screenshot({ path });
    console.log(`check ${path}: ${(await stat(path)).size} bytes`);
  }
  await page.close();
}

const kb = (bytes) => `${(bytes / 1024).toFixed(0)} KB`;

let browser;
let framesDir;
try {
  await mkdir(OUTPUT, { recursive: true });
  if (check) {
    for (const name of ["cards.gif", "cards.webp"]) await stat(resolve(OUTPUT, name)).catch(() => { throw new Error(`${name} is missing: run the script without --check first`); });
    await writeFile(resolve(OUTPUT, "check.html"), CHECK_HTML);
  }
  const { server, base } = await serve(ROOT);
  try {
    browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox", "--disable-gpu"] });
    if (check) {
      for (const [file, prefix] of [["cards.gif", "gif"], ["cards.webp", "webp"]]) await freezeFrames(browser, base, file, prefix);
      await rm(resolve(OUTPUT, "check.html"), { force: true });
    } else {
      const frames = await record(browser, base);
      framesDir = await mkdtemp(join(tmpdir(), "hob-anim-"));
      // One sampled copy per frame rate used, so the GIF/WebP timings match the recording.
      const sampled = new Map();
      const sample = async (fps) => {
        if (!sampled.has(fps)) {
          const dir = join(framesDir, `fps${fps}`);
          const done = await sampleFrames(frames, dir, fps);
          sampled.set(fps, { dir, ...done });
          console.log(`recorded ${frames.length} frames in ${(frames.at(-1).at / 1000).toFixed(1)}s, sampled ${done.count} at ${fps}fps (${done.seconds}s)`);
        }
        return sampled.get(fps).dir;
      };

      const gif = resolve(OUTPUT, "cards.gif");
      const webp = resolve(OUTPUT, "cards.webp");
      console.log(`${gif}: ${kb(await encodeGif(await sample(FINAL.fps), gif, FINAL))}`);
      console.log(`${webp}: ${kb(await encodeWebp(await sample(FINAL_WEBP.fps), webp, FINAL_WEBP))}`);

      if (compare) {
        const variants = [
          { name: "wide-880-12fps-256c", gif: { width: 880, fps: 12, colors: 256, stats: "full", dither: "none" } },
          { name: "tight-760-12fps-256c", crop: TIGHT, gif: { width: 760, fps: 12, colors: 256, stats: "full", dither: "none" } },
          { name: "tight-880-10fps-256c", crop: TIGHT, gif: { width: 880, fps: 10, colors: 256, stats: "full", dither: "none" } },
          { name: "tight-880-12fps-128c", crop: TIGHT, gif: { width: 880, fps: 12, colors: 128, stats: "full", dither: "none" } },
          { name: "tight-880-12fps-256c-sierra", crop: TIGHT, gif: { width: 880, fps: 12, colors: 256, stats: "full", dither: "sierra2_4a" } },
        ];
        const dir = resolve(OUTPUT, "variants");
        await mkdir(dir, { recursive: true });
        for (const variant of variants) {
          const job = { crop: variant.crop, ...variant.gif };
          const size = await encodeGif(await sample(job.fps), resolve(dir, `${variant.name}.gif`), job);
          console.log(`variant ${variant.name}: ${kb(size)}`);
        }
        for (const [quality, crThreshold] of [[60, 0], [60, 30], [80, 30]]) {
          const file = resolve(dir, `tight-880-12fps-q${quality}-cr${crThreshold}.webp`);
          const size = await encodeWebp(await sample(12), file, { ...FINAL_WEBP, quality, crThreshold });
          console.log(`variant webp q${quality} cr${crThreshold}: ${kb(size)}`);
        }
      }
    }
  } finally {
    await new Promise((ok) => server.close(ok));
  }
} finally {
  await browser?.close();
  if (framesDir) await rm(framesDir, { recursive: true, force: true });
}
