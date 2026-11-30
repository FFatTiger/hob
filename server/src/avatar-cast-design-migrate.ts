// 给头像画图的输入收到一处（series.castDesign），生成模板（series.generation）退役：启动时跑一次（有标记文件就跳过），
// 迁之前备份 avatars/（照 317 / 318 的规矩）。只改自己设计的系列（HOB_HOME/avatars/user-*/series.json）；
// 插件装的系列是只读的，不改插件里的文件（没有 castDesign 的老包读出来就不能再生成）。
//
// 规则：
// 1. 背景色从 generation.background 搬到系列顶层 background（没写就按 #ff00ff），generation 删掉。
// 2. 做完了的自己设计的系列（design.status 是 ready）照 design 补一份 castDesign：世界描述、画风那一句、
//    同一个角色的共同外观、基准、标志物开关、参考图。和设计页点「启用这一套」时写的一样。
// 3. 没做完的（draft）不补：设计页收工时自己写。
// 4. 沿用自带角色表、只换画风的系列（cast 指向一张自带的角色表）：照那张表的设计补上画图输入，画风用它自己的。
// 5. 补不了的（297 那种自己起的世界，没有世界描述、没有画风那一句）：不写 castDesign，这套系列不能再生成；
//    已经画好的图照常显示。
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUILTIN_AVATAR_SERIES, type AvatarCastDesign, type AvatarSeries, type AvatarSeriesDesign } from "../../shared/avatar-series.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { avatarsDir, systemDir } from "./config.ts";
import { castDesignFromDesign } from "./avatar-design.ts";
import type { AvatarStore } from "./avatars.ts";

const MIGRATION_MARKER = "avatar-cast-design-migrated.json";

export interface CastDesignMigrationResult {
  status: "migrated" | "skipped";
  /** 改过的系列数（补了 castDesign 或者搬了背景色） */
  series: number;
  /** 补上了 castDesign 的系列数 */
  filled: number;
  /** 补不了、不能再生成的系列（名字） */
  unfillable: string[];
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

/**
 * 系列自己那句英文画风：先看画风库（series.style 是库里的 id），再看设计时写的那句，最后退回旧模板里那句。
 * 都没有就返回空串（补不了）。
 */
function styleSentenceOf(raw: Record<string, unknown>, design?: AvatarSeriesDesign): string {
  const styleId = typeof raw.style === "string" ? raw.style : undefined;
  const library = styleId ? avatarStyleById(styleId) : undefined;
  if (library) return library.prompt;
  const written = design?.styleText?.trim();
  if (written) return written;
  const template = isObject(raw.generation) && typeof raw.generation.style === "string" ? raw.generation.style.trim() : "";
  return template;
}

/** 自带角色表对应的画图输入（世界描述、共同外观、基准、标志物开关）：照用这张表的那套自带系列。 */
function castTemplateOf(castId: string): AvatarCastDesign | undefined {
  const source = BUILTIN_AVATAR_SERIES.find((series) => series.cast === castId && series.castDesign);
  return source?.castDesign;
}

/**
 * 迁一次：把自己设计的系列里画图要用的输入收到 castDesign，generation 删掉。
 * 调用方（runtime）在 avatars.load() 之后、登记表刷新之前调；迁完自己重读一遍图和系列。
 */
export function migrateCastDesign(home: string, avatars: AvatarStore): CastDesignMigrationResult {
  const marker = join(systemDir(home), MIGRATION_MARKER);
  if (existsSync(marker)) return { status: "skipped", series: 0, filled: 0, unfillable: [] };
  const dirs = avatars.userSeriesDirs();
  // 先都读一遍：没有要改的就不备份、不写标记
  const plans: { id: string; file: string; raw: Record<string, unknown>; next: Record<string, unknown> }[] = [];
  const unfillable: string[] = [];
  let filled = 0;
  for (const id of dirs) {
    const file = avatars.seriesFile(id);
    const raw = readJson<Record<string, unknown>>(file);
    if (!isObject(raw)) continue;
    const draft = isObject(raw.design) ? (raw.design as unknown as AvatarSeriesDesign) : undefined;
    const next: Record<string, unknown> = { ...raw };
    let changed = false;
    // 1. 背景色搬到系列顶层，旧模板删掉
    const template = isObject(raw.generation) ? raw.generation : undefined;
    if (typeof raw.background !== "string") {
      next.background = typeof template?.background === "string" ? template.background : "#ff00ff";
      changed = true;
    }
    if (raw.generation !== undefined) {
      delete next.generation;
      changed = true;
    }
    // 2. 补 castDesign
    if (!isObject(raw.castDesign)) {
      let design: AvatarCastDesign | undefined;
      if (draft?.status === "ready") {
        design = castDesignFromDesign(raw as unknown as AvatarSeries, draft);
      }
      if (!design) {
        const castId = typeof raw.cast === "string" ? raw.cast : "";
        const templateDesign = castId ? castTemplateOf(castId) : undefined;
        const style = styleSentenceOf(raw, draft);
        if (templateDesign && style) {
          design = { ...templateDesign, style, ...(draft?.refs?.length ? { refs: draft.refs } : {}) };
        }
      }
      if (design) {
        next.castDesign = design;
        changed = true;
        filled++;
      } else if (draft?.status === "ready") {
        // 做完了、但没有世界描述 / 画风那一句：这套系列以后不能再生成
        unfillable.push(typeof raw.name === "string" ? raw.name : id);
      }
    }
    if (changed) plans.push({ id, file, raw, next });
  }
  if (!plans.length) {
    writeJsonAtomic(marker, { version: 1, migratedAt: new Date().toISOString(), series: 0, filled: 0 });
    return { status: "migrated", series: 0, filled: 0, unfillable: [] };
  }

  // 迁之前备份 avatars/（系列定义、图、生成过程都在里面）
  const backupDir = join(home, `backup-v1-cast-design-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(backupDir, { recursive: true });
  const root = avatarsDir(home);
  if (existsSync(root)) cpSync(root, join(backupDir, "avatars"), { recursive: true, preserveTimestamps: true });

  for (const plan of plans) writeJsonAtomic(plan.file, plan.next);
  avatars.load();
  writeJsonAtomic(marker, { version: 1, migratedAt: new Date().toISOString(), backupDir, series: plans.length, filled, unfillable });
  return { status: "migrated", series: plans.length, filled, unfillable, backupDir };
}
