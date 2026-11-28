// 本机生成的头像角色和生成过程：存在 HOB_HOME/avatars/<系列 id>/。
// 角色一个 json（带 owner 助手 id，只给它用）加同名图片；生成过程一个 run 一个 json，放在 runs/ 下。
// 读出来登记进 shared/avatar-series 的表：前后端共用的 getAvatarSeries 会把这些角色合并进系列。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setGeneratedAvatarCharacters, type GeneratedAvatarCharacter } from "../../shared/avatar-series.ts";
import type { AvatarGenRun } from "../../shared/types.ts";
import { avatarSeriesDir, avatarsDir } from "./config.ts";

const CHARACTER_ID = /^gen-[a-z0-9]{6,}$/;
const SERIES_DIR = /^[a-z0-9-]+$/;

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

/** 一个角色坏掉只跳过它（记下），其余照常用；不让一个文件把整页弄坏。 */
function readCharacter(path: string): GeneratedAvatarCharacter | undefined {
  const raw = readJson<GeneratedAvatarCharacter>(path);
  if (!raw || typeof raw.id !== "string" || !CHARACTER_ID.test(raw.id)) return undefined;
  if (typeof raw.seriesId !== "string" || typeof raw.owner !== "string" || !raw.owner || !raw.character) return undefined;
  if (typeof raw.character.id !== "string" || typeof raw.character.name !== "string") return undefined;
  if (raw.character.id !== raw.id) raw.character = { ...raw.character, id: raw.id };
  return raw;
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
        if (!series.isDirectory() || !SERIES_DIR.test(series.name)) continue;
        for (const file of readdirSync(join(root, series.name))) {
          if (!file.endsWith(".json")) continue;
          const path = join(root, series.name, file);
          const entry = readCharacter(path);
          if (entry && entry.seriesId === series.name) out.push(entry);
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

  save(entry: GeneratedAvatarCharacter): void {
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

  /** 助手删除（归档）时把它生成的角色一起删，返回删掉的。 */
  removeOwnedBy(assistantId: string): GeneratedAvatarCharacter[] {
    const removed = this.characters.filter((entry) => entry.owner === assistantId);
    for (const entry of removed) this.remove(entry.seriesId, entry.id);
    return removed;
  }

  seriesDir(seriesId: string): string {
    return avatarSeriesDir(this.home, seriesId);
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
      const dir = this.runsDir(series.name);
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        const run = readJson<AvatarGenRun>(join(dir, file));
        if (run && typeof run.id === "string" && run.seriesId === series.name && Array.isArray(run.attempts)) out.push(run);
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
