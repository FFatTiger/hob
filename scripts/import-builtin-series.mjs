// 把一套用「沿用动物」设计完的系列收进仓库，成为自带系列（给总指挥用）。
// 用法：
//   node scripts/import-builtin-series.mjs <HOB_HOME>/avatars/<系列目录> <新的系列 id> [英文名] [画风 id]
//   例：node scripts/import-builtin-series.mjs ~/.hob/avatars/user-abc123 animals-wool "Wool felt" clay
// 画风 id 是画风库（shared/avatar-styles.ts）里的一种，写进收进来的系列定义；不给就不写，界面上画风一栏用系列自己的名字。
// 输入是数据目录里那套系列的目录（series.json + 图片），脚本不读线上数据目录，用哪个目录由调用的人定。
// 做的事：
//   - 像素系列：角色网格写进 shared/avatar-<系列 id>-pixel.ts（和 avatar-animals-pixel.ts 一样的格式）
//   - 插画系列：图片拷成 webp 放进 web/public/avatars/<系列 id>/<角色 id>.webp
//   - 系列定义（名字、类型、画风、生成模板、角色表）加进 shared/avatar-builtin-extra.ts，BUILTIN_AVATAR_SERIES 会带上它
// 角色表里有的角色没画完就不收，报出是哪几个。写之前先过一遍系列格式校验；写完跑 npm run typecheck。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { castById } from "../shared/avatar-cast.ts";
import { validateAvatarSeries } from "../shared/avatar-series.ts";
import { AVATAR_STYLES, avatarStyleById } from "../shared/avatar-styles.ts";
import { decodeImage, encodeWebp } from "../server/src/avatar-normalize.ts";

const BUILTIN_IDS = ["flame", "animals-flat", "animals-clay", "animals-pixel"];
const SLUG = /^[a-z0-9-]+$/;
const PLACEHOLDER = "__CHARACTERS__";

function fail(message) {
  console.error(message);
  process.exit(1);
}

const [dirArg, idArg, nameEnArg, styleArg] = process.argv.slice(2);
if (!dirArg || !idArg) {
  console.error("用法：node scripts/import-builtin-series.mjs <系列目录> <新的系列 id> [英文名] [画风 id]");
  process.exit(2);
}
if (!SLUG.test(idArg) || BUILTIN_IDS.includes(idArg)) fail(`系列 id「${idArg}」无效：要小写字母、数字、连字符，且不和已有的自带系列重复。`);
if (styleArg && !avatarStyleById(styleArg)) fail(`画风「${styleArg}」不认识：可选 ${AVATAR_STYLES.map((style) => style.id).join("、")}。`);
const dir = resolve(dirArg);
const seriesFile = join(dir, "series.json");
if (!existsSync(seriesFile)) fail(`找不到 ${seriesFile}：第一个参数要是 HOB_HOME/avatars/<系列目录>。`);
const raw = JSON.parse(readFileSync(seriesFile, "utf8"));
const cast = castById(raw.cast);
if (!cast) fail("这套系列没有写角色表（cast），不是用「沿用动物」做出来的，收不进自带系列。");
if (raw.hob !== cast.hob) fail(`这套系列的主助手角色是「${raw.hob}」，角色表里是「${cast.hob}」：不一致，收不进来。`);
if (raw.kind !== "pixel" && raw.kind !== "image") fail(`类型「${raw.kind}」不是像素 / 插画系列。`);
if (raw.design?.status !== "ready") console.warn(`注意：这套系列还在设计中（${raw.design?.status ?? "没有 design 段"}），但角色表里的角色都画好了，照样收。`);

// 角色表里的角色都画完了才收
const drawn = new Map((raw.characters ?? []).map((character) => [character.id, character]));
const missing = cast.characters.filter((character) => !drawn.has(character.id)).map((character) => character.name);
if (missing.length) fail(`有 ${missing.length} 个角色没画完，不收：${missing.join("、")}。画完（或重画通过）再来。`);

const id = idArg;
const upper = id.toUpperCase().replace(/-/g, "_");
const artConst = `${upper}_PIXEL_ART`;
const castConst = `${cast.id.toUpperCase().replace(/-/g, "_")}_CAST`;
if (castConst !== "ANIMALS_CAST") fail(`脚本目前只认角色表 animals（收到 ${cast.id}）。`);
const extraFile = join("shared", "avatar-builtin-extra.ts");
let extra = readFileSync(extraFile, "utf8");
if (extra.includes(`"id": "${id}"`)) fail(`shared/avatar-builtin-extra.ts 里已经有「${id}」了：要换一套先删掉它那一项再重跑。`);

/** 系列定义：角色按角色表拼，像素的网格在数据文件里，插画的图按角色 id 命名。 */
const definition = {
  id,
  name: raw.name,
  ...(nameEnArg ? { nameEn: nameEnArg } : {}),
  kind: raw.kind,
  hob: cast.hob,
  supportsProps: false,
  cast: cast.id,
  ...(styleArg ? { style: styleArg } : {}),
  generation: {
    style: raw.generation?.style,
    prompt: raw.generation?.prompt,
    // 以后给映射不上的助手生成时要 2～3 张参考图：设计时只带了 Hob 一张，就按角色表顺序补齐
    refs: [...new Set([...(raw.generation?.refs ?? []), ...cast.characters.map((c) => c.id)])].filter((ref) => drawn.has(ref)).slice(0, 3),
    background: raw.generation?.background,
    subjectClass: cast.name,
  },
  ...(raw.kind === "pixel" ? { size: raw.size, ink: raw.ink, colorSlots: {} } : {}),
};
const castCharacter = (character) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, defaultColor: character.defaultColor });
const art = {};
const images = [];
if (raw.kind === "pixel") {
  for (const character of cast.characters) {
    const source = drawn.get(character.id);
    art[character.id] = { pal: source.pal, eyeBg: source.eyeBg, ...(source.eyeColor ? { eyeColor: source.eyeColor } : {}), art: source.art };
  }
} else {
  for (const character of cast.characters) images.push({ id: character.id, src: drawn.get(character.id).src });
}

// 写之前先过格式校验：拼出来的要和 shared/avatar-series.ts 里拼的一模一样
const candidate = {
  ...definition,
  characters: raw.kind === "pixel"
    ? cast.characters.map((character) => ({ ...castCharacter(character), ...art[character.id] }))
    : cast.characters.map((character) => ({ ...castCharacter(character), src: `/avatars/${id}/${character.id}.webp` })),
};
const result = validateAvatarSeries(candidate);
if (!result.ok) fail(`拼出来的系列过不了格式校验，没写任何文件：\n  ${result.errors.join("\n  ")}`);

if (raw.kind === "pixel") {
  const lines = [
    `// 「${raw.name}」的像素角色网格：由 scripts/import-builtin-series.mjs 从一套用「沿用${cast.name}」设计完的系列收进来，不要手改。`,
    'import type { PixelAnimalArt } from "./avatar-animals-pixel.ts";',
    "",
    `export const ${artConst}: Record<string, PixelAnimalArt> = {`,
  ];
  for (const character of cast.characters) {
    const entry = art[character.id];
    lines.push(`  ${character.id}: {`);
    lines.push(`    pal: ${JSON.stringify(entry.pal)},`);
    lines.push(`    eyeBg: ${JSON.stringify(entry.eyeBg)},`);
    if (entry.eyeColor) lines.push(`    eyeColor: ${JSON.stringify(entry.eyeColor)},`);
    lines.push("    art: [");
    for (const row of entry.art) lines.push(`      ${JSON.stringify(row)},`);
    lines.push("    ],");
    lines.push("  },");
  }
  lines.push("};", "");
  writeFileSync(join("shared", `avatar-${id}-pixel.ts`), lines.join("\n"));
  console.log(`写了 shared/avatar-${id}-pixel.ts（${cast.characters.length} 个角色的网格）`);
} else {
  // 插画：图片拷成 webp（本来就是 webp 的直接拷，png / jpg 转一下）
  const target = join("web", "public", "avatars", id);
  mkdirSync(target, { recursive: true });
  for (const image of images) {
    const source = join(dir, basename(image.src));
    if (!existsSync(source)) fail(`找不到 ${source}：${image.id} 的图不在系列目录里。avatar-builtin-extra.ts 没写，已拷到 web/public/avatars/${id}/ 的图删掉重跑。`);
    const ext = basename(source).split(".").pop().toLowerCase();
    const out = join(target, `${image.id}.webp`);
    if (ext === "webp") copyFileSync(source, out);
    else writeFileSync(out, await encodeWebp(await decodeImage(new Uint8Array(readFileSync(source)))));
  }
  console.log(`拷了 ${images.length} 张图到 web/public/avatars/${id}/`);
}

// 系列定义进 shared/avatar-builtin-extra.ts：import 加在标记后，数组项加在另一个标记后
const imports = [
  ...(extra.includes(`import { ${castConst} } from "./avatar-cast.ts";`) ? [] : [`import { ${castConst} } from "./avatar-cast.ts";`]),
  ...(raw.kind === "pixel" ? [`import { ${artConst} } from "./avatar-${id}-pixel.ts";`] : []),
].map((line) => `${line}\n`).join("");
extra = extra.replace("// @@imports\n", `// @@imports\n${imports}`);
const charactersExpr = raw.kind === "pixel"
  ? `${castConst}.characters.map((character) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, defaultColor: character.defaultColor, ...${artConst}[character.id] }))`
  : `${castConst}.characters.map((character) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, defaultColor: character.defaultColor, src: \`/avatars/${id}/\${character.id}.webp\` }))`;
// 数组里的一项：字段按 JSON 写（比数组项多缩进两格），characters 那一行换成按角色表拼的表达式
const fields = JSON.stringify({ ...definition, characters: PLACEHOLDER }, null, 2)
  .replace(`"characters": "${PLACEHOLDER}"`, `characters: ${charactersExpr},`)
  .slice(2, -2)
  .split("\n")
  .map((line) => (line ? `  ${line}` : line))
  .join("\n");
extra = extra.replace("  // @@series\n", `  // @@series\n  {\n${fields}\n  },\n`);
writeFileSync(extraFile, extra);
console.log(`系列定义加进了 shared/avatar-builtin-extra.ts：${id}「${raw.name}」（${cast.name} · ${cast.characters.length} 个）`);
console.log("接着跑 npm run typecheck，再启动看 设置 → 外观 的画廊。");
