// 迁到「图按头像取」：启动时跑一次（有标记文件就跳过），迁之前备份 avatars/ 和助手档案。
// 目标：当前在用的那一套里每个助手看起来和迁之前一样，用户画过的图不丢。
// 旧数据：图带 owner（助手 id，只给这个助手用）；每个形象各存一份「哪个助手演哪个角色」（avatars/casts/<形象>/casting.json）；
// 自己设计的系列里还有不带 face 的图。迁完：每张图带 face，助手只指向头像，选角结果删掉。
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assistantsUsingFace } from "./faces.ts";
import { avatarSeriesDirName, registeredAvatarSeries } from "../../shared/avatar-series.ts";
import { faceById, faceSprite, type Face } from "../../shared/faces.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { Assistant } from "../../shared/types.ts";
import { avatarsDir, systemDir } from "./config.ts";
import type { AvatarStore } from "./avatars.ts";
import type { FaceStore } from "./faces.ts";
import type { Store } from "./store.ts";

const MIGRATION_MARKER = "faces-pictures-migrated.json";
const CHARACTER_FILE = /^gen-[a-z0-9]{6,}\.json$/;

/** 旧格式的生成图：带 owner（助手 id），没有 face。 */
interface LegacyPicture {
  id: string;
  seriesId: string;
  owner: string;
  createdAt: string;
  subject: string;
  character: Record<string, unknown> & { id: string; name: string };
  [key: string]: unknown;
}

/** 旧选角文件里的一行。 */
interface LegacyCastingRow {
  characterId: string;
  fallback?: string;
  picked?: boolean;
}

export interface FacePicturesMigrationResult {
  status: "migrated" | "skipped";
  /** 新建的自定义头像数 */
  faces: number;
  /** 改成按头像存的图 / 改了指向的助手 / 改了定义文件的系列 */
  pictures: number;
  assistants: number;
  series: number;
  backupDir?: string;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 一个系列的目录名（系列 id 里的「/」换成「__」）。 */
function dirOf(seriesId: string): string {
  return avatarSeriesDirName(seriesId);
}

/** 全部旧格式的生成图（图上带 owner、没有 face）。 */
function legacyPictures(home: string): { path: string; entry: LegacyPicture }[] {
  const root = avatarsDir(home);
  const out: { path: string; entry: LegacyPicture }[] = [];
  if (!existsSync(root)) return out;
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name === "casts" || dir.name === "faces") continue;
    for (const file of readdirSync(join(root, dir.name))) {
      if (!CHARACTER_FILE.test(file)) continue;
      const path = join(root, dir.name, file);
      const raw = readJson<Record<string, unknown>>(path);
      if (!isObject(raw) || typeof raw.owner !== "string" || !raw.owner || typeof raw.face === "string") continue;
      if (typeof raw.id !== "string" || typeof raw.character !== "object" || !raw.character) continue;
      if (typeof raw.seriesId !== "string" || dirOf(raw.seriesId) !== dir.name) continue;
      out.push({ path, entry: raw as unknown as LegacyPicture });
    }
  }
  return out;
}

/** 全部旧选角文件：形象 id → 助手 id → 一行。 */
function legacyCastingRows(home: string): Map<string, Map<string, LegacyCastingRow>> {
  const out = new Map<string, Map<string, LegacyCastingRow>>();
  const root = join(avatarsDir(home), "casts");
  if (!existsSync(root)) return out;
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const file = join(root, dir.name, "casting.json");
    const raw = readJson<{ version?: unknown; rows?: unknown }>(file);
    if (!isObject(raw) || !isObject(raw.rows)) continue;
    const rows = new Map<string, LegacyCastingRow>();
    for (const [assistantId, value] of Object.entries(raw.rows)) {
      if (!isObject(value) || typeof value.characterId !== "string" || !value.characterId) continue;
      rows.set(assistantId, { characterId: value.characterId, ...(typeof value.fallback === "string" && value.fallback ? { fallback: value.fallback } : {}), ...(value.picked === true ? { picked: true } : {}) });
    }
    out.set(dir.name, rows);
  }
  return out;
}

function backup(home: string, store: Store): string {
  const target = join(home, `backup-v1-face-pictures-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(target, { recursive: true });
  const avatars = avatarsDir(home);
  if (existsSync(avatars)) cpSync(avatars, join(target, "avatars"), { recursive: true, preserveTimestamps: true });
  for (const assistant of store.assistants()) {
    const profile = join(home, "assistants", assistant.id, "profile.json");
    if (!existsSync(profile)) continue;
    const to = join(target, "assistants", assistant.id, "profile.json");
    mkdirSync(dirname(to), { recursive: true });
    cpSync(profile, to, { preserveTimestamps: true });
  }
  return target;
}

/** 一个形象在选角文件里的键：有角色表就是角色表 id，没有就是系列自己。 */
function castKeyOf(series: { id: string; cast?: string }): string {
  return series.cast ?? series.id;
}

/**
 * 迁一次：图按头像存、助手只指向头像、选角结果删掉。迁完以后当前这一套里每个助手显示的还是原来那张图。
 * 规则（票里定的）：
 * 1. 当前在用的那一套不是火苗时，按它的选角结果定每个助手的头像：行指着自带的图，就把助手的头像换成这张图对应的头像，颜色不变。
 * 2. 生成出来的图（带 owner）：有选角行指着它的（任何形象里），给这个助手准备一个自定义头像，这些图都改成这个头像的图；
 *    当前这一套里这个助手的行指着它自己的图，助手才改指向这个自定义头像。没有选角行指着的生成图不迁，留在备份里。
 * 3. 自己设计的系列里不带 owner、也对不上头像的图（老流程画的）：每张建一个自定义头像，图归它。
 * 4. design.roles[].assistantId 换成助手迁完以后的头像；助手已经不在的行删掉；几行落到同一个头像时留第一行。
 * 5. 迁完删掉所有 casts/<形象>/casting.json。
 */
export function migrateFacePictures(home: string, store: Store, faces: FaceStore, avatars: AvatarStore, currentSeriesId: string): FacePicturesMigrationResult {
  const marker = join(systemDir(home), MIGRATION_MARKER);
  if (existsSync(marker)) return { status: "skipped", faces: 0, pictures: 0, assistants: 0, series: 0 };
  const backupDir = backup(home, store);
  const assistants = store.assistants();
  const casting = legacyCastingRows(home);
  const pictures = legacyPictures(home);

  // 哪些生成图被选角行指着：图 → 助手（owner 自己）
  const pointed = new Map<string, Set<string>>();
  for (const rows of casting.values()) {
    for (const [assistantId, row] of rows) {
      for (const characterId of [row.characterId, row.fallback]) {
        if (!characterId) continue;
        const set = pointed.get(characterId) ?? new Set<string>();
        set.add(assistantId);
        pointed.set(characterId, set);
      }
    }
  }

  // 1. 生成图 → 自定义头像：每个助手最多新建一个，被它指着的那几张图都归这个头像
  const faceOfAssistant = new Map<string, string>();
  /** 旧图 id → 迁成的头像 id（当前这一套里助手的行指着它时用）。 */
  const pictureFace = new Map<string, string>();
  let faceCount = 0;
  const migratedPaths = new Set<string>();
  const pointedBy = new Map<string, LegacyPicture[]>();
  for (const picture of pictures) {
    if (!pointed.has(picture.entry.id)) continue;
    pointedBy.set(picture.entry.owner, [...(pointedBy.get(picture.entry.owner) ?? []), picture.entry]);
  }
  for (const [assistantId, entries] of pointedBy) {
    const assistant = store.assistant(assistantId);
    if (!assistant) continue;
    const currentFace = faceById(parseSprite(assistant.sprite)?.face);
    const sole = currentFace && !currentFace.preset && assistantsUsingFace(assistants, currentFace.id).length === 1;
    let target: Face;
    if (sole) {
      target = currentFace;
    } else {
      target = faces.create({
        name: `${assistant.name}的头像`,
        ...(currentFace?.flame ? { flame: currentFace.flame } : {}),
        ...(currentFace?.emblem ? { emblem: currentFace.emblem } : {}),
        ...(currentFace?.emblemBy ? { emblemBy: currentFace.emblemBy } : {}),
        createdBy: assistantId,
      });
      faceCount++;
    }
    faceOfAssistant.set(assistantId, target.id);
    for (const entry of entries) {
      const found = pictures.find((item) => item.entry.id === entry.id && item.entry.seriesId === entry.seriesId);
      if (!found) continue;
      migratedPaths.add(found.path);
      pictureFace.set(entry.id, target.id);
      writeJsonAtomic(found.path, { ...entry, owner: undefined, face: target.id, character: { ...entry.character, face: target.id } });
    }
  }
  // 没有选角行指着的生成图不迁：json 和图删掉（备份里还在）
  for (const picture of pictures) {
    if (migratedPaths.has(picture.path)) continue;
    rmSync(picture.path, { force: true });
    for (const ext of ["webp", "png"]) rmSync(join(dirname(picture.path), `${picture.entry.id}.${ext}`), { force: true });
  }

  // 2. 自己设计的系列：不带 face 的图（老流程画的）各建一个自定义头像；design.roles 换成头像
  let seriesChanged = 0;
  for (const seriesId of avatars.userSeriesDirs()) {
    const file = avatars.seriesFile(seriesId);
    const raw = readJson<Record<string, unknown>>(file);
    if (!isObject(raw)) continue;
    let changed = false;
    const characters = Array.isArray(raw.characters) ? (raw.characters as Record<string, unknown>[]) : [];
    if (raw.supportsProps !== true) {
      for (const character of characters) {
        if (typeof character.face === "string" && character.face) continue;
        const name = typeof character.name === "string" && character.name ? character.name : String(character.id ?? "头像");
        const created = faces.create({ name });
        faceCount++;
        character.face = created.id;
        changed = true;
      }
    }
    const design = isObject(raw.design) ? raw.design : undefined;
    if (design && Array.isArray(design.roles)) {
      const byFace = new Map<string, Record<string, unknown>>();
      for (const row of design.roles) {
        if (!isObject(row)) continue;
        if (typeof row.face === "string" && row.face) {
          if (!byFace.has(row.face)) byFace.set(row.face, row);
          continue;
        }
        const assistantId = typeof row.assistantId === "string" ? row.assistantId : "";
        const assistant = assistantId ? store.assistant(assistantId) : undefined;
        const face = assistant ? parseSprite(assistant.sprite)?.face : undefined;
        if (!assistant || !face) continue;
        const next: Record<string, unknown> = { ...(row as Record<string, unknown>), face };
        delete next.assistantId;
        if (!byFace.has(face)) byFace.set(face, next);
        changed = true;
      }
      design.roles = [...byFace.values()];
      raw.design = design;
    }
    if (changed) {
      writeJsonAtomic(file, raw);
      seriesChanged++;
    }
  }

  // 3. 当前在用的那一套：按选角结果定每个助手的头像
  let assistantChanged = 0;
  let pictureCount = 0;
  const current = currentSeriesId ? registeredAvatarSeries().find((series) => series.id === currentSeriesId) : undefined;
  if (current && !current.supportsProps && current.id !== "flame") {
    const rows = casting.get(castKeyOf(current)) ?? new Map<string, LegacyCastingRow>();
    const characters = new Map(current.characters.map((character) => [character.id, character]));
    for (const assistant of assistants) {
      const row = rows.get(assistant.id);
      if (!row) continue;
      const color = parseSprite(assistant.sprite)?.color ?? "orange";
      const builtin = characters.get(row.characterId);
      const face = builtin?.face
        ? builtin.face
        : pictureFace.get(row.characterId) ?? (row.fallback ? pictureFace.get(row.fallback) ?? characters.get(row.fallback)?.face : undefined);
      if (!face || !faceById(face)) continue;
      const sprite = faceSprite(face, color);
      if (sprite === assistant.sprite) continue;
      store.saveAssistant({ ...assistant, sprite } as Assistant);
      assistantChanged++;
    }
  }
  pictureCount += migratedPaths.size;

  // 4. 选角结果删掉（迁完不再按形象选角）
  const castsDir = join(avatarsDir(home), "casts");
  if (existsSync(castsDir)) {
    for (const dir of readdirSync(castsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      rmSync(join(castsDir, dir.name, "casting.json"), { force: true });
      const rest = readdirSync(join(castsDir, dir.name));
      if (!rest.length) rmSync(join(castsDir, dir.name), { recursive: true, force: true });
    }
  }

  // 迁完重新读一遍：图换成按头像存的了，自己设计系列的定义也改了
  avatars.load();
  writeJsonAtomic(marker, { version: 1, migratedAt: new Date().toISOString(), backupDir, faces: faceCount, pictures: pictureCount, assistants: assistantChanged, series: seriesChanged });
  return { status: "migrated", faces: faceCount, pictures: pictureCount, assistants: assistantChanged, series: seriesChanged, backupDir };
}
