// 选角结果：一个形象里「哪个助手演哪个角色」，选完存下来，不再每次现算。
// 前后端共用：服务端读写 HOB_HOME/avatars/casts/<形象 id>/casting.json，前端从 bootstrap 和 avatar-gen 事件里拿这一份。
// 形象 = 系列上的 cast（角色表 id）；没有角色表的系列自己就是一个形象（键是系列 id）。同一形象的几种画风共用一份。
import { castOf } from "./avatar-cast.ts";
import { castCharacterScore, pickCastCharacter, resolveSeriesPicks, type AvatarSeries } from "./avatar-series.ts";
import type { ColorId } from "./sprites.ts";
import type { Assistant } from "./types.ts";

/** 一个助手在一个形象里的选角：演哪个角色；生成的角色换到别的画风时退回哪个角色；是不是用户点出来的。 */
export interface CastingRow {
  /** 角色 id：角色表 / 这一套里的角色，或者这个助手生成的角色（gen-*，只在生成它的那一套里有） */
  characterId: string;
  /** 生成的角色在当前这一套里找不到时退回的角色（选了别的画风还能显示） */
  fallback?: string;
  /** 用户点出来的（面板、设置、工具），seed 出来的不标 */
  picked?: boolean;
}

export type CastingRows = Record<string, CastingRow>;
/** 形象 id → 选角行。 */
export type CastingRegistry = Record<string, CastingRows>;

/** 服务端写进文件、前端拿到的完整形状。 */
export interface CastingFile {
  version: 1;
  cast: string;
  rows: CastingRows;
}

/** 这个系列属于哪个形象：有角色表就是角色表 id，没有就是系列自己。 */
export function castKeyOf(series: { id: string; cast?: string }): string {
  return series.cast ?? series.id;
}

/** 一个形象的角色池：按角色表来的用整张表（没画好的也占位），否则用这一套自己的公共角色；生成的角色不进池子。 */
export function castPoolOf(series: AvatarSeries): readonly { id: string; keywords: readonly string[]; defaultColor?: ColorId }[] {
  const cast = castOf(series);
  if (cast) return cast.characters;
  return series.characters.filter((character) => !("owner" in character));
}

/**
 * 这个形象里每个助手画的就是他自己（火苗）：只有一个角色，又把助手的道具和颜色叠上去画。
 * 这种情况下没有「谁演谁」可选：选角结果不用存，新建助手不用配，换角色也无从换。
 */
export function isSelfCast(series: AvatarSeries): boolean {
  return series.supportsProps && castPoolOf(series).length <= 1;
}

type PickingAssistant = Pick<Assistant, "id" | "name" | "duty" | "dutyLong" | "instructions" | "sprite" | "primary" | "createdAt">;

/** 按今天 resolveSeriesPicks 的打分给一组助手分一次角色（不看旧的 avatarPicks）。 */
export function seedCastingRows(series: AvatarSeries, assistants: readonly PickingAssistant[]): CastingRows {
  const rows: CastingRows = {};
  const pool = [...castPoolOf(series)];
  if (!pool.length) return rows;
  const used = new Map<string, number>();
  const remaining: PickingAssistant[] = [];
  for (const assistant of assistants) {
    if (assistant.primary || assistant.id === "hob") {
      const hob = series.hob || pool[0]!.id;
      rows[assistant.id] = { characterId: hob };
      used.set(hob, (used.get(hob) ?? 0) + 1);
    } else {
      remaining.push(assistant);
    }
  }
  remaining.sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || "") || a.id.localeCompare(b.id));
  for (const assistant of remaining) {
    const id = pickCastCharacter(pool, assistant, used);
    if (!id) continue;
    rows[assistant.id] = { characterId: id };
    used.set(id, (used.get(id) ?? 0) + 1);
  }
  return rows;
}

/** 给一个新助手补一行：从现有行算谁被占了，按同样的打分避开。 */
export function nextCastingRow(series: AvatarSeries, assistant: PickingAssistant, rows: CastingRows): CastingRow | undefined {
  const pool = [...castPoolOf(series)];
  if (!pool.length) return undefined;
  if (assistant.primary || assistant.id === "hob") return { characterId: series.hob || pool[0]!.id };
  const used = new Map<string, number>();
  for (const row of Object.values(rows)) used.set(row.characterId, (used.get(row.characterId) ?? 0) + 1);
  const id = pickCastCharacter(pool, assistant, used);
  return id ? { characterId: id } : undefined;
}

/** 一个还没建出来的助手会分到哪个角色：有选角结果就按现有的算，没有就照旧现算。 */
export function draftCastingPick(
  series: AvatarSeries,
  assistants: readonly PickingAssistant[],
  draft: Pick<Assistant, "id" | "name" | "duty" | "dutyLong" | "instructions" | "sprite" | "createdAt">,
): string {
  const rows = avatarCastingOf(castKeyOf(series));
  if (!rows) return resolveSeriesPicks(series, [...assistants.filter((a) => a.id !== draft.id), { ...draft, primary: false, avatarPicks: undefined }])[draft.id] ?? series.hob;
  const next = nextCastingRow(series, { ...draft, primary: false }, rows);
  return next?.characterId ?? series.hob;
}

/* ---------------- 前端拿到的选角结果（模块级，和登记表、生成角色一样整份换） ---------------- */

let casting: Readonly<CastingRegistry> = {};

export function setAvatarCasting(value: Readonly<CastingRegistry> | undefined): void {
  casting = value ?? {};
}

export function avatarCasting(): Readonly<CastingRegistry> {
  return casting;
}

export function avatarCastingOf(castId: string | undefined): CastingRows | undefined {
  return castId ? casting[castId] : undefined;
}

export function castingRowOf(series: { id: string; cast?: string }, assistantId: string): CastingRow | undefined {
  return avatarCastingOf(castKeyOf(series))?.[assistantId];
}

/** 哪些助手是用户自己点出来的（不是 seed 的）。 */
export function pickedAssistantsOf(series: { id: string; cast?: string }): Set<string> {
  const rows = avatarCastingOf(castKeyOf(series));
  return new Set(Object.entries(rows ?? {}).filter(([, row]) => row.picked).map(([assistantId]) => assistantId));
}

/**
 * 渲染时用：一组助手在这个系列里各演哪个角色。
 * 读存下来的选角结果；只有一个角色的形象（火苗）不存选角，现算出那一个。
 * 还没拿到某个形象的选角结果（刚建出来的系列、前端还没收到事件）时退回现算，页面上不会空一片。
 */
export function displayPicks(
  series: AvatarSeries,
  assistants: readonly Pick<Assistant, "id" | "name" | "duty" | "dutyLong" | "instructions" | "sprite" | "primary" | "createdAt" | "avatarPicks">[],
): Record<string, string> {
  const rows = avatarCastingOf(castKeyOf(series));
  if (!rows) return resolveSeriesPicks(series, assistants);
  const valid = new Set(series.characters.map((character) => character.id));
  for (const character of castOf(series)?.characters ?? []) valid.add(character.id);
  const out: Record<string, string> = {};
  for (const assistant of assistants) {
    const row = rows[assistant.id];
    if (!row) continue;
    if (valid.has(row.characterId)) out[assistant.id] = row.characterId;
    else if (row.fallback && valid.has(row.fallback)) out[assistant.id] = row.fallback;
  }
  return out;
}

/** 给一个助手在这个形象里换角色（写入口用；服务端落盘，前端只读）。 */
export function castingRowForChoice(characterId: string, previous: CastingRow | undefined): CastingRow {
  const fallback = previous?.fallback && previous.fallback !== previous.characterId ? previous.fallback : undefined;
  return { characterId, ...(fallback ? { fallback } : {}), picked: true };
}

/** 生成好一个角色：选角指向它，生成的角色换画风找不到时退回原来那个角色。 */
export function castingRowForGenerated(characterId: string, previous: CastingRow | undefined, isGenerated: (id: string) => boolean): CastingRow {
  const base = previous?.fallback ?? previous?.characterId;
  const fallback = base && !isGenerated(base) && base !== characterId ? base : undefined;
  return { characterId, ...(fallback ? { fallback } : {}), picked: true };
}

/** 角色名（给测试和报告看的辅助）：这个形象里有没有这个角色。 */
export function castingKnowsCharacter(series: AvatarSeries, characterId: string): boolean {
  return series.characters.some((character) => character.id === characterId) || Boolean(castOf(series)?.characters.some((character) => character.id === characterId));
}

// 让调用方少 import 一次打分函数（seed / 补行都用它）
export { castCharacterScore };
