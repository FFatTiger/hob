// README 图的舞台：窗口放在一块浅底色上（照 Hob 自己的浅色调，淡淡的渐变），四周留白约窗口宽度的 4%，
// 窗口圆角 14px、一层柔和的阴影。动图由 ffmpeg 拼（脚本渲染的 stage.png 打底，再用挖掉窗口的 matte.png
// 盖住四角），静态图用同一份 CSS 拼。两边共用这里的一串常量，样式才不会走样。
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const WIDTH = 1600; // 成品宽度：GitHub 正文约 1000px，高分屏上留够像素
export const PAD = 60; // 四周留白 ≈ 窗口宽度的 4%
export const RADIUS = 14;
const GRADIENT = "linear-gradient(158deg, #f5f3ef 0%, #eeebe5 48%, #e3e0d9 100%)";
const SHADOW = "0 24px 60px rgba(32, 27, 20, 0.16), 0 3px 12px rgba(32, 27, 20, 0.05)";

/** 舞台的底色和窗口样式；录制脚本和截图脚本都用它。 */
export const stageCss = () => `
  html { background: #f0efeb; }
  body { margin: 0; background: ${GRADIENT}; }
  .stage { box-sizing: border-box; background: ${GRADIENT}; }
  .win { width: 100%; overflow: hidden; border-radius: ${RADIUS}px; background: #fff; box-shadow: ${SHADOW}; }
`;

/** 窗口在成品里的尺寸：宽度占满留白之间的地方，高度按原比例。 */
export function windowBox(view) {
  const width = WIDTH - PAD * 2;
  return { x: PAD, y: PAD, width, height: Math.round((width * view.height) / view.width) };
}

/**
 * 渲染 ffmpeg 用的两张底图：stage.png（渐变 + 圆角窗口和阴影）和 matte.png（同一张图，窗口那块挖空）。
 * 帧盖上去、再用 matte 盖一层，四角就圆了，阴影也留着。
 */
export async function renderStage(browser, view) {
  const box = windowBox(view);
  const size = { width: WIDTH, height: box.height + PAD * 2 };
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>${stageCss()}
    .frame { position: absolute; left: ${box.x}px; top: ${box.y}px; width: ${box.width}px; height: ${box.height}px;
      border-radius: ${RADIUS}px; background: #fff; box-shadow: ${SHADOW}; }
  </style><div class="stage" style="position:relative;width:${size.width}px;height:${size.height}px"><div class="frame"></div></div>`);
  await page.evaluate(() => document.fonts.ready);
  const png = await page.screenshot({ type: "png" });
  const matte = await page.evaluate(({ src, x, y, width, height, radius }) => new Promise((ok, fail) => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      ctx.globalCompositeOperation = "destination-out";
      ctx.beginPath();
      ctx.roundRect(x, y, width, height, radius);
      ctx.fill();
      ok(canvas.toDataURL("image/png"));
    };
    image.onerror = fail;
    image.src = src;
  }), { src: `data:image/png;base64,${png.toString("base64")}`, ...box, radius: RADIUS });
  await page.close();

  const dir = await mkdtemp(join(tmpdir(), "hob-stage-"));
  const stage = join(dir, "stage.png");
  const hole = join(dir, "matte.png");
  await writeFile(stage, png);
  await writeFile(hole, Buffer.from(String(matte).split(",")[1], "base64"));
  return { ...box, canvas: size, stage, matte: hole, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
