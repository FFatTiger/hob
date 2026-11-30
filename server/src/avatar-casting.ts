// 选角结果落盘：HOB_HOME/avatars/casts/<形象 id>/casting.json。
// 一个形象一份，同一形象的几种画风共用；第一次用到某个形象时用今天的关键词打分 seed 一次，之后只增删改。
// avatarPicks 的迁移也在这里：启动时跑一次（有标记文件就跳过），迁之前把整个 avatars/ 备份一份。
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  castKeyOf,
  isSelfCast,
  nextCastingRow,
  seedCastingRows,
  setAvatarCasting,
  type CastingFile,
  type CastingRegistry,
  type CastingRow,
  type CastingRows,
} from "../../shared/avatar-casting.ts";
import { registeredAvatarSeries, type AvatarSeries } from "../../shared/avatar-series.ts";
import type { Assistant } from "../../shared/types.ts";
import { avatarCastingDir, avatarCastingFile, avatarCastsDir, avatarsDir, systemDir } from "./config.ts";

const CAST_DIR = /^[A-Za-z0-9_-]+$/;
const MIGRATION_MARKER = "avatar-casting-migrated.json";

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readRows(castId: string, raw: unknown): CastingRows | undefined {
  if (!isObject(raw) || raw.version !== 1 || raw.cast !== castId || !isObject(raw.rows)) return undefined;
  const rows: CastingRows = {};
  for (const [assistantId, value] of Object.entries(raw.rows)) {
    if (!assistantId || !isObject(value) || typeof value.characterId !== "string" || !value.characterId) continue;
    const row: CastingRow = { characterId: value.characterId };
    if (typeof value.fallback === "string" && value.fallback) row.fallback = value.fallback;
    if (value.picked === true) row.picked = true;
    rows[assistantId] = row;
  }
  return rows;
}

/** 写文件前用的完整形状。 */
function fileOf(castId: string, rows: CastingRows): CastingFile {
  return { version: 1, cast: castId, rows };
}

export interface AvatarPicksMigrationResult {
  status: "migrated" | "skipped";
  moved: number;
  dropped: number;
  backupDir?: string;
}

export class AvatarCastingStore {
  private readonly registry = new Map<string, CastingRows>();

  constructor(private readonly home: string) {}

  /** 启动时读一遍全部选角结果。坏掉的文件改名 .bak 留着，不影响别的形象。 */
  load(): CastingRegistry {
    this.registry.clear();
    const root = avatarCastsDir(this.home);
    if (existsSync(root)) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !CAST_DIR.test(entry.name)) continue;
        const file = join(root, entry.name, "casting.json");
        if (!existsSync(file)) continue;
        const rows = readRows(entry.name, readJson(file));
        if (rows) this.registry.set(entry.name, rows);
        else renameSync(file, `${file}.bak`);
      }
    }
    this.publish();
    return this.snapshot();
  }

  snapshot(): CastingRegistry {
    const out: CastingRegistry = {};
    for (const [castId, rows] of this.registry) out[castId] = { ...rows };
    return out;
  }

  get(castId: string): CastingRows | undefined {
    const rows = this.registry.get(castId);
    return rows ? { ...rows } : undefined;
  }

  row(series: { id: string; cast?: string }, assistantId: string): CastingRow | undefined {
    return this.registry.get(castKeyOf(series))?.[assistantId];
  }

  /**
   * 这个形象第一次被用到：seed 一份。已经有了就给新助手补上缺的行；用户点过、生成过的行不动，
   * 按职责默认分的行照职责重算（默认映射只看助手自己，结果是稳定的）。
   * 只有一个角色的形象（火苗：每个助手画的都是他自己）没有可选的，不存。
   */
  ensureForSeries(series: AvatarSeries, assistants: readonly Assistant[]): boolean {
    if (isSelfCast(series)) return false;
    const castId = castKeyOf(series);
    const existing = this.registry.get(castId);
    if (!existing) {
      this.write(castId, this.seed(series, assistants));
      return true;
    }
    let rows = existing;
    let changed = false;
    for (const assistant of assistants) {
      const current = rows[assistant.id];
      // 用户点过、生成过的不动；按职责默认分的，照职责重算（以前的默认分配会躲开别人，现在不躲）
      if (current?.picked) continue;
      const row = nextCastingRow(series, assistant);
      if (!row || row.characterId === current?.characterId) continue;
      rows = { ...rows, [assistant.id]: row };
      changed = true;
    }
    if (changed) this.write(castId, rows);
    return changed;
  }

  /** 全部登记过的形象都补一遍：页面打开、登记表变了的时候用。 */
  ensureAll(assistants: readonly Assistant[]): boolean {
    let changed = false;
    const seen = new Set<string>();
    for (const series of registeredAvatarSeries()) {
      const castId = castKeyOf(series);
      if (seen.has(castId)) continue;
      seen.add(castId);
      if (this.ensureForSeries(series, assistants)) changed = true;
    }
    return changed;
  }

  /** 换角色：写这个助手在这个形象里的那一行。 */
  setRow(series: AvatarSeries, assistantId: string, row: CastingRow): void {
    const castId = castKeyOf(series);
    const rows = { ...(this.registry.get(castId) ?? {}), [assistantId]: row };
    this.write(castId, rows);
  }

  /** 清掉一个助手在一个形象里的选角（重新想角色时用）。 */
  removeRow(series: AvatarSeries, assistantId: string): boolean {
    const castId = castKeyOf(series);
    const rows = this.registry.get(castId);
    if (!rows?.[assistantId]) return false;
    const next = { ...rows };
    delete next[assistantId];
    this.write(castId, next);
    return true;
  }

  /** 助手归档：每个形象里它那一行都删掉。 */
  removeAssistant(assistantId: string): boolean {
    let changed = false;
    for (const [castId, rows] of [...this.registry]) {
      if (!rows[assistantId]) continue;
      const next = { ...rows };
      delete next[assistantId];
      this.write(castId, next);
      changed = true;
    }
    return changed;
  }

  /** 一套自己设计的系列删了：它的形象没有别的系列在用，就把选角结果一起删掉。 */
  removeCastIfUnused(castId: string, series: readonly AvatarSeries[]): boolean {
    if (series.some((item) => castKeyOf(item) === castId)) return false;
    return this.removeCast(castId);
  }

  removeCast(castId: string): boolean {
    const dir = avatarCastingDir(this.home, castId);
    const had = this.registry.delete(castId) || existsSync(dir);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    if (had) this.publish();
    return had;
  }

  /** 迁移用：已有的行优先，只补这一份里还没有的助手。 */
  mergeRows(castId: string, rows: CastingRows, picked = true): number {
    if (!Object.keys(rows).length) return 0;
    const current = { ...(this.registry.get(castId) ?? {}) };
    let moved = 0;
    for (const [assistantId, row] of Object.entries(rows)) {
      if (current[assistantId]) continue;
      current[assistantId] = picked ? { ...row, picked: true } : row;
      moved++;
    }
    if (moved) this.write(castId, current);
    return moved;
  }

  private seed(series: AvatarSeries, assistants: readonly Assistant[]): CastingRows {
    return seedCastingRows(series, assistants);
  }

  private write(castId: string, rows: CastingRows): void {
    writeJsonAtomic(avatarCastingFile(this.home, castId), fileOf(castId, rows));
    this.registry.set(castId, rows);
    this.publish();
  }

  private publish(): void {
    setAvatarCasting(this.snapshot());
  }
}

/** 换画风时几种画风谁优先：和报告 4.4 一样，扁平 → 黏土 → 像素 → 手绘。 */
const STYLE_ORDER = ["flat", "clay", "pixel", "painted"];

function styleRank(series: AvatarSeries): number {
  const rank = STYLE_ORDER.indexOf(series.style ?? "");
  return rank < 0 ? STYLE_ORDER.length : rank;
}

function backupAvatars(home: string): string | undefined {
  const source = avatarsDir(home);
  if (!existsSync(source)) return undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  // 和布局迁移的备份用同一个前缀：启动检查不会把它当成旧布局
  const target = join(home, `backup-v1-casting-${stamp}`);
  cpSync(source, target, { recursive: true, preserveTimestamps: true });
  return target;
}

/**
 * 把助手的 avatarPicks 迁进选角结果。按形象合并：同一个形象几种画风都有手选时，
 * 按扁平 → 黏土 → 像素 → 手绘取第一个非空的。只有一个角色的形象（火苗）没有可选的，丢掉；
 * 小鲸鱼这类同一角色的形象照样迁（用户在里面手选的、给助手生成的那张都在这里，第 4 步改成每个助手自己的那张以前不能丢）；
 * 指向已删系列的孤儿键丢掉。迁完写标记文件，第二次启动不再迁。
 */
export function migrateAvatarPicks(
  home: string,
  assistants: readonly Assistant[],
  series: readonly AvatarSeries[],
  casting: AvatarCastingStore,
): AvatarPicksMigrationResult {
  const marker = join(systemDir(home), MIGRATION_MARKER);
  if (existsSync(marker)) return { status: "skipped", moved: 0, dropped: 0 };
  const backupDir = backupAvatars(home);
  const byId = new Map(series.map((item) => [item.id, item]));
  const order = new Map(series.map((item, index) => [item.id, index]));
  /** 形象 → 助手 → 几个画风里的手选，取最靠前的那一个 */
  const candidates = new Map<string, Map<string, { characterId: string; series: AvatarSeries }>>();
  let dropped = 0;
  for (const assistant of assistants) {
    for (const [seriesId, characterId] of Object.entries(assistant.avatarPicks ?? {})) {
      // 只有一个角色的形象（火苗）不用选角；找不到的系列是孤儿键
      const found = byId.get(seriesId);
      if (!found || isSelfCast(found)) { dropped++; continue; }
      const castId = castKeyOf(found);
      let perAssistant = candidates.get(castId);
      if (!perAssistant) { perAssistant = new Map(); candidates.set(castId, perAssistant); }
      const previous = perAssistant.get(assistant.id);
      if (!previous || styleRank(found) < styleRank(previous.series) || (styleRank(found) === styleRank(previous.series) && (order.get(found.id) ?? 0) < (order.get(previous.series.id) ?? 0))) {
        perAssistant.set(assistant.id, { characterId, series: found });
      }
    }
  }
  let moved = 0;
  for (const [castId, perAssistant] of candidates) {
    const rows: CastingRows = {};
    for (const [assistantId, choice] of perAssistant) rows[assistantId] = { characterId: choice.characterId };
    moved += casting.mergeRows(castId, rows, true);
  }
  writeJsonAtomic(marker, { version: 1, migratedAt: new Date().toISOString(), ...(backupDir ? { backupDir } : {}), moved, dropped });
  return { status: "migrated", moved, dropped, ...(backupDir ? { backupDir } : {}) };
}
