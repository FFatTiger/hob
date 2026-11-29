// 头像生成的检查：每一项给出通过 / 不通过和原因，原因要能直接写进提示词重画。
// 像素系列：找到一对眼睛、眼睛四个方向能动（eyeReach，阈值和系列校验一致）、颜色数、头在圆框里（293 的外框缩放）、
// 浅色和深色底上都看得清、整体过系列格式校验。图片系列：主体大小和是否被裁、整体过格式校验。
import {
  MIN_EYE_TRAVEL,
  PIXEL_FRAME_FILL,
  contrastRatio,
  eyeReach,
  validateAvatarSeries,
  type ImageAvatarCharacter,
  type ImageAvatarSeries,
  type PixelAvatarCharacter,
  type PixelAvatarSeries,
} from "../../shared/avatar-series.ts";
import { t } from "../../shared/i18n.ts";
import type { AvatarGenCheck, PixelAvatarResult } from "../../shared/types.ts";
import type { NormalizeReport } from "./avatar-normalize.ts";

const LIGHT_BG = "#ffffff";
const DARK_BG = "#17171a";
/** 像素系列的调色板上限（不含描边 k），和 validateAvatarSeries 一致。 */
const MAX_PALETTE = 8;
/** 头像圆是画框的内切圆（`.av svg` 占圆的 78%）：外框的角离画框中心最远不超过画框的这么多，才不出圆。 */
export const CIRCLE_RADIUS_RATIO = 0.64;

/** 四个方向的名字，显示时再翻。 */
const DIRECTION_NAMES = { l: () => t("往左"), r: () => t("往右"), u: () => t("往上"), d: () => t("往下") } as const;
const fmt = (v: number) => (Math.round(v * 100) / 100).toString();

function candidateOf(result: PixelAvatarResult): PixelAvatarCharacter {
  return {
    id: "candidate",
    name: "candidate",
    keywords: [],
    defaultColor: "slate",
    art: result.art,
    pal: result.pal,
    eyeBg: result.eyeBg,
    ...(result.eyeColor ? { eyeColor: result.eyeColor } : {}),
  };
}

/** 拿系列的格式校验跑一遍这个角色（和 Hob 位一起组成一套临时系列），只留这个角色的原因。 */
function formatErrors(series: PixelAvatarSeries | ImageAvatarSeries, character: PixelAvatarCharacter | ImageAvatarCharacter): string[] {
  // 按角色表画到一半的系列可能还没有主助手那个角色（它正在画、或者画失败待重画）：临时系列里就只放这个角色，Hob 位靠角色表过校验
  const hob = series.characters.find((c) => c.id === series.hob) ?? series.characters[0];
  const index = hob ? 1 : 0;
  const candidate = { ...series, characters: hob ? [hob, character] : [character] };
  const result = validateAvatarSeries(candidate);
  if (result.ok) return [];
  return result.errors.filter((error) => error.includes(`characters[${index}]`)).map((error) => error.replace(/^characters\[\d\]（「[^」]*」）/, "").replace(/^characters\[\d\]/, ""));
}

export function checkPixelAvatar(series: PixelAvatarSeries, result: PixelAvatarResult, report: NormalizeReport): AvatarGenCheck[] {
  const size = result.art.length;
  const checks: AvatarGenCheck[] = [];
  const eyeRows = result.art.map((row, y) => (row.includes("e") ? y : -1)).filter((y) => y >= 0);
  checks.push({
    key: "eyes",
    ok: true,
    text: t("找到一对 2×2 眼睛（第 {rows} 行，{tone}）", { rows: eyeRows.map((y) => y + 1).join("、"), tone: report.lightEyes ? t("浅色眼睛在深色底上") : t("深色眼睛") }),
  });

  const reach = eyeReach(result.art, result.eyeBg ?? ".", size / 16);
  // 系列校验只要求两个方向能动；生成的要求四个方向都能动，和手调的那批像素动物一样，不然就重画
  const blocked = (["l", "r", "u", "d"] as const).filter((dir) => reach[dir] < MIN_EYE_TRAVEL);
  checks.push({
    key: "eyeReach",
    ok: blocked.length === 0,
    text: blocked.length === 0
      ? t("眼睛四个方向能动：左右 {l}/{r} 格，上下 {u}/{d} 格", { l: fmt(reach.l), r: fmt(reach.r), u: fmt(reach.u), d: fmt(reach.d) })
      : t("眼睛能动的地方太少：{blocked}。眼睛四周要留出空白的脸，鼻子、嘴离眼睛下面至少 3 行，眼睛离描边至少 3 格", {
          blocked: blocked.map((dir) => t("{dir}只能挪 {n} 格", { dir: DIRECTION_NAMES[dir](), n: fmt(reach[dir]) })).join("，"),
        }),
  });

  const colors = Object.keys(result.pal).length;
  checks.push({
    key: "colors",
    ok: colors <= MAX_PALETTE,
    text: colors <= MAX_PALETTE
      ? t("颜色 {n} 种（含描边，上限 {max}）", { n: colors + 1, max: MAX_PALETTE + 1 })
      : t("颜色 {n} 种，超过上限 {max}：用更少的颜色、平涂，不要渐变和抖动", { n: colors + 1, max: MAX_PALETTE + 1 }),
  });

  let x0 = size, y0 = size, x1 = 0, y1 = 0;
  result.art.forEach((row, y) => [...row].forEach((ch, x) => { if (ch !== ".") { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1); } }));
  const w = x1 - x0, h = y1 - y0;
  const frame = Math.max(w, h) / PIXEL_FRAME_FILL;
  const corner = Math.hypot(w / 2, h / 2) / frame;
  const frameOk = !report.touchesEdge && corner <= CIRCLE_RADIUS_RATIO && w <= size && h <= size;
  checks.push({
    key: "frame",
    ok: frameOk,
    text: frameOk
      ? t("头的外框 {w}×{h} 格，在圆框里", { w, h })
      : report.touchesEdge
        ? t("头贴到了图片边缘，可能被裁掉了：主体四周要留出空白的背景，头只占格子宽度的 85% 左右")
        : t("头的外框 {w}×{h} 格，四个角会出圆框：头画得太大，只占格子宽度的 85% 左右", { w, h }),
  });

  const resolve = (key: string): string | undefined => (key === "k" ? result.ink : result.pal[key]);
  const used = new Set<string>();
  for (const row of result.art) for (const ch of row) if (ch !== "." && ch !== "e") used.add(ch);
  const hexes = [...used].map(resolve).filter((h): h is string => Boolean(h));
  const lightOk = hexes.some((hex) => contrastRatio(hex, LIGHT_BG) >= 3.0);
  const darkOk = hexes.some((hex) => contrastRatio(hex, DARK_BG) >= 2.8);
  const eyeBgHex = result.eyeBg ? resolve(result.eyeBg) : undefined;
  const eyeOk = !eyeBgHex || contrastRatio(result.eyeColor ?? result.ink, eyeBgHex) >= 2.5;
  const contrastOk = lightOk && darkOk && eyeOk;
  checks.push({
    key: "contrast",
    ok: contrastOk,
    text: contrastOk
      ? t("浅色底、深色底上都看得清，眼睛和眼睛底色对比 {ratio}:1", { ratio: eyeBgHex ? contrastRatio(result.eyeColor ?? result.ink, eyeBgHex).toFixed(1) : "—" })
      : [
          lightOk ? "" : t("浅色底上看不清：主体要有够深的描边或深色部分"),
          darkOk ? "" : t("深色底上看不清：主体要有够亮的颜色，不要整个是深棕或黑"),
          eyeOk ? "" : t("眼睛和眼睛底色分不清：深色眼睛配浅色的脸，浅色眼睛配深色眼罩"),
        ].filter(Boolean).join("；"),
  });

  const errors = formatErrors(series, candidateOf(result));
  checks.push({ key: "format", ok: !errors.length, text: errors.length ? t("系列格式校验不通过：{errors}", { errors: errors.join("；") }) : t("通过系列格式校验") });
  return checks;
}

export function checkImageAvatar(series: ImageAvatarSeries, character: ImageAvatarCharacter, report: NormalizeReport, frame: number): AvatarGenCheck[] {
  const longest = Math.max(...report.grid);
  const ok = !report.touchesEdge && longest >= frame * 0.4;
  const errors = formatErrors(series, character);
  return [
    {
      key: "frame",
      ok,
      text: ok
        ? t("主体居中缩放进 {size}×{size} 的圆", { size: frame })
        : report.touchesEdge
          ? t("主体贴到了图片边缘，可能被裁掉了：主体四周要留出空白的背景")
          : t("主体太小（原图里只占 {n} 像素）：头画大一点，占满画面的 80% 左右", { n: longest }),
    },
    { key: "format", ok: !errors.length, text: errors.length ? t("系列格式校验不通过：{errors}", { errors: errors.join("；") }) : t("通过系列格式校验") },
  ];
}

/** 不通过的检查的原因，拼成一段写给重画用的话。 */
export function failureReason(checks: AvatarGenCheck[]): string {
  return checks.filter((check) => !check.ok).map((check) => check.text).join("；");
}
