// 把生图规整出来的像素动物（.scratch/v2/ref/avatar-gen/pixel16/*.json）生成
// shared/avatar-animals-pixel.ts。json 是 convert.py 的输出，这里只做搬运：
// 改画法请改 json 或重跑 convert.py，然后 `node scripts/gen-pixel-animals.mjs`。
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = ".scratch/v2/ref/avatar-gen/pixel16";
const ids = readdirSync(dir)
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.replace(/\.json$/, ""))
  .sort();

const lines = [
  "// 生图规整出来的像素动物网格：由 scripts/gen-pixel-animals.mjs 从",
  "// .scratch/v2/ref/avatar-gen/pixel16/*.json 生成，不要手改。",
  "export interface PixelAnimalArt {",
  "  pal: Record<string, string>;",
  "  eyeBg: string;",
  "  eyeColor?: string;",
  "  art: string[];",
  "}",
  "",
  "export const ANIMAL_PIXEL_ART: Record<string, PixelAnimalArt> = {",
];

for (const id of ids) {
  const data = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8"));
  lines.push(`  ${id}: {`);
  lines.push(`    pal: ${JSON.stringify(data.pal)},`);
  lines.push(`    eyeBg: ${JSON.stringify(data.eyeBg)},`);
  if (data.eyeColor) lines.push(`    eyeColor: ${JSON.stringify(data.eyeColor)},`);
  lines.push("    art: [");
  for (const row of data.art) lines.push(`      ${JSON.stringify(row)},`);
  lines.push("    ],");
  lines.push("  },");
}

lines.push("};", "");
writeFileSync("shared/avatar-animals-pixel.ts", lines.join("\n"));
console.log(`wrote ${ids.length} animals to shared/avatar-animals-pixel.ts`);
