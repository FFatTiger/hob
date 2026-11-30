// 选角：一次模型调用读完这套系列要给哪些助手画头像，给每个助手选一个角色、一个和标志物有关的小动作。
// 提示词由代码拼（票里给的原文）；解析按 | 分四段，序号、行数、中文名和外观描述都要对上，不对就说清哪一行缺什么。
// 模型没选画风时（用户选了「让模型按描述定」）顺带写一句英文画风，放在第一行。
import { t } from "../../shared/i18n.ts";
import type { AvatarRole } from "../../shared/avatar-roles.ts";

/** 选角用的提示词（票里给的原文，不改字；{世界描述} 这类是填的地方，拼的时候换成实际内容）。 */
export const CAST_PROMPT = `用户想要一套新的头像：{世界描述}
{有参考图时：用户还附了参考图。}
画风：{画风}。
下面是要画头像的助手，每个助手一行，格式是：序号. 名字｜职责｜标志物（没有写「无」）
{助手行}
每个助手在这个世界里扮演一个角色。要求：
- 角色之间外观差别要大，缩成很小的头像也能一眼分开：轮廓、主色、特征都不要重复。
- 有标志物的，角色拿着它做一个和它有关的小动作或神态，可以夸张、搞怪（比如工具太重举不起来），每个助手的动作不一样。动作要在半身里画得下，脸仍占画面的大部分：不要拖着大件走路、全身站姿这类要画全身的动作。标志物要画得夸张地大，缩成很小的头像也看得清（比如扳手有她整个人那么高，但整个动作仍在画面里），动作里不要用 tiny、small 这类把它说小的词。没有标志物的，给一个符合角色的神态。
- 世界描述里已经指定了谁演谁的，照指定的来；没有指定的自己安排。
- 世界是一群不同的角色时，每个助手一个不同的角色；世界是同一个角色的变体（比如「同一只小幽灵，每个助手一个分身」）时，所有助手都是这个角色，差别靠动作、标志物和颜色。
输出 {n} 行，只输出这些行：
{没选画风时：第一行：用英文写画风描述，给出图模型看，只写线条、配色、质感、光影，不超过 40 个词。}
之后每个助手一行，按上面的顺序，格式是：序号|角色中文名（2 到 6 个字）|英文外观描述（一句名词短语，写是什么、主要特征，不带标志物，不超过 20 个词）|英文动作神态（一句，不超过 20 个词；有标志物的要在句子里写出这个标志物）`;

/** 选角表里的一行助手（拼提示词用）。 */
export interface CastPromptRow {
  name: string;
  duty: string;
  /** 标志物；没有就是没有（写「无」） */
  emblem?: string;
}

export interface CastPromptInput {
  /** 用户说的那一句话（世界描述） */
  world: string;
  /** 有没有附参考图 */
  refs: boolean;
  /** 画风：画风库的中文名、用户自己写的原话，或者让模型按描述定（空） */
  style?: string;
  rows: readonly CastPromptRow[];
}

/** 拼选角提示词：助手行序号从 1 起，主助手永远第 1 个；没选画风时输出行数多一行（画风那一行）。 */
export function castPrompt(input: CastPromptInput): string {
  const needStyle = !input.style;
  const rows = input.rows.map((row, index) => `${index + 1}. ${row.name}｜${row.duty || t("无")}｜${row.emblem || t("无")}`).join("\n");
  return CAST_PROMPT
    .replace("{世界描述}", input.world)
    .replace("{有参考图时：用户还附了参考图。}", input.refs ? t("用户还附了参考图。") : "")
    .replace("{画风}", input.style || t("由你按世界描述定"))
    .replace("{助手行}", rows)
    .replace("{n}", String(input.rows.length + (needStyle ? 1 : 0)))
    .replace("{没选画风时：第一行：用英文写画风描述，给出图模型看，只写线条、配色、质感、光影，不超过 40 个词。}", needStyle ? t("第一行：用英文写画风描述，给出图模型看，只写线条、配色、质感、光影，不超过 40 个词。") : "");
}

/** 中文名最多几个字。 */
export const ROLE_NAME_MAX = 6;
/** 英文外观、动作最多几个词。 */
export const ROLE_TEXT_MAX_WORDS = 20;
/** 英文画风最多几个词。 */
const STYLE_MAX_WORDS = 40;

const CJK = /[\u3400-\u9fff]/;
const ROW_LABEL = /^(?:第[一二三四五六七八九十\d]+行|输出|回答)\s*[:：]\s*/;
const INDEX = /^[（(]?\s*(\d+)\s*[)）]?\s*[.、]?\s*$/;

function clean(line: string): string {
  return line.replace(ROW_LABEL, "").replace(/^[\*\-•\s]+/, "").trim();
}

function clampWords(text: string, max: number): string {
  const words = text.replace(/[.。!！]+$/, "").trim().split(/\s+/).filter(Boolean);
  return words.length > max ? words.slice(0, max).join(" ") : words.join(" ");
}

/** 解析失败时怎么说：带上模型原话的一小段，用户看得出是哪里不对。 */
function failure(detail: string, text: string): { ok: false; error: string } {
  return { ok: false, error: t("选角失败：{detail}（回答：{answer}）", { detail, answer: text.trim().slice(0, 160) || t("空") }) };
}

export interface CastAnswerInput {
  /** 这次选角给哪些助手选（顺序就是输出的顺序） */
  assistants: readonly { id: string; name: string; hasEmblem: boolean }[];
  /** 要不要模型顺带写一句英文画风（用户没选画风、也没自己写时） */
  needStyle: boolean;
}

export type CastAnswer = { ok: true; roles: AvatarRole[]; styleEn?: string } | { ok: false; error: string };

/**
 * 解析选角的回答：第一段是序号（要对上）、然后角色中文名、英文外观、英文动作，四段用 | 分开。
 * 行数不够、段数不对、序号对不上、中文名或外观描述为空都算失败，说清哪一行缺什么；动作可以留空。
 * 要英文画风时，那一行（第一行）必须是英文，缺了算失败。超长截断（中文名 6 字、外观和动作 20 个词、画风 40 个词）。
 */
export function parseCastAnswer(text: string, input: CastAnswerInput): CastAnswer {
  const lines = text.split(/\r?\n/).map(clean).filter(Boolean);
  if (!lines.length) return failure(t("回答是空的"), text);
  let styleEn = "";
  const roles: AvatarRole[] = [];
  for (const line of lines) {
    const parts = line.split(/[|｜]/).map((part) => part.trim().replace(/^["“”'「」*]+|["“”'「」*]+$/g, ""));
    const index = parts.length > 1 ? INDEX.exec(parts[0] ?? "") : null;
    if (!index) {
      // 不是角色行：没选画风时第一行是英文画风；其余多出来的话不算失败（模型可能加了一句说明）
      const english = !CJK.test(line) && /[a-z]/i.test(line);
      if (input.needStyle && !styleEn && english) styleEn = clampWords(line.replace(/^["“”'*]+|["“”'*]+$/g, ""), STYLE_MAX_WORDS);
      continue;
    }
    const position = roles.length + 1;
    const expected = input.assistants[position - 1];
    if (!expected) return failure(t("回答里多了一行，第 {n} 行找不到对应的助手", { n: position }), text);
    if (Number(index[1]) !== position) return failure(t("第 {n} 行的序号是 {index}，应该从 1 开始按顺序", { n: position, index: Number(index[1]) }), text);
    if (parts.length !== 4) return failure(t("第 {n} 行（助手「{name}」）分了 {count} 段，应该是 4 段：序号|角色名|外观|动作", { n: position, name: expected.name, count: parts.length }), text);
    const [, name, subject, action] = parts as [string, string, string, string];
    if (!CJK.test(name)) return failure(t("第 {n} 行（助手「{name}」）没有中文的角色名", { n: position, name: expected.name }), text);
    if (!subject) return failure(t("第 {n} 行（助手「{name}」）没有英文外观描述", { n: position, name: expected.name }), text);
    roles.push({
      assistantId: expected.id,
      name: [...name.replace(/[。.!！，,、\s]+$/g, "")].slice(0, ROLE_NAME_MAX).join(""),
      subject: clampWords(subject, ROLE_TEXT_MAX_WORDS),
      action: clampWords(action, ROLE_TEXT_MAX_WORDS),
      emblem: expected.hasEmblem,
    });
  }
  if (roles.length < input.assistants.length) {
    const missing = input.assistants[roles.length]!;
    return failure(t("少了第 {n} 行，助手「{name}」还没有角色", { n: roles.length + 1, name: missing.name }), text);
  }
  if (input.needStyle && !styleEn) return failure(t("第一行没有英文的画风描述"), text);
  return { ok: true, roles, ...(styleEn ? { styleEn } : {}) };
}
