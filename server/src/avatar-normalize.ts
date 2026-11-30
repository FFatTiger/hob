// 生图 → 头像系列格式的规整：像素系列移植自 .scratch/v2/ref/avatar-gen/pixel16/convert.py
// （去纯色背景、从眼睛量网格并按格子纯度微调、颜色聚类、找同一行的一对 2×2 眼睛、清眼睛旁的残留、裁到外框），
// 图片系列去纯色背景后按主体外框居中缩放进 256×256 的圆。解码和编码用引擎自带的 Photon（WASM）。
import type * as Photon from "@silvia-odwyer/photon-node";
import { t } from "../../shared/i18n.ts";
import type { PixelAvatarResult } from "../../shared/types.ts";

type PhotonModule = typeof Photon;

let photonPromise: Promise<PhotonModule> | undefined;

/** Photon 随 pi-coding-agent 一起装着（缩略图用它），这里直接拿来解码 PNG / JPEG / webp。 */
export async function loadPhoton(): Promise<PhotonModule> {
  photonPromise ??= (import("@silvia-odwyer/photon-node") as Promise<unknown>).then((module) => {
    const mod = module as PhotonModule & { default?: PhotonModule };
    return (mod.default ?? mod) as PhotonModule;
  });
  return photonPromise;
}

export interface Raster {
  width: number;
  height: number;
  /** RGBA，每像素 4 字节 */
  data: Uint8Array;
}

export async function decodeImage(bytes: Uint8Array): Promise<Raster> {
  const photon = await loadPhoton();
  const image = photon.PhotonImage.new_from_byteslice(bytes);
  try {
    return { width: image.get_width(), height: image.get_height(), data: new Uint8Array(image.get_raw_pixels()) };
  } finally {
    image.free();
  }
}

/** RGBA 的像素编码成 webp（透明保留）。 */
export async function encodeWebp(raster: Raster): Promise<Uint8Array> {
  const photon = await loadPhoton();
  const image = new photon.PhotonImage(raster.data, raster.width, raster.height);
  try {
    return new Uint8Array(image.get_bytes_webp());
  } finally {
    image.free();
  }
}

export async function encodePng(raster: Raster): Promise<Uint8Array> {
  const photon = await loadPhoton();
  const image = new photon.PhotonImage(raster.data, raster.width, raster.height);
  try {
    return new Uint8Array(image.get_bytes());
  } finally {
    image.free();
  }
}

/** 像素网格放大 scale 倍（最近邻）画成 PNG，进度卡和风格参考图都用它。 */
export async function renderPixelArtPng(result: PixelAvatarResult, scale = 12): Promise<Uint8Array> {
  const n = result.art.length;
  const raster: Raster = { width: n * scale, height: n * scale, data: new Uint8Array(n * scale * n * scale * 4) };
  for (let y = 0; y < n; y++) {
    const row = result.art[y] ?? "";
    for (let x = 0; x < n; x++) {
      const ch = row[x] ?? ".";
      if (ch === ".") continue;
      const hex = ch === "e" ? (result.eyeColor ?? result.ink) : ch === "k" ? result.ink : result.pal[ch];
      if (!hex) continue;
      const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const offset = ((y * scale + dy) * n * scale + x * scale + dx) * 4;
          raster.data[offset] = r;
          raster.data[offset + 1] = g;
          raster.data[offset + 2] = b;
          raster.data[offset + 3] = 255;
        }
      }
    }
  }
  return encodePng(raster);
}

/** Python 的 round：一半取偶数。 */
function pyRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

export interface NormalizeReport {
  /** 量出来的格子边长（像素） */
  pitch: number;
  grid: [number, number];
  /** 眼睛是浅色块落在深色底上（熊猫那种） */
  lightEyes: boolean;
  /** 主体贴到了图片边缘（可能被裁掉） */
  touchesEdge: boolean;
}

export type Normalized =
  | { kind: "pixel"; result: PixelAvatarResult; report: NormalizeReport }
  | { kind: "image"; raster: Raster; report: NormalizeReport };

export class NormalizeError extends Error {}

interface Blob { x: number; y: number; w: number; h: number }

/** 最多几种颜色（含描边 k 和眼罩色）：和系列校验的上限一致。 */
const MAX_COLORS = 8;
/** 眼睛 2×2 块的边长范围、两只眼睛的对齐容差，都按图片宽度算（原型按 1254px 的图定的 40–140 / 20 / 15）。 */
const EYE_MIN = 0.03, EYE_MAX = 0.12, EYE_DY = 0.016, EYE_DW = 0.012;

/** 量格子时的一个候选：一对 2×2 的方块当眼睛，按它估出来的格子边长、相位和纯度。 */
export interface GridCandidate {
  blobs: [Blob, Blob];
  light: boolean;
  score: number;
  pitch: number;
  ox: number;
  oy: number;
}

/**
 * 量格子：1. 背景掩膜；2. 在深色和浅色像素里各找 2×2 的方块，同一行、大小相近、隔得够远的两块算一对候选；
 * 3. 每对候选按眼睛估格子边长和相位，再按「每格中间 60% 的像素跟主色一致的比例」微调，按纯度排序。
 * 眼睛是真的落在格子上的，别的地方（嘴、鼻子的暗块）凑成的一对量出来的格子是歪的，纯度低。
 */
export function estimatePixelGrid(raster: Raster, background: [number, number, number]): { bgm: Uint8Array; candidates: GridCandidate[] } {
  const { width: W, height: H, data } = raster;
  const px = (i: number): [number, number, number] => [data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!];
  const bgm = new Uint8Array(W * H);
  const dark = new Uint8Array(W * H);
  const light = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const [r, g, b] = px(i);
    if (Math.abs(r - background[0]) + Math.abs(g - background[1]) + Math.abs(b - background[2]) < 150) bgm[i] = 1;
    else {
      if (r + g + b < 200) dark[i] = 1;
      if (Math.min(r, g, b) > 225) light[i] = 1;
    }
  }

  const blobs = (mask: Uint8Array): Blob[] => {
    const S = 2;
    const dW = Math.ceil(W / S), dH = Math.ceil(H / S);
    const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < dW && y < dH ? mask[(y * S) * W + x * S] : 0);
    const visited = new Uint8Array(dW * dH);
    const out: Blob[] = [];
    const minW = EYE_MIN * W, maxW = EYE_MAX * W;
    for (let y0 = 0; y0 < dH; y0++) {
      for (let x0 = 0; x0 < dW; x0++) {
        if (!at(x0, y0) || visited[y0 * dW + x0]) continue;
        const stack: [number, number][] = [[y0, x0]];
        visited[y0 * dW + x0] = 1;
        let count = 0, minY = y0, maxY = y0, minX = x0, maxX = x0;
        while (stack.length) {
          const [cy, cx] = stack.pop()!;
          count++;
          minY = Math.min(minY, cy); maxY = Math.max(maxY, cy); minX = Math.min(minX, cx); maxX = Math.max(maxX, cx);
          for (const [dy, dx] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
            const ny = cy + dy, nx = cx + dx;
            if (ny >= 0 && nx >= 0 && ny < dH && nx < dW && at(nx, ny) && !visited[ny * dW + nx]) {
              visited[ny * dW + nx] = 1;
              stack.push([ny, nx]);
            }
          }
        }
        const h = (maxY - minY + 1) * S, w = (maxX - minX + 1) * S;
        if (w > minW && w < maxW && Math.abs(h - w) < 0.2 * w && count * S * S > 0.85 * w * h) out.push({ x: minX * S, y: minY * S, w, h });
      }
    }
    return out;
  };

  const pairsOf = (mask: Uint8Array): [Blob, Blob][] => {
    const cands = blobs(mask);
    const pairs: [Blob, Blob][] = [];
    for (let i = 0; i < cands.length; i++) {
      for (let j = i + 1; j < cands.length; j++) {
        const a = cands[i]!, b = cands[j]!;
        if (Math.abs(a.y - b.y) < EYE_DY * W && Math.abs(a.w - b.w) < EYE_DW * W && Math.abs(a.x - b.x) > 3 * a.w) pairs.push([a, b]);
      }
    }
    return pairs;
  };

  // 颜色量化到 24 级，拍成一个整数
  const q8 = new Int32Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const [r, g, bch] = px(i);
    q8[i] = Math.floor(r / 24) * 65536 + Math.floor(g / 24) * 256 + Math.floor(bch / 24);
  }
  /** 每格中间 60% 的像素（每 3 个取 1 个）跟这格主色一致的比例，全图平均 */
  const purity = (pp: number, ax: number, ay: number): number => {
    let tot = 0, n = 0;
    const rows = Math.trunc(Math.floor((H - ay) / pp)), cols = Math.trunc(Math.floor((W - ax) / pp));
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const y0 = Math.trunc(ay + (j + 0.2) * pp), x0 = Math.trunc(ax + (i + 0.2) * pp);
        const y1 = Math.trunc(ay + (j + 0.8) * pp), x1 = Math.trunc(ax + (i + 0.8) * pp);
        const counts = new Map<number, number>();
        let size = 0;
        for (let y = y0; y < y1; y += 3) {
          for (let x = x0; x < x1; x += 3) {
            const key = q8[y * W + x]!;
            counts.set(key, (counts.get(key) ?? 0) + 1);
            size++;
          }
        }
        if (!size) continue;
        tot += Math.max(...counts.values()) / size;
        n++;
      }
    }
    return tot / n;
  };
  /** 从一对眼睛估格子边长和相位，再按格子纯度微调（原型 convert.py 的做法）。 */
  const refine = (pair: [Blob, Blob]): { score: number; p: number; ox: number; oy: number } => {
    const [a, b] = pair;
    const p0 = (a.w + b.w + a.h + b.h) / 8;
    const ox0 = a.x % p0, oy0 = a.y % p0;
    let best: { score: number; p: number; ox: number; oy: number } = { score: purity(p0, ox0, oy0), p: p0, ox: ox0, oy: oy0 };
    for (let i = 0; ; i++) {
      const pp = p0 * 0.85 + i * p0 * 0.01;
      if (pp >= p0 * 1.2) break;
      for (const fx of [0, 0.5]) {
        const ax = ((a.x - fx * pp) % pp + pp) % pp, ay = ((a.y - fx * pp) % pp + pp) % pp;
        const score = purity(pp, ax, ay);
        if (score > best.score) best = { score, p: pp, ox: ax, oy: ay };
      }
    }
    return best;
  };
  // 深色眼睛和浅色眼睛（熊猫那种）的候选都量一遍格子，谁量出来的格子最整齐就信谁：
  // 眼睛是真的落在格子上的，别的地方（嘴、鼻子的暗块）凑成的一对量出来的格子是歪的
  interface Candidate { pair: [Blob, Blob]; light: boolean; score: number; p: number; ox: number; oy: number }
  const candidates: Candidate[] = [];
  for (const [mask, isLight] of [[dark, false], [light, true]] as const) {
    for (const pair of pairsOf(mask)) {
      const refined = refine(pair);
      candidates.push({ pair, light: isLight, ...refined });
    }
  }
  if (!candidates.length) throw new NormalizeError(t("找不到一对方眼睛：图里没有同一行、大小相近的一对 2×2 深色（或浅色）方块，可能不是按像素网格画的"));
  // 眼睛在脸的上半部：先取最靠上的一行候选（同一行：上沿相差不到一只眼睛的高度），
  // 再在它们里挑格子量得最整齐的；同分时深色眼睛优先。嘴、鼻子的暗块凑成的一对在下面，量出来的格子也歪
  const top = Math.min(...candidates.map((c) => c.pair[0].y));
  const sameRow = candidates.filter((c) => c.pair[0].y - top < EYE_DY * W);
  sameRow.sort((x, y) => y.score - x.score || Number(x.light) - Number(y.light) || x.pair[0].x - y.pair[0].x);
  return { bgm, candidates: sameRow.map(({ pair, light, score, p, ox, oy }) => ({ blobs: pair, light, score, pitch: p, ox, oy })) };
}

/**
 * 把一张生图规整成像素系列的角色数据。步骤同 convert.py：
 * 1. 量格子（estimatePixelGrid）；2. 逐格取主色，裁到主体外框；3. 颜色聚类，最暗的一类当描边 k；
 * 4. 眼睛标成 e，清掉眼睛旁的描边残留，眼睛落在描边色的眼罩上就把眼罩换成单独的色键。
 */
/**
 * 透明的地方铺上背景色：有的图像接口不按要求涂品红，直接给透明背景，
 * 透明像素的 RGB 多半是黑的，不铺就会被当成描边，整张图都成了主体。
 */
export function flattenOnto(raster: Raster, background: [number, number, number]): Raster {
  const data = new Uint8Array(raster.data);
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]! / 255;
    if (a === 1) continue;
    for (let c = 0; c < 3; c++) data[i + c] = Math.round(data[i + c]! * a + background[c]! * (1 - a));
    data[i + 3] = 255;
  }
  return { ...raster, data };
}

export function normalizePixel(raster: Raster, size: number, background: [number, number, number]): { kind: "pixel"; result: PixelAvatarResult; report: NormalizeReport } {
  raster = flattenOnto(raster, background);
  const { width: W, height: H, data } = raster;
  const px = (i: number): [number, number, number] => [data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!];
  const { bgm, candidates } = estimatePixelGrid(raster, background);
  if (!candidates.length) throw new NormalizeError(t("找不到一对方眼睛：图里没有同一行、大小相近的一对 2×2 深色（或浅色）方块，可能不是按像素网格画的"));
  const { blobs: pair, light: lightEyes, pitch: p, ox, oy } = candidates[0]!;
  const cols = Math.trunc(Math.floor((W - ox) / p)), rows = Math.trunc(Math.floor((H - oy) / p));

  const cells: [number, number, number][][] = Array.from({ length: rows }, () => Array.from({ length: cols }, () => [0, 0, 0]));
  const bg: boolean[][] = Array.from({ length: rows }, () => Array<boolean>(cols).fill(false));
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const y0 = Math.trunc(oy + (j + 0.3) * p), x0 = Math.trunc(ox + (i + 0.3) * p);
      const y1 = Math.trunc(oy + (j + 0.7) * p), x1 = Math.trunc(ox + (i + 0.7) * p);
      let bgCount = 0, total = 0;
      const samples: [number, number, number][] = [];
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          total++;
          if (bgm[y * W + x]) bgCount++;
          else samples.push(px(y * W + x));
        }
      }
      if (bgCount / Math.max(1, total) > 0.5) {
        bg[j]![i] = true;
        continue;
      }
      // 量化到 20 级取主色，再取落在主色那一格里的像素的平均
      const counts = new Map<string, { key: [number, number, number]; n: number }>();
      for (const s of samples) {
        const q: [number, number, number] = [Math.floor(s[0] / 20), Math.floor(s[1] / 20), Math.floor(s[2] / 20)];
        const key = q.join(",");
        const entry = counts.get(key);
        if (entry) entry.n++;
        else counts.set(key, { key: q, n: 1 });
      }
      let dominant: { key: [number, number, number]; n: number } | undefined;
      for (const entry of counts.values()) if (!dominant || entry.n > dominant.n) dominant = entry;
      if (!dominant) {
        bg[j]![i] = true;
        continue;
      }
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (const s of samples) {
        if (Math.floor(s[0] / 20) === dominant.key[0] && Math.floor(s[1] / 20) === dominant.key[1] && Math.floor(s[2] / 20) === dominant.key[2]) {
          sr += s[0]; sg += s[1]; sb += s[2]; n++;
        }
      }
      cells[j]![i] = [Math.trunc(sr / n), Math.trunc(sg / n), Math.trunc(sb / n)];
    }
  }

  // 裁到主体外框
  let xs0 = cols, xs1 = -1, ys0 = rows, ys1 = -1;
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) if (!bg[j]![i]) { xs0 = Math.min(xs0, i); xs1 = Math.max(xs1, i); ys0 = Math.min(ys0, j); ys1 = Math.max(ys1, j); }
  if (xs1 < 0) throw new NormalizeError(t("规整失败：去掉背景后图里什么都没剩"));
  const w = xs1 - xs0 + 1, h = ys1 - ys0 + 1;
  if (h > size || w > size) throw new NormalizeError(t("规整后的网格 {w}×{h} 超过了 {size}×{size}：格子量错了，或者主体画得太满", { w, h, size }));
  // 主体有没有贴到图片边缘（贴边就是被裁掉了）：看图片四周一圈像素有没有不是背景的
  const touchesEdge = (() => {
    for (let x = 0; x < W; x++) if (!bgm[x] || !bgm[(H - 1) * W + x]) return true;
    for (let y = 0; y < H; y++) if (!bgm[y * W] || !bgm[y * W + W - 1]) return true;
    return false;
  })();

  // 颜色聚类：差值（三通道绝对值之和）小于 70 的归一类，代表色取第一次见到的
  interface Cluster { rep: [number, number, number]; all: [number, number, number][] }
  const pal: Cluster[] = [];
  for (let j = ys0; j <= ys1; j++) {
    for (let i = xs0; i <= xs1; i++) {
      if (bg[j]![i]) continue;
      const c = cells[j]![i]!;
      const hit = pal.find((e) => Math.abs(e.rep[0] - c[0]) + Math.abs(e.rep[1] - c[1]) + Math.abs(e.rep[2] - c[2]) < 70);
      if (hit) hit.all.push(c);
      else pal.push({ rep: c, all: [c] });
    }
  }
  // 超过上限就把最小的一类并进离它最近的那类，直到够装
  while (pal.length > MAX_COLORS) {
    let smallest = 0;
    for (let k = 1; k < pal.length; k++) if (pal[k]!.all.length < pal[smallest]!.all.length) smallest = k;
    const [removed] = pal.splice(smallest, 1);
    let nearest = 0, best = Infinity;
    for (let k = 0; k < pal.length; k++) {
      const d = Math.abs(pal[k]!.rep[0] - removed!.rep[0]) + Math.abs(pal[k]!.rep[1] - removed!.rep[1]) + Math.abs(pal[k]!.rep[2] - removed!.rep[2]);
      if (d < best) { best = d; nearest = k; }
    }
    pal[nearest]!.all.push(...removed!.all);
  }
  const means = pal.map((e) => {
    const n = e.all.length;
    return e.all.reduce((acc, c) => [acc[0] + c[0], acc[1] + c[1], acc[2] + c[2]], [0, 0, 0]).map((v) => Math.trunc(v / n)) as [number, number, number];
  });
  const order = means.map((m, idx) => ({ m, idx })).sort((x, y) => (x.m[0] + x.m[1] + x.m[2]) - (y.m[0] + y.m[1] + y.m[2]));
  const hexs = order.map(({ m }) => `#${[...m].map((v) => v.toString(16).padStart(2, "0")).join("")}` as string);
  const meanOf = (k: number) => order[k]!.m;
  const KEYS = "abcdfghijmnopqrstuvwxyz";
  const keys = ["k", ...[...KEYS].slice(0, hexs.length - 1)];
  const lut0 = new Map(keys.map((k, idx) => [k, hexs[idx]!]));

  const grid: string[][] = Array.from({ length: size }, () => Array<string>(size).fill("."));
  const ty = Math.trunc((size - h) / 2), tx = Math.trunc((size - w) / 2);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (bg[ys0 + j]![xs0 + i]) continue;
      const c = cells[ys0 + j]![xs0 + i]!;
      let idx = 0, best = Infinity;
      for (let k = 0; k < means.length; k++) {
        const m = meanOf(k);
        const d = Math.abs(m[0] - c[0]) + Math.abs(m[1] - c[1]) + Math.abs(m[2] - c[2]);
        if (d < best) { best = d; idx = k; }
      }
      grid[ty + j]![tx + i] = keys[idx]!;
    }
  }

  // 眼睛：那对眼睛所在的格子标成 e
  let eyebg: string | undefined, eyecolor: string | undefined;
  let eyes = 0;
  const at = (x: number, y: number) => grid[y]?.[x] ?? ".";
  for (const blob of pair) {
    const ci = pyRound((blob.x - ox) / p) - xs0 + tx, cj = pyRound((blob.y - oy) / p) - ys0 + ty;
    const cellk = at(ci, cj);
    if (lightEyes) eyecolor = lut0.get(cellk);
    const pts = [[ci, cj], [ci + 1, cj], [ci, cj + 1], [ci + 1, cj + 1]] as const;
    const counts = new Map<string, number>();
    for (const [x, y] of pts) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = x + dx, ny = y + dy;
      if (pts.some(([px_, py_]) => px_ === nx && py_ === ny)) continue;
      const ch = at(nx, ny);
      counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    let best: string | undefined, bestN = -1;
    for (const [ch, n] of counts) if (n > bestN) { bestN = n; best = ch; }
    for (const [x, y] of pts) if (grid[y]?.[x] !== undefined) grid[y]![x] = "e";
    eyes++;
    eyebg = best;
  }
  if (!eyebg) throw new NormalizeError(t("规整失败：眼睛周围没有别的格子"));

  // 生成的眼睛常比 2×2 大一点，规整后眼睛旁边会剩几格描边色：眼睛 3×3 邻域里、和眼睛连着的描边色格子改回眼睛底色
  if (eyebg !== "k") {
    const eyecells: [number, number][] = [];
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (grid[y]![x] === "e") eyecells.push([x, y]);
    for (const [x, y] of eyecells) {
      for (const dx of [-1, 0, 1]) {
        for (const dy of [-1, 0, 1]) {
          const nx = x + dx, ny = y + dy;
          if (at(nx, ny) !== "k" || (dx !== 0 && dy !== 0)) continue;
          const around = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([a_, b_]) => at(nx + a_!, ny + b_!));
          const first = around.filter((c) => c === "k" || c === ".").length <= 2 && around.includes(eyebg);
          const second = around.includes("e") && around.filter((c) => c === eyebg).length >= 1;
          if (first || second) grid[ny]![nx] = eyebg;
        }
      }
    }
    // 眼睛斜角上孤立的描边色小点（四邻都是眼睛或底色）
    for (const [x, y] of eyecells) {
      for (const dx of [-1, 1]) {
        for (const dy of [-1, 1]) {
          const nx = x + dx, ny = y + dy;
          if (at(nx, ny) !== "k") continue;
          if ([[1, 0], [-1, 0], [0, 1], [0, -1]].every(([a_, b_]) => ["e", eyebg].includes(at(nx + a_!, ny + b_!)))) grid[ny]![nx] = eyebg;
        }
      }
    }
  }

  let ink = hexs[0]!;
  if (eyebg === "k") {
    // 眼睛在描边色的眼罩上（熊猫）：把眼罩那一片换成单独的色键
    const newk = keys.includes("p") ? "z" : "p";
    for (const blob of pair) {
      const ci = pyRound((blob.x - ox) / p) - xs0 + tx, cj = pyRound((blob.y - oy) / p) - ys0 + ty;
      const stack: [number, number][] = [[ci - 1, cj]];
      const seen = new Set<string>();
      while (stack.length) {
        const [x, y] = stack.pop()!;
        const key = `${x},${y}`;
        if (seen.has(key) || x < 0 || y < 0 || x >= size || y >= size) continue;
        const ch = at(x, y);
        if (ch !== "k" && ch !== "e") continue;
        seen.add(key);
        if (ch === "k") grid[y]![x] = newk;
        stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
      }
    }
    keys.push(newk);
    hexs.push(hexs[0]!);
    eyebg = newk;
  }

  const pal2: Record<string, string> = {};
  for (let k = 1; k < hexs.length; k++) pal2[keys[k]!] = hexs[k]!;
  return {
    kind: "pixel",
    result: { kind: "pixel", art: grid.map((r) => r.join("")), pal: pal2, eyeBg: eyebg, ...(eyecolor ? { eyeColor: eyecolor } : {}), ink },
    report: { pitch: Math.round(p * 10) / 10, grid: [w, h], lightEyes, touchesEdge },
  };
}

/** 图片系列：主体外框的最长边占圆直径的这么多，和内置的图片系列看着一样大。 */
export const IMAGE_SUBJECT_FILL = 0.86;
/** 圆里的底色：和内置的扁平插画、黏土玩偶一样是米白，深浅两种界面下都立得住。 */
export const IMAGE_CIRCLE_BG: [number, number, number] = [245, 242, 236];

/**
 * 图片系列：去掉纯色背景（按四角的多数色定），按主体外框居中缩放进 256×256 的圆，圆外透明、圆内铺米白。
 */
export function normalizeImage(raster: Raster, size = 256, background?: [number, number, number]): { kind: "image"; raster: Raster; report: NormalizeReport } {
  if (background) raster = flattenOnto(raster, background);
  const { width: W, height: H, data } = raster;
  let bg: [number, number, number] | undefined = background;
  // 背景色：模板要求的颜色（品红）在图片四角占多数才信它，否则按四角的多数色定（模型没按要求画背景时也能规整）
  const counts = new Map<string, { rgb: [number, number, number]; n: number }>();
  const samples: [number, number, number][] = [];
  const sample = (x: number, y: number) => {
    const i = (y * W + x) * 4;
    samples.push([data[i]!, data[i + 1]!, data[i + 2]!]);
  };
  for (let x = 0; x < W; x += 3) { sample(x, 0); sample(x, H - 1); }
  for (let y = 0; y < H; y += 3) { sample(0, y); sample(W - 1, y); }
  const near = (rgb: [number, number, number], other: [number, number, number]) => Math.abs(rgb[0] - other[0]) + Math.abs(rgb[1] - other[1]) + Math.abs(rgb[2] - other[2]) < 90;
  const wanted = bg;
  if (!wanted || !samples.length || samples.filter((rgb) => near(rgb, wanted)).length < samples.length / 2) {
    for (const rgb of samples) {
      const key = rgb.map((v) => Math.floor(v / 8)).join(",");
      const entry = counts.get(key);
      if (entry) entry.n++;
      else counts.set(key, { rgb, n: 1 });
    }
    let dominant: { rgb: [number, number, number]; n: number } | undefined;
    for (const entry of counts.values()) if (!dominant || entry.n > dominant.n) dominant = entry;
    if (!dominant) throw new NormalizeError(t("规整失败：图片是空的"));
    bg = dominant.rgb;
  }
  const isBg = (i: number) => Math.abs(data[i * 4]! - bg![0]) + Math.abs(data[i * 4 + 1]! - bg![1]) + Math.abs(data[i * 4 + 2]! - bg![2]) < 90;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!isBg(y * W + x)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (x1 < 0) throw new NormalizeError(t("规整失败：去掉背景后图里什么都没剩"));
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  const touchesEdge = x0 === 0 || y0 === 0 || x1 === W - 1 || y1 === H - 1;
  const scale = (size * IMAGE_SUBJECT_FILL) / Math.max(bw, bh);
  const outW = Math.round(bw * scale), outH = Math.round(bh * scale);
  const left = Math.round((size - outW) / 2), top = Math.round((size - outH) / 2);
  const out = new Uint8Array(size * size * 4);
  const center = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - center, dy = y + 0.5 - center;
      if (dx * dx + dy * dy > center * center) continue; // 圆外透明
      const o = (y * size + x) * 4;
      out[o] = IMAGE_CIRCLE_BG[0]; out[o + 1] = IMAGE_CIRCLE_BG[1]; out[o + 2] = IMAGE_CIRCLE_BG[2]; out[o + 3] = 255;
    }
  }
  // 最近邻采样：和背景一个颜色的像素不画（露出圆里的米白）
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const sx = x0 + (x + 0.5) / scale, sy = y0 + (y + 0.5) / scale;
      const i = (Math.min(H - 1, Math.trunc(sy)) * W + Math.min(W - 1, Math.trunc(sx))) * 4;
      if (isBg(Math.trunc(sy) * W + Math.trunc(sx))) continue;
      const tx = left + x, ty = top + y;
      if (tx < 0 || ty < 0 || tx >= size || ty >= size) continue;
      const o = (ty * size + tx) * 4;
      out[o] = data[i]!; out[o + 1] = data[i + 1]!; out[o + 2] = data[i + 2]!; out[o + 3] = 255;
    }
  }
  return { kind: "image", raster: { width: size, height: size, data: out }, report: { pitch: 0, grid: [bw, bh], lightEyes: false, touchesEdge } };
}
