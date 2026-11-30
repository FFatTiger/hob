// 把一套设计完的头像系列收进仓库，成为自带系列（给总指挥用）。认两种系列：
//   - 用「沿用动物」做的（series.json 里写着 cast: "animals"）：角色就是动物角色表里的 16 个。
//   - 按常见职责位（shared/avatar-cast.ts 的 DUTY_SLOTS）设计的：画好的图带 face，face 是职责位对应的预设头像 id
//     （主助手那一个是 hob）。收进来时按职责位拼一张新的角色表，写成 shared/avatar-cast.ts 里的常量。
// 用法：
//   node scripts/import-builtin-series.mjs <HOB_HOME>/avatars/<系列目录> <新的系列 id> [英文名] [画风 id]
//   例：node scripts/import-builtin-series.mjs ~/.hob/avatars/user-abc123 animals-wool "Wool felt" clay
// 画风 id 是画风库（shared/avatar-styles.ts）里的一种，写进收进来的系列定义；不给就不写，界面上画风一栏用系列自己的名字。
// 输入是数据目录里那套系列的目录（series.json + 图片），脚本不读线上数据目录，用哪个目录由调用的人定。
// 做的事：
//   - 像素系列：角色网格写进 shared/avatar-<系列 id>-pixel.ts（和 avatar-animals-pixel.ts 一样的格式）
//   - 插画系列：图片拷成 webp 放进 web/public/avatars/<系列 id>/<角色 id>.webp
//   - 按职责位设计的系列：新角色表写进 shared/avatar-cast.ts，角色的关键词、默认颜色取职责位的
//   - 按职责位设计的系列：设计数据里的世界描述、画风、同一个角色、基准、标志物开关写进 castDesign，
//   - 沿用动物角色表的系列：也写一份 castDesign（一群不同的动物，按职责挑一种；基准是狮子）
//     映射不上的助手走新流程（先选角，再带着基准画）
//   - 系列定义（名字、类型、画风、生成模板、给新助手画头像的设计、角色表）加进 shared/avatar-builtin-extra.ts，BUILTIN_AVATAR_SERIES 会带上它
// 角色（职责位）没画完就不收，报出是哪几个。写之前先过一遍系列格式校验；写完跑 npm run typecheck。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { castById, DUTY_SLOTS } from "../shared/avatar-cast.ts";
import { isSameCharacter } from "../shared/avatar-roles.ts";
import { BUILTIN_AVATAR_SERIES, animalsCastDesign, validateAvatarSeries } from "../shared/avatar-series.ts";
import { AVATAR_STYLES, avatarStyleById } from "../shared/avatar-styles.ts";
import { seriesTemplatePrompt } from "../server/src/avatar-prompt.ts";
import { decodeImage, encodeWebp } from "../server/src/avatar-normalize.ts";

const BUILTIN_IDS = BUILTIN_AVATAR_SERIES.map((series) => series.id);
const SLUG = /^[a-z0-9-]+$/;
const PLACEHOLDER = "__CHARACTERS__";
/** 主助手在内置数据里的 id 固定是 hob：职责位 main 对应的那个助手就是它。 */
const PRIMARY_ASSISTANT_ID = "hob";
/** 新角色表插在 shared/avatar-cast.ts 的这两个标记处（新的写在标记上面）。 */
const CASTS_MARKER = "\n// @@casts\n";
const MORE_CASTS_MARKER = "  // @@more-casts\n";

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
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
const raw = readJson(seriesFile);
if (raw.kind !== "pixel" && raw.kind !== "image") fail(`类型「${raw.kind}」不是像素 / 插画系列。`);
if (raw.design?.status !== "ready") console.warn(`注意：这套系列还在设计中（${raw.design?.status ?? "没有 design 段"}），但角色都画好了，照样收。`);

// 自己设计的系列：画好的图一个 `gen-*.json` 一个，带 face（设计时那个头像的 id）和写主体那一步定的外观
const generated = (existsSync(dir) ? readdirSync(dir) : [])
  .filter((file) => /^gen-[a-z0-9]+\.json$/.test(file))
  .map((file) => readJson(join(dir, file)))
  .filter((entry) => entry && typeof entry.id === "string" && typeof entry.face === "string" && entry.character && typeof entry.character.name === "string");

const cast = castById(raw.cast);
const slotIds = new Set(DUTY_SLOTS.map((slot) => slot.id));
// 按职责位设计：选角表和画好的图都按职责位对应的头像
const dutyFaces = new Set(DUTY_SLOTS.map((slot) => slot.face));
const roleFaces = (raw.design?.roles ?? []).map((role) => role.face);
const dutyMode = !cast
  && roleFaces.length > 1
  && roleFaces.every((face) => dutyFaces.has(face))
  && generated.every((entry) => dutyFaces.has(entry.face));
if (!cast && !dutyMode) {
  fail("这套系列没有写角色表（cast），图也不是按常见职责位（选角表 16 行、face 是职责位对应的头像）设计的，收不进自带系列：要用「沿用动物」或按常见职责位设计。");
}

const id = idArg;
const upper = id.toUpperCase().replace(/-/g, "_");
const artConst = `${upper}_PIXEL_ART`;

/** 收进来的角色表：id、哪个是主助手、角色（和「动物」角色表同一种形状）和每个角色的画。 */
let castId;
let castHob;
let castName;
let characters;
/** 角色 id → 画：像素的网格，或插画的图（生成角色里那张） */
const drawing = new Map();
let generation;
/** 给新助手画头像用的设计（自带 / 插件装的系列走新流程时用）；沿用角色表那条路没有 */
let castDesign;
let newCast;

if (cast) {
  // 沿用角色表（目前只有「动物」）：角色就是角色表里的 16 个，主助手的角色要和角色表一致
  if (raw.hob !== cast.hob) fail(`这套系列的主助手角色是「${raw.hob}」，角色表里是「${cast.hob}」：不一致，收不进来。`);
  const drawn = new Map((raw.characters ?? []).map((character) => [character.id, character]));
  const missing = cast.characters.filter((character) => !drawn.has(character.id)).map((character) => character.name);
  if (missing.length) fail(`有 ${missing.length} 个角色没画完，不收：${missing.join("、")}。画完（或重画通过）再来。`);
  castId = cast.id;
  castHob = cast.hob;
  castName = cast.name;
  characters = cast.characters.map((character, index) => ({ ...character, face: DUTY_SLOTS[index]?.face }));
  for (const character of characters) drawing.set(character.id, drawn.get(character.id));
  // 给新助手画头像的输入（映射不上的助手走新流程）：一群不同的动物，按职责挑一种；基准是主助手的狮子；带标志物
  const library = avatarStyleById(styleArg) ?? avatarStyleById(raw.design?.style);
  const styleSentence = library?.prompt || raw.design?.styleText?.trim() || raw.castDesign?.style?.trim() || "";
  if (styleSentence) castDesign = animalsCastDesign(styleSentence);
  generation = {
    style: raw.generation?.style,
    prompt: raw.generation?.prompt,
    // 以后给映射不上的助手生成时要 2～3 张参考图：设计时只带了 Hob 一张，就按角色表顺序补齐
    refs: [...new Set([...(raw.generation?.refs ?? []), ...characters.map((character) => character.id)])].filter((ref) => drawn.has(ref)).slice(0, 3),
    background: raw.generation?.background,
    subjectClass: cast.name,
  };
} else {
  // 按常见职责位设计的系列：一个职责位一个角色，名字和外观是设计时定的，关键词和默认颜色取职责位
  const roles = raw.design?.roles ?? [];
  const rows = [];
  const missing = [];
  for (const slot of DUTY_SLOTS) {
    const entry = generated.find((candidate) => candidate.face === slot.face);
    const role = entry ? roles.find((row) => row.face === entry.face) : undefined;
    const subject = typeof role?.subject === "string" ? role.subject.trim() : "";
    if (!entry || !subject) {
      missing.push(slot.label);
      continue;
    }
    rows.push({ slot, entry, subject });
  }
  if (missing.length) fail(`有 ${missing.length} 个职责位没画完，不收：${missing.join("、")}。画完（或重画通过）再来。`);
  castId = id;
  castHob = "main";
  castName = raw.name;
  characters = rows.map(({ slot, entry, subject }) => ({
    id: slot.id,
    name: entry.character.name,
    nameEn: entry.character.nameEn || slot.id,
    keywords: slot.keywords,
    defaultColor: slot.defaultColor,
    face: slot.face,
    subject,
  }));
  for (const { slot, entry } of rows) drawing.set(slot.id, entry.character);
  // 画风：给了画风 id 就用库里的固定句，没给就用设计数据里那一句；都没有就不收（生成模板要它）
  const library = avatarStyleById(styleArg) ?? avatarStyleById(raw.design?.style);
  const styleSentence = library?.prompt || raw.design?.styleText?.trim() || "";
  if (!styleSentence) fail("这套系列没有画风（设计数据里没有 style / styleText），收不进来：跑的时候给一个画风 id。");
  // 给新助手画头像用的设计（映射不上的助手走新流程）：世界描述、英文画风、是不是同一个角色、基准、标志物开关
  const world = typeof raw.design?.description === "string" ? raw.design.description.trim() : "";
  if (!world) fail("这套系列的设计数据里没有世界描述（design.description），收不进来：它决定映射不上的助手画成什么。");
  const sameCharacter = isSameCharacter(roles);
  castDesign = {
    world,
    style: styleSentence,
    ...(sameCharacter ? { character: roles[0].subject.trim() } : {}),
    base: "main",
    // 设计时把标志物全关了（选角表里每行都不带）就不带
    emblem: roles.some((role) => role.emblem !== false),
  };
  generation = {
    style: library?.name || raw.name,
    prompt: seriesTemplatePrompt({ style: styleSentence, pixel: raw.kind === "pixel", sameCharacter }),
    // 映射不上的助手生成时拿前 3 个角色当风格参考
    refs: DUTY_SLOTS.slice(0, 3).map((slot) => slot.id),
    background: raw.kind === "pixel" ? "#ff00ff" : "#ffffff",
    subjectClass: raw.name,
  };
}

const castConst = cast ? "ANIMALS_CAST" : `${upper}_CAST`;

// 写完前要知道写哪儿、有没有重名的：这些都在动手写任何文件之前查
const castFile = join("shared", "avatar-cast.ts");
let castSource = "";
if (!cast) {
  castSource = readFileSync(castFile, "utf8");
  if (castById(id) || castSource.includes(`export const ${castConst}`) || castSource.includes(`"${id}"`)) {
    fail(`shared/avatar-cast.ts 里已经有「${id}」了：要换一套先删掉它再重跑。`);
  }
  for (const marker of [CASTS_MARKER, MORE_CASTS_MARKER]) {
    if (!castSource.includes(marker)) fail(`shared/avatar-cast.ts 里找不到标记「${marker.trim()}」：文件被改过了，先恢复标记再重跑。`);
  }
  newCast = [
    `/** 「${raw.name}」的角色表：由 scripts/import-builtin-series.mjs 从一套按常见职责位设计完的系列收进来，`,
    " * 角色的名字和外观是设计时定的，关键词和默认颜色按职责位（DUTY_SLOTS）。不要手改。 */",
    `export const ${castConst}: AvatarCast = {`,
    `  id: ${JSON.stringify(id)},`,
    `  name: ${JSON.stringify(raw.name)},`,
    `  nameEn: ${JSON.stringify(nameEnArg || raw.nameEn || raw.name)},`,
    `  hob: ${JSON.stringify(castHob)},`,
    "  characters: [",
    ...characters.map((character) => `    { id: ${JSON.stringify(character.id)}, name: ${JSON.stringify(character.name)}, nameEn: ${JSON.stringify(character.nameEn)}, keywords: ${JSON.stringify(character.keywords)}, defaultColor: ${JSON.stringify(character.defaultColor)}, subject: ${JSON.stringify(character.subject)} },`),
    "  ],",
    "};",
  ].join("\n");
}
const extraFile = join("shared", "avatar-builtin-extra.ts");
let extra = readFileSync(extraFile, "utf8");
if (extra.includes(`"id": "${id}"`)) fail(`shared/avatar-builtin-extra.ts 里已经有「${id}」了：要换一套先删掉它那一项再重跑。`);
if (!extra.includes("// @@imports\n") || !extra.includes("  // @@series\n")) fail("shared/avatar-builtin-extra.ts 里找不到标记（// @@imports / // @@series）：文件被改过了，先恢复标记再重跑。");

/** 系列定义：角色按角色表拼，像素的网格在数据文件里，插画的图按角色 id 命名。 */
const definition = {
  id,
  name: raw.name,
  ...(nameEnArg ? { nameEn: nameEnArg } : {}),
  kind: raw.kind,
  hob: castHob,
  supportsProps: false,
  cast: castId,
  ...(styleArg ? { style: styleArg } : {}),
  generation,
  ...(castDesign ? { castDesign } : {}),
  ...(raw.kind === "pixel" ? { size: raw.size, ink: raw.ink, colorSlots: {} } : {}),
};
/** 系列里的图：角色表里那几项（不出外观描述）+ 它对应哪个头像 + 这张画。 */
const castCharacter = ({ id: characterId, name, nameEn, keywords, defaultColor, face }) => ({ id: characterId, name, nameEn, keywords, defaultColor, face });
const images = raw.kind === "pixel" ? [] : characters.map((character) => ({ id: character.id, src: drawing.get(character.id)?.src }));
for (const image of images) {
  if (typeof image.src !== "string" || !image.src) fail(`角色「${image.id}」没有图片路径：这套系列不是生图做的，收不进来。什么都没写。`);
  const source = join(dir, basename(image.src));
  if (!existsSync(source)) fail(`找不到 ${source}：${image.id} 的图不在系列目录里。什么都没写。`);
}

// 写之前先过格式校验：拼出来的要和 shared/avatar-series.ts 里拼的一模一样
const candidate = {
  ...definition,
  characters: characters.map((character) => {
    const art = drawing.get(character.id) ?? {};
    return raw.kind === "pixel"
      ? { ...castCharacter(character), art: art.art, pal: art.pal, ...(art.eyeBg ? { eyeBg: art.eyeBg } : {}), ...(art.eyeColor ? { eyeColor: art.eyeColor } : {}) }
      : { ...castCharacter(character), src: `/avatars/${id}/${character.id}.webp` };
  }),
};
const result = validateAvatarSeries(candidate);
if (!result.ok) fail(`拼出来的系列过不了格式校验，没写任何文件：\n  ${result.errors.join("\n  ")}`);

const sourceNote = cast ? `用「沿用${cast.name}」设计完的系列` : "按常见职责位设计完的系列";
if (raw.kind === "pixel") {
  const lines = [
    `// 「${raw.name}」的像素角色网格：由 scripts/import-builtin-series.mjs 从一套${sourceNote}收进来，不要手改。`,
    'import type { PixelAnimalArt } from "./avatar-animals-pixel.ts";',
    "",
    `export const ${artConst}: Record<string, PixelAnimalArt> = {`,
  ];
  for (const character of characters) {
    const entry = drawing.get(character.id);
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
  console.log(`写了 shared/avatar-${id}-pixel.ts（${characters.length} 个角色的网格）`);
} else {
  // 插画：图片拷成 webp（本来就是 webp 的直接拷，png / jpg 转一下）
  const target = join("web", "public", "avatars", id);
  mkdirSync(target, { recursive: true });
  for (const image of images) {
    const source = join(dir, basename(image.src));
    const ext = basename(source).split(".").pop().toLowerCase();
    const out = join(target, `${image.id}.webp`);
    if (ext === "webp") copyFileSync(source, out);
    else writeFileSync(out, await encodeWebp(await decodeImage(new Uint8Array(readFileSync(source)))));
  }
  console.log(`拷了 ${images.length} 张图到 web/public/avatars/${id}/`);
}

// 按职责位设计的系列：新角色表写进 shared/avatar-cast.ts（新的写在标记上面，并加进 AVATAR_CASTS）
if (newCast) {
  castSource = castSource.replace(CASTS_MARKER, `\n${newCast}\n\n// @@casts\n`);
  castSource = castSource.replace(MORE_CASTS_MARKER, `  ${castConst},\n${MORE_CASTS_MARKER}`);
  writeFileSync(castFile, castSource);
  console.log(`新角色表写进了 shared/avatar-cast.ts：${castConst}（${characters.length} 个角色，主助手是 ${castHob}）`);
}

// 系列定义进 shared/avatar-builtin-extra.ts：import 加在标记后，数组项加在另一个标记后
const castImport = `import { ${castConst} } from "./avatar-cast.ts";`;
const imports = [
  ...(extra.includes(castImport) ? [] : [castImport]),
  ...(extra.includes('import { DUTY_SLOTS } from "./avatar-cast.ts";') ? [] : ['import { DUTY_SLOTS } from "./avatar-cast.ts";']),
  ...(raw.kind === "pixel" ? [`import { ${artConst} } from "./avatar-${id}-pixel.ts";`] : []),
].map((line) => `${line}\n`).join("");
extra = extra.replace("// @@imports\n", `// @@imports\n${imports}`);
const charactersExpr = raw.kind === "pixel"
  ? `${castConst}.characters.map((character, index) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, face: DUTY_SLOTS[index]!.face, defaultColor: character.defaultColor, ...${artConst}[character.id] }))`
  : `${castConst}.characters.map((character, index) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, face: DUTY_SLOTS[index]!.face, defaultColor: character.defaultColor, src: \`/avatars/${id}/\${character.id}.webp\` }))`;
// 数组里的一项：字段按 JSON 写（比数组项多缩进两格），characters 那一行换成按角色表拼的表达式
const fields = JSON.stringify({ ...definition, characters: PLACEHOLDER }, null, 2)
  .replace(`"characters": "${PLACEHOLDER}"`, `characters: ${charactersExpr},`)
  .slice(2, -2)
  .split("\n")
  .map((line) => (line ? `  ${line}` : line))
  .join("\n");
extra = extra.replace("  // @@series\n", `  // @@series\n  {\n${fields}\n  },\n`);
writeFileSync(extraFile, extra);
console.log(`系列定义加进了 shared/avatar-builtin-extra.ts：${id}「${raw.name}」（${castName} · ${characters.length} 个）`);
console.log("接着跑 npm run typecheck，再启动看 设置 → 外观 的画廊。");
