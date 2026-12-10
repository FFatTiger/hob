// 终端像素小火苗与配色渲染：复用 shared/sprites.ts 与 shared/faces.ts，零外部依赖。
import { faceOverlay, type Face } from "../../shared/faces.ts";
import { COLORS, FLAME, PROPS, SPRITE_INK, SPRITE_SIZE, overlayPropArt, parseSprite, type ColorId, type PropId, type PropOverlay } from "../../shared/sprites.ts";

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

function parseHex(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 遵循 NO_COLOR / FORCE_COLOR 约定决定终端是否输出 ANSI 颜色。 */
export function supportsColor(env: NodeJS.ProcessEnv = process.env, isTTY = Boolean(process.stdout.isTTY)): boolean {
  if ("NO_COLOR" in env && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "") return true;
  if (!isTTY) return false;
  if (env.TERM === "dumb") return false;
  return true;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** 计算终端显示列宽（东亚宽字符与常见 Emoji 占 2 列，其余占 1 列）。 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of stripAnsi(text)) {
    const code = ch.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f)
      || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
      || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe10 && code <= 0xfe19)
      || (code >= 0xfe30 && code <= 0xfe6f)
      || (code >= 0xff00 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6)
      || (code >= 0x1f300 && code <= 0x1f9ff);
    width += wide ? 2 : 1;
  }
  return width;
}

export interface PaletteStyler {
  bold: (text: string) => string;
  dim: (text: string) => string;
  accent: (text: string) => string;
  ok: (text: string) => string;
  live: (text: string) => string;
  danger: (text: string) => string;
  muted: (text: string) => string;
}

/** 配色与 docs/copy.md 的角标语义一致：橙=待处理，绿=正常/已完成，蓝=进行中，红=受阻/出错。 */
export function createStyler(enabled: boolean): PaletteStyler {
  if (!enabled) {
    const id = (text: string) => text;
    return { bold: id, dim: id, accent: id, ok: id, live: id, danger: id, muted: id };
  }
  const fg = (hex: string) => {
    const [r, g, b] = parseHex(hex);
    return (text: string) => `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`;
  };
  return {
    bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
    dim: (text: string) => `\x1b[2m${text}\x1b[0m`,
    accent: fg("#e8590c"),
    ok: fg("#2fbf71"),
    live: fg("#4ea3ff"),
    danger: fg("#ff5a3c"),
    muted: fg("#8b95a5"),
  };
}

export interface RenderFlameOptions {
  sprite?: string;
  faces?: readonly Face[];
  color?: boolean;
}

function resolveSpriteGrid(sprite: string, faces: readonly Face[] = []): { rows: string[]; palette: Record<string, string> } {
  const parsed = parseSprite(sprite);
  const faceId = parsed?.face ?? "hob";
  const colorId: ColorId = parsed?.color ?? "orange";
  const palette: Record<string, string> = {
    k: SPRITE_INK,
    e: SPRITE_INK,
    o: COLORS[colorId].o,
    y: COLORS[colorId].y,
  };

  let overlay: PropOverlay = { dx: PROPS.hob.dx, art: PROPS.hob.art, pal: PROPS.hob.pal };
  const customFace = faces.find((item) => item.id === faceId);
  if (customFace) {
    overlay = faceOverlay(customFace);
  } else if (Object.hasOwn(PROPS, faceId)) {
    const prop = PROPS[faceId as PropId];
    overlay = { dx: prop.dx, art: prop.art, pal: prop.pal };
  }

  if (overlay.art.length === 0) {
    return { rows: FLAME, palette };
  }

  Object.assign(palette, overlay.pal);
  const topPad = SPRITE_SIZE - FLAME.length;
  const baseRows = [
    ...Array.from({ length: topPad }, () => ".".repeat(SPRITE_SIZE)),
    ...FLAME.map((row) => row.padEnd(SPRITE_SIZE, ".")),
  ];
  const merged = overlayPropArt(baseRows, overlay);
  // 成对裁掉顶部无像素的空行（按 2 行为步长保持半块字符对齐），使道具火苗与右侧首行顶齐。
  let start = 0;
  const hasPixel = (row: string | undefined) => Boolean(row && [...row].some((ch) => Boolean(palette[ch])));
  while (start + 2 < merged.length && !hasPixel(merged[start]) && !hasPixel(merged[start + 1])) {
    start += 2;
  }
  return { rows: merged.slice(start), palette };
}

/**
 * 用 Unicode 半块字符 ▀/▄ 将 12×12（或 16×16 含道具）像素火苗压缩为 6（或 8）行终端画面。
 * 在常见的 1:2 终端字体下，每个像素近似正方形。
 */
export function renderTerminalFlame(options: RenderFlameOptions = {}): string[] {
  const { sprite = "hob", faces = [], color = true } = options;
  const { rows, palette } = resolveSpriteGrid(sprite, faces);
  const out: string[] = [];

  for (let y = 0; y < rows.length; y += 2) {
    const upper = rows[y] ?? "";
    const lower = rows[y + 1] ?? "";
    const width = Math.max(upper.length, lower.length);
    let line = "";
    for (let x = 0; x < width; x++) {
      const topHex = palette[upper[x] ?? "."];
      const botHex = palette[lower[x] ?? "."];
      if (!color) {
        line += topHex && botHex ? "█" : topHex ? "▀" : botHex ? "▄" : " ";
        continue;
      }
      if (topHex && botHex) {
        const [r1, g1, b1] = parseHex(topHex);
        const [r2, g2, b2] = parseHex(botHex);
        line += `\x1b[38;2;${r1};${g1};${b1};48;2;${r2};${g2};${b2}m▀\x1b[0m`;
      } else if (topHex) {
        const [r, g, b] = parseHex(topHex);
        line += `\x1b[38;2;${r};${g};${b}m▀\x1b[0m`;
      } else if (botHex) {
        const [r, g, b] = parseHex(botHex);
        line += `\x1b[38;2;${r};${g};${b}m▄\x1b[0m`;
      } else {
        line += " ";
      }
    }
    out.push(line);
  }
  return out;
}

/** 在文本右侧按终端显示列宽补齐空格。 */
export function padDisplayEnd(text: string, targetWidth: number): string {
  const gap = targetWidth - displayWidth(text);
  return gap > 0 ? `${text}${" ".repeat(gap)}` : text;
}

/** 按终端显示列宽截断文本（保留 ANSI 颜色并在截断时重置，超出以 … 结尾）。 */
export function truncateDisplay(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (displayWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return "…";
  let out = "";
  let width = 0;
  let hasAnsi = false;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\x1b" && text[i + 1] === "[") {
      const end = text.indexOf("m", i + 2);
      if (end !== -1) {
        out += text.slice(i, end + 1);
        hasAnsi = true;
        i = end + 1;
        continue;
      }
    }
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const chWidth = displayWidth(ch);
    if (width + chWidth > maxWidth - 1) break;
    out += ch;
    width += chWidth;
    i += ch.length;
  }
  return hasAnsi ? `${out}\x1b[0m…` : `${out}…`;
}

/** 将左侧像素图与右侧文本行水平拼排。 */
export function sideBySide(left: readonly string[], right: readonly string[], gap = 3): string[] {
  const leftWidth = left.reduce((max, line) => Math.max(max, displayWidth(line)), 0);
  const total = Math.max(left.length, right.length);
  const pad = " ".repeat(gap);
  const lines: string[] = [];
  for (let i = 0; i < total; i++) {
    const l = left[i] ?? "";
    const r = right[i] ?? "";
    const spaces = " ".repeat(Math.max(0, leftWidth - displayWidth(l)));
    lines.push(r ? `${l}${spaces}${pad}${r}` : `${l}`.trimEnd());
  }
  return lines;
}
