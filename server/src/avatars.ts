// 本机生成的头像图和生成过程：存在 HOB_HOME/avatars/<系列 id>/。
// 一张图一个 json（带 face 头像 id：一个头像在一套里最多一张，重画就换掉）+ 同名图片；生成过程一个 run 一个 json，放在 runs/ 下。
// 自己设计的系列（user-…）的 series.json、参考图（ref-<n>.<ext>）也在这个目录；插件系列的 id 里有「/」，目录名换成「__」。
// 读出来登记进 shared/avatar-series 的表：前后端共用的 getAvatarSeries 会把这些角色合并进系列。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { avatarSeriesDirName, setGeneratedAvatarCharacters, type AvatarSeries, type GeneratedAvatarCharacter } from "../../shared/avatar-series.ts";
import { t } from "../../shared/i18n.ts";
import type { AvatarGenRun } from "../../shared/types.ts";
import { avatarSeriesDir, avatarsDir } from "./config.ts";

const CHARACTER_ID = /^gen-[a-z0-9]{6,}$/;
/** 目录名：系列 id 里的「/」换成「__」；插件 id 允许大写、下划线。 */
const SERIES_DIR = /^[A-Za-z0-9_-]+$/;
const SERIES_ID = /^[A-Za-z0-9_-]+(?:\/[a-z0-9-]+)?$/;

/** 系列.id 合法的形式（自带的、user-…、<插件 id>/<系列 id>）；目录里的名字按它反推。 */
export function isAvatarSeriesDirName(name: string): boolean {
  return SERIES_DIR.test(name);
}

export function seriesIdOfDir(dirName: string): string {
  return dirName.replace("__", "/");
}

export function assertSeriesId(seriesId: string): void {
  if (!SERIES_ID.test(seriesId)) throw new Error(t("头像系列 id 无效：{seriesId}", { seriesId }));
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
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

/** 一张图坏掉只跳过它（记下），其余照常用；不让一个文件把整页弄坏。 */
function readCharacter(path: string): GeneratedAvatarCharacter | undefined {
  const raw = readJson<GeneratedAvatarCharacter>(path);
  if (!raw || typeof raw.id !== "string" || !CHARACTER_ID.test(raw.id)) return undefined;
  if (typeof raw.seriesId !== "string" || typeof raw.face !== "string" || !raw.face || !raw.character) return undefined;
  if (typeof raw.character.id !== "string" || typeof raw.character.name !== "string") return undefined;
  if (raw.character.id !== raw.id) raw.character = { ...raw.character, id: raw.id };
  raw.character = { ...raw.character, face: raw.face };
  return raw;
}

/** 旧格式（图带 owner 助手 id、没有 face）：迁移要拿它换成按头像存，先留着不删。 */
export function isLegacyCharacterFile(path: string): boolean {
  const raw = readJson<Record<string, unknown>>(path);
  return Boolean(raw && typeof raw.owner === "string" && raw.owner && typeof raw.face !== "string");
}

export class AvatarStore {
  private characters: GeneratedAvatarCharacter[] = [];

  constructor(private readonly home: string) {}

  /** 启动时读一遍全部生成角色并登记进共享的表。坏掉的文件改名为 .bak 留在原处。 */
  load(): GeneratedAvatarCharacter[] {
    const root = avatarsDir(this.home);
    const out: GeneratedAvatarCharacter[] = [];
    if (existsSync(root)) {
      for (const series of readdirSync(root, { withFileTypes: true })) {
        // avatars/casts/ 是选角结果、avatars/faces/ 是自定义头像，不是系列目录
        if (!series.isDirectory() || series.name === "casts" || series.name === "faces" || !SERIES_DIR.test(series.name)) continue;
        for (const file of readdirSync(join(root, series.name))) {
          // series.json 是自己设计的系列的定义，不是角色
          if (!file.endsWith(".json") || file === "series.json") continue;
          const path = join(root, series.name, file);
          const entry = readCharacter(path);
          if (entry && avatarSeriesDirName(entry.seriesId) === series.name) out.push(entry);
          else if (isLegacyCharacterFile(path)) continue;
          else if (existsSync(path)) renameSync(path, `${path}.bak`);
        }
      }
    }
    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    this.characters = out;
    setGeneratedAvatarCharacters(out);
    return out;
  }

  list(): readonly GeneratedAvatarCharacter[] {
    return this.characters;
  }

  character(seriesId: string, id: string): GeneratedAvatarCharacter | undefined {
    return this.characters.find((entry) => entry.seriesId === seriesId && entry.id === id);
  }

  /** 一套形象里这个头像对应的那张生成的图（没有就是自带的或没有）。 */
  characterOfFace(seriesId: string, face: string): GeneratedAvatarCharacter | undefined {
    return this.characters.find((entry) => entry.seriesId === seriesId && entry.face === face);
  }

  /**
   * 存一张生成的图：一个头像在一套里最多一张，同一头像的旧图（json 和图片）删掉，生成过程的记录留着。
   */
  save(entry: GeneratedAvatarCharacter): void {
    for (const previous of this.characters.filter((item) => item.seriesId === entry.seriesId && item.face === entry.face && item.id !== entry.id)) {
      this.remove(previous.seriesId, previous.id);
    }
    writeJsonAtomic(this.characterFile(entry.seriesId, entry.id), entry);
    this.characters = this.characters.filter((item) => !(item.seriesId === entry.seriesId && item.id === entry.id)).concat(entry);
    setGeneratedAvatarCharacters(this.characters);
  }

  remove(seriesId: string, id: string): void {
    const dir = avatarSeriesDir(this.home, seriesId);
    for (const ext of ["json", "webp", "png"]) {
      const path = join(dir, `${id}.${ext}`);
      if (existsSync(path)) rmSync(path);
    }
    this.characters = this.characters.filter((item) => !(item.seriesId === seriesId && item.id === id));
    setGeneratedAvatarCharacters(this.characters);
  }

  /** 头像删了：它在各个系列里生成的图一起删，返回删掉的。 */
  removeForFace(face: string): GeneratedAvatarCharacter[] {
    const removed = this.characters.filter((entry) => entry.face === face);
    for (const entry of removed) this.remove(entry.seriesId, entry.id);
    return removed;
  }

  /** 删掉整套系列的目录（自己设计的系列不要了，或插件卸载）：角色、图片、series.json、生成过程都走。 */
  removeSeries(seriesId: string): void {
    assertSeriesId(seriesId);
    const dir = avatarSeriesDir(this.home, seriesId);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    this.characters = this.characters.filter((item) => item.seriesId !== seriesId);
    setGeneratedAvatarCharacters(this.characters);
  }

  seriesDir(seriesId: string): string {
    return avatarSeriesDir(this.home, seriesId);
  }

  /** 自己设计的系列的 series.json。 */
  seriesFile(seriesId: string): string {
    return join(this.seriesDir(seriesId), "series.json");
  }

  readSeries(seriesId: string): AvatarSeries | undefined {
    return readJson<AvatarSeries>(this.seriesFile(seriesId));
  }

  writeSeries(series: AvatarSeries): void {
    writeJsonAtomic(this.seriesFile(series.id), series);
  }

  /** 自己设计的系列名下有哪些目录（user-…）。 */
  userSeriesDirs(): string[] {
    const root = avatarsDir(this.home);
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.startsWith("user-") && SERIES_DIR.test(entry.name)).map((entry) => entry.name);
  }

  /** 参考图：avatars/<系列 id>/ref-<n>.<ext>。 */
  refFile(seriesId: string, n: number, ext: string): string {
    return join(this.seriesDir(seriesId), `ref-${n}.${ext}`);
  }

  characterFile(seriesId: string, id: string): string {
    return join(avatarSeriesDir(this.home, seriesId), `${id}.json`);
  }

  /** 角色图片：图片系列是 256×256 的 webp；像素系列是放大 12 倍的 png 预览。 */
  imageFile(seriesId: string, id: string, ext: "webp" | "png"): string {
    return join(avatarSeriesDir(this.home, seriesId), `${id}.${ext}`);
  }

  runsDir(seriesId: string): string {
    return join(avatarSeriesDir(this.home, seriesId), "runs");
  }

  runFile(seriesId: string, runId: string): string {
    return join(this.runsDir(seriesId), `${runId}.json`);
  }

  /** 全部系列里的生成过程，新的在前。坏掉的跳过。 */
  runs(): AvatarGenRun[] {
    const out: AvatarGenRun[] = [];
    const root = avatarsDir(this.home);
    if (!existsSync(root)) return out;
    for (const series of readdirSync(root, { withFileTypes: true })) {
      if (!series.isDirectory() || !SERIES_DIR.test(series.name)) continue;
      const dir = this.runsDir(seriesIdOfDir(series.name));
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        const run = readJson<AvatarGenRun>(join(dir, file));
        if (run && typeof run.id === "string" && avatarSeriesDirName(run.seriesId) === series.name && Array.isArray(run.attempts)) out.push(run);
      }
    }
    out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return out;
  }

  saveRun(run: AvatarGenRun): void {
    writeJsonAtomic(this.runFile(run.seriesId, run.id), run);
  }

  /** 一次生成的原图：runs/<run id>-<n>.<ext>。 */
  attemptFile(seriesId: string, runId: string, n: number, ext: string): string {
    return join(this.runsDir(seriesId), `${runId}-${n}.${ext}`);
  }
}
