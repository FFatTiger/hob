// 自己设计一整套头像系列：填名字、类型、角色（沿用「动物」角色表 / 新想一类角色）、画风描述（可附参考图）→ 写画风（对话模型）→ 拼生成模板 →
// 先给 Hob 和另外 3 个出样图（走 296 的生成流程）→ 用户看样图、重画、改描述重来 → 画完整套 → 全部跑完进画廊。
// 沿用角色表时：写画风是两行（主体类别就是角色表的类别），样图和整套都按角色表画（主体直接用角色表里的英文描述，不写主体），
// 画好的角色不带 owner、进系列定义，助手按职责自动分到角色。
// 状态存在系列的 series.json 里（design 段），设计到一半退出下次接着做；每一步的变化通过登记表刷新推给页面。
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import {
  ANIMALS_FLAT_SERIES,
  ANIMALS_PIXEL_SERIES,
  avatarSeriesDirName,
  mergeGeneratedCharacters,
  type AvatarSeries,
  type AvatarSeriesDesign,
  type AvatarGenerationTemplate,
} from "../../shared/avatar-series.ts";
import { castById, castOf, pendingCastCharacters, type AvatarCast, type CastCharacter } from "../../shared/avatar-cast.ts";
import { t } from "../../shared/i18n.ts";
import type { Assistant, AvatarGenRun } from "../../shared/types.ts";
import { updateAssistant } from "./actions.ts";
import type { AvatarStore } from "./avatars.ts";
import { lookupFile } from "./files.ts";
import { newId } from "./ids.ts";
import { imageConfigured } from "./image.ts";
import { conversationPick } from "./models.ts";
import type { HobRuntime } from "./runtime.ts";
import { textOfContent } from "./transcript.ts";

/** 写画风用的提示词（票里给的原文，不改字）。 */
export const STYLE_PROMPT = `用户想要一套新的头像系列{refs}。
系列名：{name}。类型：{kind}。
用户的描述：{description}
这套头像会给一组助手用，每个助手一个角色。同一套里的角色属于同一类主体（比如都是动物、都是机器人），只换主体和手里的小道具，画风保持一致。
输出三行，只输出这三行：
第一行：这套角色是哪一类主体，中文，几个字，比如「动物」「小怪兽」。
第二行：用中文一句话说清画风，给之后挑角色的人看。
第三行：用英文写画风描述，给出图模型看，只写线条、配色、质感、光影，不超过 40 个词；构图、背景、尺寸另有固定要求。`;

/** 沿用角色表时写画风用的提示词（票里给的原文，不改字）：主体类别就是角色表的类别，不用模型写，只要两行。 */
export const CAST_STYLE_PROMPT = `用户想要一套新的头像系列{refs}。
系列名：{name}。类型：{kind}。
用户的描述：{description}
这套头像沿用一组现成的角色：{cast}，有 {count} 个，比如{examples}。角色不变，只换画法。
输出两行，只输出这两行：
第一行：用中文一句话说清画风，给之后看系列的人看。
第二行：用英文写画风描述，给出图模型看，只写线条、配色、质感、光影，不超过 40 个词；构图、背景、尺寸另有固定要求。`;

/** 写画风的回答解析出来的三样。 */
export interface StyleAnswer {
  /** 第一行：主体类别（中文几个字） */
  subjectClass: string;
  /** 第二行：中文画风一句话（写主体的 {style}、详情页显示） */
  style: string;
  /** 第三行：英文画风（拼进出图模板） */
  styleEn: string;
}

/** 参考图最多几张。 */
export const MAX_REFS = 3;
/** 样图：Hob 之外再给几个助手出。 */
export const SAMPLE_COUNT = 3;
/** 英文画风最多几个词（提示词要求 40，模型写长了就截）。 */
const STYLE_MAX_WORDS = 40;
/** 主体类别最多几个字。 */
const CLASS_MAX_CHARS = 8;
const CJK = /[\u3400-\u9fff]/;
const LINE_LABEL = /^(?:第[一二三]行|主体类别|类别|画风|中文画风|英文画风|英文描述|描述)\s*[:：]\s*/;
const REF_EXTS = ["webp", "png", "jpg"];

/** 去掉行首标签、序号、引号和首尾空白。 */
function cleanLine(line: string): string {
  return line.replace(LINE_LABEL, "").replace(/^[\*\-•\d.、\s]+/, "").replace(/^["“”'「」]+|["“”'「」*]+$/g, "").trim();
}

/**
 * 解析写画风的三行：按顺序取前三行（第一行中文是主体类别、第二行中文是画风、第三行英文是出图用的画风），行首的标签、序号、引号不影响。
 * 顺序不对时按内容找：英文的那行是英文画风，中文的一行是画风（两行就短的是类别）；找不到或多了对不上算失败并说清（不编默认值冒充）。
 * 英文超长截到 40 个词，类别最多 8 个字。
 */
export function parseStyleAnswer(text: string): { ok: false; error: string } | ({ ok: true } & StyleAnswer) {
  const lines = text.split(/\r?\n/).map(cleanLine).filter((line) => line && !/^[（(]?\s*[)）]$/.test(line));
  const answer = text.trim().slice(0, 120) || t("空");
  const isChinese = (line: string) => CJK.test(line);
  const isEnglish = (line: string) => !CJK.test(line) && /[a-z]/i.test(line);
  let classLine = "";
  let styleLine = "";
  let englishLine = "";
  if (lines.length >= 3 && isChinese(lines[0]!) && isChinese(lines[1]!) && isEnglish(lines[2]!)) {
    [classLine, styleLine, englishLine] = lines as [string, string, string];
  } else {
    const chinese = lines.filter(isChinese);
    englishLine = lines.find(isEnglish) ?? "";
    if (chinese.length === 2) [classLine, styleLine] = chinese;
    else if (chinese.length === 1) [styleLine] = chinese;
    else if (chinese.length > 2) return { ok: false, error: t("写画风失败：回答里的中文超过了三行里的两行，分不清哪行是主体类别、哪行是画风（回答：{answer}）", { answer }) };
  }
  if (!styleLine) return { ok: false, error: t("写画风失败：回答里没有中文的主体类别和画风（回答：{answer}）", { answer }) };
  if (!englishLine) return { ok: false, error: t("写画风失败：回答里没有英文的画风描述（回答：{answer}）", { answer }) };
  const subjectClass = classLine.replace(/[，,。.\s]+$/g, "").replace(/["“”'」]+$/, "").slice(0, CLASS_MAX_CHARS);
  const style = styleLine.replace(/[。.!！]+$/, "").replace(/["“”'」]+$/, "").slice(0, 60);
  const words = englishLine.replace(/[.。!！]+$/, "").split(/\s+/);
  const styleEn = (words.length > STYLE_MAX_WORDS ? words.slice(0, STYLE_MAX_WORDS) : words).join(" ");
  return { ok: true, subjectClass, style, styleEn };
}

/**
 * 沿用角色表时解析写画风的两行：按顺序取前两行（中文是画风、英文是出图用的画风），行首的标签、序号、引号不影响；
 * 顺序不对时按内容找。中文不是正好一行、或没有英文，都算失败并说清（不编默认值冒充）。英文超长截到 40 个词。
 */
export function parseCastStyleAnswer(text: string): { ok: false; error: string } | ({ ok: true } & Pick<StyleAnswer, "style" | "styleEn">) {
  const lines = text.split(/\r?\n/).map(cleanLine).filter((line) => line && !/^[（(]?\s*[)）]$/.test(line));
  const answer = text.trim().slice(0, 120) || t("空");
  const isChinese = (line: string) => CJK.test(line);
  const isEnglish = (line: string) => !CJK.test(line) && /[a-z]/i.test(line);
  let styleLine = "";
  let englishLine = "";
  if (lines.length >= 2 && isChinese(lines[0]!) && isEnglish(lines[1]!)) {
    [styleLine, englishLine] = lines as [string, string];
  } else {
    const chinese = lines.filter(isChinese);
    englishLine = lines.find(isEnglish) ?? "";
    if (chinese.length > 1) return { ok: false, error: t("写画风失败：回答里的中文不止一行，分不清哪行是画风（回答：{answer}）", { answer }) };
    [styleLine] = chinese;
  }
  if (!styleLine) return { ok: false, error: t("写画风失败：回答里没有中文的画风（回答：{answer}）", { answer }) };
  if (!englishLine) return { ok: false, error: t("写画风失败：回答里没有英文的画风描述（回答：{answer}）", { answer }) };
  const style = styleLine.replace(/[。.!！]+$/, "").replace(/["“”'」]+$/, "").slice(0, 60);
  const words = englishLine.replace(/[.。!！]+$/, "").split(/\s+/);
  const styleEn = (words.length > STYLE_MAX_WORDS ? words.slice(0, STYLE_MAX_WORDS) : words).join(" ");
  return { ok: true, style, styleEn };
}

/** 骨架里「画风那一句」：像素系列和插画系列各一处，拼模板时只换它。 */
const IMAGE_FLAT_WORDS: [string, string][] = [
  ["a flat vector-style illustration of {subject}", "an illustration of {subject}"],
  [", bold simple shapes, clean outlines, soft shading, a small harmonious palette.", "."],
];

const STYLE_SENTENCES: Record<"pixel" | "image", { find: string; replace: (styleEn: string) => string }> = {
  pixel: {
    find: "Style: classic clean pixel art, one-pixel very dark brown outline around the whole silhouette, flat colors, no gradients, no dithering, no anti-aliasing, at most 7 colors total. Cute, friendly, simple.",
    replace: (styleEn) => `Style: ${styleEn}. Keep a one-pixel very dark brown outline around the whole silhouette, flat colors, no gradients, no dithering, no anti-aliasing, at most 7 colors total. Cute, friendly, simple.`,
  },
  image: {
    find: "Style: flat illustration, consistent with the reference images.",
    replace: (styleEn) => `Style: ${styleEn}, consistent with the reference images.`,
  },
};

/**
 * 拼生成模板：固定骨架 + 模型写的英文画风。像素系列用 animals-pixel 那份骨架（网格、2×2 眼睛、眼睛四周留脸、描边、
 * 颜色数、品红背景原样保留，只换画风那一句），插画系列用 animals-flat 那份。网格大小、眼睛检查、颜色上限在骨架和代码里定死，
 * 用户和模型都改不了。style（中文画风）由调用方填。
 */
export function designTemplate(kind: "pixel" | "image", styleEn: string, subjectClass: string): AvatarGenerationTemplate {
  const base = kind === "pixel" ? ANIMALS_PIXEL_SERIES.generation! : ANIMALS_FLAT_SERIES.generation!;
  const sentence = STYLE_SENTENCES[kind];
  if (!base.prompt.includes(sentence.find)) throw new Error(t("生成模板的骨架变了，拼不出画风那一句。"));
  let prompt = base.prompt.replace(sentence.find, sentence.replace(styleEn));
  // 插画骨架借的是扁平那套，主请求里还写着扁平的画法；不去掉会和新画风打架
  if (kind === "image") {
    for (const [find, replace] of IMAGE_FLAT_WORDS) {
      if (!prompt.includes(find)) throw new Error(t("生成模板的骨架变了，拼不出画风那一句。"));
      prompt = prompt.replace(find, replace);
    }
  }
  return { style: "", prompt, refs: [], background: base.background, ...(subjectClass ? { subjectClass } : {}) };
}

/** 一套自己设计的系列的初始定义（还没有角色）。像素系列的网格、描边色照像素动物那套定死。沿用角色表时 hob 就是角色表里主助手的那个角色。 */
export function newDesignedSeries(id: string, input: { name: string; kind: "pixel" | "image"; description: string; refs: string[]; cast?: AvatarCast; createdAt: string }): AvatarSeries {
  const design: AvatarSeriesDesign = { status: "draft", description: input.description, refs: input.refs, createdAt: input.createdAt };
  const common = { id, name: input.name, hob: input.cast?.hob ?? "", supportsProps: false, origin: { source: "user" as const }, design, characters: [], ...(input.cast ? { cast: input.cast.id } : {}) };
  if (input.kind === "pixel") {
    const base = ANIMALS_PIXEL_SERIES;
    return { ...common, kind: "pixel", size: base.size, ink: base.ink, colorSlots: {} } as unknown as AvatarSeries;
  }
  return { ...common, kind: "image" } as unknown as AvatarSeries;
}

export function newUserSeriesId(): string {
  return newId("user-");
}

export interface DesignInput {
  name?: unknown;
  kind?: unknown;
  description?: unknown;
  refs?: unknown;
  /** 沿用哪张角色表（如 animals）；null 是新想一类角色；没写就照旧（新开一套时也是新想） */
  cast?: unknown;
}

/** 校验设计表单：名字、类型、描述；参考图最多 3 张；角色表要存在。 */
export function checkDesignInput(input: DesignInput): { ok: true; name: string; kind: "pixel" | "image"; description: string; refs: string[]; cast?: AvatarCast } | { ok: false; error: string } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) return { ok: false, error: t("系列名不能为空。") };
  if (name.length > 30) return { ok: false, error: t("系列名最多 30 个字。") };
  if (input.kind !== "pixel" && input.kind !== "image") return { ok: false, error: t("类型要是像素头像或插画头像。") };
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (!description) return { ok: false, error: t("画风描述不能为空。") };
  if (description.length > 2000) return { ok: false, error: t("画风描述最多 2000 个字。") };
  const refs = Array.isArray(input.refs) ? input.refs.filter((ref): ref is string => typeof ref === "string") : [];
  if (refs.length > MAX_REFS) return { ok: false, error: t("参考图最多 {n} 张。", { n: MAX_REFS }) };
  if (input.cast !== undefined && input.cast !== null) {
    const cast = typeof input.cast === "string" ? castById(input.cast) : undefined;
    if (!cast) return { ok: false, error: t("角色表不存在。") };
    return { ok: true, name, kind: input.kind, description, refs, cast };
  }
  return { ok: true, name, kind: input.kind, description, refs };
}

/** 查默认对话模型用的空助手。 */
const BLANK_ASSISTANT: Assistant = { id: "", name: "", duty: "", sprite: "hob", primary: false, pinned: false, hidden: false, notify: true, createdAt: "" };

export class AvatarSeriesDesigner {
  constructor(private readonly runtime: HobRuntime, private readonly avatars: AvatarStore) {
    runtime.avatarGen.onFinish = (run) => this.runFinished(run);
  }

  /** 系列的定义（series.json）并上旁边生成的角色（gen-*.json）：设计流程里看到的始终是完整的。 */
  private read(id: string): AvatarSeries | undefined {
    const raw = this.avatars.readSeries(id);
    return raw ? mergeGeneratedCharacters(raw, this.avatars.list()) : undefined;
  }

  /** 只写定义：生成的角色各有自己的文件，不并进 series.json。 */
  private write(series: AvatarSeries): void {
    const { characters, ...rest } = series;
    this.avatars.writeSeries({ ...rest, characters: characters.filter((c) => !("owner" in c)) } as AvatarSeries);
    this.runtime.avatarSeries.refresh();
  }

  /** 设计到一半的那套（画廊里点「设计一套新系列」时先看看有没有接着做的）。 */
  draft(): AvatarSeries | undefined {
    return this.runtime.avatarSeries.list().find((series) => series.design?.status === "draft");
  }

  /** 出图和写画风的前提：图像生成配了；要写画风（新开、重来、重试）时默认对话模型也要有。没有就返回原因。 */
  private cannotGenerateReason(needModel = true): string | undefined {
    if (!imageConfigured(this.runtime.settings.settings.image)) return t("设计系列要用图像生成，还没配置：请在「设置 → 图像生成」中配置。");
    if (!needModel) return undefined;
    try {
      conversationPick(this.runtime.settings.settings.models, BLANK_ASSISTANT);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * 开始设计：建系列目录和 series.json，参考图拷进来，然后写画风（异步，结果推事件）。
   * 返回建好的系列；写画风的进度在 design 里看。
   */
  start(input: DesignInput): { series?: AvatarSeries; error?: string; status?: number } {
    const checked = checkDesignInput(input);
    if (!checked.ok) return { error: checked.error, status: 400 };
    const reason = this.cannotGenerateReason();
    if (reason) return { error: reason, status: 400 };
    const id = newUserSeriesId();
    const series = newDesignedSeries(id, { ...checked, createdAt: new Date().toISOString() });
    const refs = this.copyRefs(id, checked.refs);
    if (refs.error) return { error: refs.error, status: 400 };
    series.design = { ...(series.design as AvatarSeriesDesign), refs: refs.paths };
    this.avatars.writeSeries(series);
    this.runtime.avatarSeries.refresh();
    void this.writeStyle(id);
    return { series: this.read(id) };
  }

  /** 改描述重来：回到第 1 步，已生成的样图丢掉（角色、过程、每个助手在这个系列里的选择）。角色那项没重填就照旧。 */
  restart(id: string, input: DesignInput): { series?: AvatarSeries; error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.origin?.source !== "user" || series.design?.status !== "draft") return { error: t("这套系列不在设计中。"), status: 400 };
    const design = series.design;
    const castId = input.cast === undefined ? series.cast : input.cast;
    const checked = checkDesignInput({ name: input.name ?? series.name, kind: input.kind ?? series.kind, description: input.description ?? design.description, refs: input.refs ?? design.refs, cast: castId === undefined ? null : castId });
    if (!checked.ok) return { error: checked.error, status: 400 };
    const reason = this.cannotGenerateReason();
    if (reason) return { error: reason, status: 400 };
    this.dropSamples(series);
    // 参考图换了就重新拷；没换沿用系列目录里已有的
    const refsChanged = input.refs !== undefined && JSON.stringify(input.refs) !== JSON.stringify(design.refs);
    const refs = refsChanged ? this.copyRefs(id, checked.refs) : { paths: checked.refs, error: undefined as string | undefined };
    if (refs.error) return { error: refs.error, status: 400 };
    this.write({ ...newDesignedSeries(id, { name: checked.name, kind: checked.kind, description: checked.description, refs: refs.paths, cast: checked.cast, createdAt: design.createdAt }) });
    void this.writeStyle(id);
    return { series: this.read(id) };
  }

  /**
   * 单独重画一个样图：新开一个 run（auto：出来就换上）。按角色表来的系列重画的是角色表里的角色（整套进画廊以后也能重画没画好的），
   * 那时按 character 给；别的按 assistantId 给。
   */
  redraw(id: string, target: { assistantId?: unknown; character?: unknown }): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series) return { error: t("这套系列不在设计中。"), status: 400 };
    if (castOf(series) && target.character !== undefined) return this.redrawCharacter(id, target.character);
    if (series.design?.status !== "draft") return { error: t("这套系列不在设计中。"), status: 400 };
    if (typeof target.assistantId !== "string" || !this.runtime.store.assistant(target.assistantId)) return { error: t("助手不存在。"), status: 404 };
    if (!series.generation) return { error: t("先等画风写出来。"), status: 400 };
    const started = this.runtime.avatarGen.start(id, [target.assistantId], { auto: true });
    return started.error ? { error: started.error, status: started.status } : {};
  }

  /** 按角色表重画一个角色（没画好的、或者看着不满意的）：不写主体，直接出图。 */
  redrawCharacter(id: string, characterId: unknown): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series) return { error: t("这套系列不在设计中。"), status: 400 };
    const cast = castOf(series);
    if (!cast) return { error: t("这套系列没有角色表，不能按角色表画。"), status: 400 };
    if (typeof characterId !== "string" || !cast.characters.some((c) => c.id === characterId)) return { error: t("角色表里没有这个角色。"), status: 400 };
    if (!series.generation) return { error: t("先等画风写出来。"), status: 400 };
    const started = this.runtime.avatarGen.startCast(id, [characterId], { auto: true });
    return started.error ? { error: started.error, status: started.status } : {};
  }

  /** 画完整套：按角色表来的系列把角色表里剩下的角色都排队；别的系列把剩下没有角色的助手都排队；全部跑完（有失败的也算）进画廊。 */
  generateAll(id: string): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft") return { error: t("这套系列不在设计中。"), status: 400 };
    if (!series.generation || !series.hob) return { error: t("先等主助手的样图出来。"), status: 400 };
    const cast = castOf(series);
    const reason = this.cannotGenerateReason(!cast);
    if (reason) return { error: reason, status: 400 };
    const started = cast
      ? this.runtime.avatarGen.startCast(id, pendingCastCharacters(series), { auto: true })
      : this.runtime.avatarGen.start(id, this.assistantsWithoutCharacter(series).map((a) => a.id), { auto: true });
    if (started.error) return { error: started.error, status: started.status };
    this.write({ ...series, design: { ...series.design, generateAll: true } });
    if (!started.runs.length) this.markReady(id);
    return {};
  }

  /** 样图看着行，直接收工（剩下没生成的助手以后在详情页按需生成）。 */
  finish(id: string): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft") return { error: t("这套系列不在设计中。"), status: 400 };
    if (!series.hob) return { error: t("先等主助手的样图出来。"), status: 400 };
    this.markReady(id);
    return {};
  }

  /** 重试写画风（上一次失败以后）。 */
  retryStyle(id: string): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft" || series.generation) return { error: t("这套系列的画风已经写好了。"), status: 400 };
    if (series.design.step === "style") return { error: t("正在写画风。"), status: 409 };
    const reason = this.cannotGenerateReason();
    if (reason) return { error: reason, status: 400 };
    void this.writeStyle(id);
    return {};
  }

  /** 写画风：用默认的对话模型调一次，照提示词原文；失败把原因记在 design 上，页面能重试。 */
  private async writeStyle(id: string): Promise<void> {
    const series = this.read(id);
    if (!series || !series.design) return;
    this.write({ ...series, design: { ...series.design, step: "style", error: undefined } });
    let failure: string | undefined;
    try {
      const answer = await this.askStyle(series);
      if (!answer.ok) failure = answer.error;
      else {
        const current = this.read(id);
        if (!current || !current.design) return;
        const template = designTemplate(current.kind === "pixel" ? "pixel" : "image", answer.styleEn, answer.subjectClass);
        this.write({ ...current, generation: { ...template, style: answer.style }, design: { ...current.design, step: undefined } });
        // 第 2 步：先给 Hob 出样图，通过了再给另外 3 个助手出（按角色表来的：先画主助手那个角色，跑完再画另外 3 个角色）
        const cast = castOf(current);
        const started = cast
          ? this.runtime.avatarGen.startCast(id, [cast.hob], { auto: true })
          : this.runtime.avatarGen.start(id, ["hob"], { auto: true });
        if (started.error) failure = started.error;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (!failure) return;
    const current = this.read(id);
    if (current?.design) this.write({ ...current, design: { ...current.design, step: undefined, error: failure } });
  }

  private async askStyle(series: AvatarSeries): Promise<{ ok: false; error: string } | ({ ok: true } & StyleAnswer)> {
    const design = series.design!;
    const cast = castOf(series);
    const ref = conversationPick(this.runtime.settings.settings.models, BLANK_ASSISTANT).ref;
    const model = await this.runtime.pi.model(ref);
    const piRuntime = await this.runtime.pi.runtime();
    const fill = (template: string) => template
      .replace("{refs}", design.refs.length ? t("，还附了参考图") : "")
      .replace("{name}", series.name)
      .replace("{kind}", series.kind === "pixel" ? t("像素头像") : t("插画头像"))
      .replace("{description}", design.description);
    const prompt = cast
      ? fill(CAST_STYLE_PROMPT)
        .replace("{cast}", cast.name)
        .replace("{count}", String(cast.characters.length))
        .replace("{examples}", cast.characters.slice(0, 4).map((character) => character.name).join("、"))
      : fill(STYLE_PROMPT);
    const response = await piRuntime.completeSimple(
      model,
      { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      { reasoning: "off", maxTokens: cast ? 200 : 300, signal: AbortSignal.timeout(60_000), disableContinuation: true } as unknown as Parameters<typeof piRuntime.completeSimple>[2],
    );
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      return { ok: false, error: t("写画风失败：{reason}", { reason: response.errorMessage || (response.stopReason === "aborted" ? t("60 秒内没有回答") : t("模型没有给出回答")) }) };
    }
    if (!cast) return parseStyleAnswer(textOfContent(response.content));
    // 沿用角色表：主体类别就是角色表的类别
    const answer = parseCastStyleAnswer(textOfContent(response.content));
    return answer.ok ? { ok: true, subjectClass: cast.name, style: answer.style, styleEn: answer.styleEn } : answer;
  }

  /**
   * 一个 run 跑完：Hob 的样图出来了就把它定成主角（后面的样图带上它当参考）、接着给另外 3 个助手出；
   * 按角色表来的：主助手那个角色跑完（过没过都算）就排另外 3 个角色，只排一次，之后重画由用户点；
   * 点了「画完整套」的都跑完了就进画廊。
   */
  private runFinished(run: AvatarGenRun): void {
    const series = this.read(run.seriesId);
    if (!series || series.design?.status !== "draft") return;
    const cast = castOf(series);
    if (cast) {
      if (!series.design.generateAll && run.castCharacter === cast.hob && !series.design.sampled) {
        const drawn = series.characters.some((c) => c.id === cast.hob);
        this.write({ ...series, generation: series.generation && drawn ? { ...series.generation, refs: [cast.hob] } : series.generation, design: { ...series.design, sampled: true } });
        this.runtime.avatarGen.startCast(series.id, this.sampleCharacters(cast, series).map((character) => character.id), { auto: true });
        return;
      }
      this.settle(run.seriesId);
      return;
    }
    if (run.status === "done" && run.characterId && run.assistantId === "hob" && !series.hob) {
      const template = series.generation;
      if (!template) return;
      this.write({ ...series, hob: run.characterId, generation: { ...template, refs: [run.characterId] } });
      for (const assistant of this.sampleAssistants(series)) this.runtime.avatarGen.start(series.id, [assistant.id], { auto: true });
      return;
    }
    this.settle(run.seriesId);
  }

  /** 这套系列没有在跑的生成了：点了「给所有助手生成」就进画廊。 */
  private settle(id: string): void {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft" || !series.design.generateAll) return;
    if (this.runtime.avatarGen.runningCount(id) > 0) return;
    this.markReady(id);
  }

  /** 重启后：还在跑的生成已经标成失败了，设计流程按磁盘上的状态接着走。 */
  recover(): void {
    for (const series of this.runtime.avatarSeries.list()) {
      if (series.design?.status !== "draft") continue;
      if (series.design.step === "style") this.write({ ...series, design: { ...series.design, step: undefined, error: t("Hob 重启，写画风中断了") } });
      else this.settle(series.id);
    }
  }

  /** 样图阶段除了 Hob 还给谁出：还没出过的普通助手，没收起的在前，按左栏顺序取前几个。 */
  private sampleAssistants(series: AvatarSeries): Assistant[] {
    return this.assistantsWithoutCharacter(series).filter((a) => !a.primary).slice(0, SAMPLE_COUNT);
  }

  /** 按角色表出样图：除了主助手那个角色，按角色表顺序取前几个还没画好的。 */
  private sampleCharacters(cast: AvatarCast, series: AvatarSeries): CastCharacter[] {
    const drawn = new Set(series.characters.map((c) => c.id));
    return cast.characters.filter((c) => c.id !== cast.hob && !drawn.has(c.id)).slice(0, SAMPLE_COUNT);
  }

  private assistantsWithoutCharacter(series: AvatarSeries): Assistant[] {
    const taken = new Set(series.characters.flatMap((c) => ((c as { owner?: string }).owner ? [(c as { owner?: string }).owner!] : [])));
    return this.runtime.store.assistants()
      .filter((a) => !taken.has(a.id))
      .sort((a, b) => Number(a.hidden) - Number(b.hidden) || (a.listOrder ?? 1e9) - (b.listOrder ?? 1e9) || a.createdAt.localeCompare(b.createdAt));
  }

  private markReady(id: string): void {
    const series = this.read(id);
    if (!series || !series.design) return;
    this.write({ ...series, design: { ...series.design, status: "ready", step: undefined, generateAll: undefined } });
    // 每个样图记成它的助手在这个系列里的选择（run 标了 auto 的完成时已经记过，这里补齐重启前没记上的）
    void this.acceptAll(series);
  }

  private async acceptAll(series: AvatarSeries): Promise<void> {
    for (const character of series.characters) {
      const owner = (character as { owner?: string }).owner;
      const assistant = owner ? this.runtime.store.assistant(owner) : undefined;
      if (!assistant || assistant.avatarPicks?.[series.id] === character.id) continue;
      await updateAssistant(this.runtime, assistant.id, { avatarPicks: { [series.id]: character.id } });
    }
  }

  /** 丢掉样图：角色（json 和图）、生成过程，还有每个助手在这个系列里的选择；series.json 和参考图留着。 */
  private dropSamples(series: AvatarSeries): void {
    const dir = this.avatars.seriesDir(series.id);
    if (existsSync(dir)) {
      for (const file of readdirSync(dir)) {
        const path = join(dir, file);
        if (file === "series.json" || /^ref-\d+\./.test(file)) continue;
        if (statSync(path).isDirectory()) rmSync(path, { recursive: true, force: true });
        else rmSync(path);
      }
    }
    for (const entry of [...this.avatars.list()]) {
      if (entry.seriesId === series.id) this.avatars.remove(series.id, entry.id);
    }
    for (const assistant of this.runtime.store.assistants()) {
      if (assistant.avatarPicks?.[series.id]) void updateAssistant(this.runtime, assistant.id, { avatarPicks: { [series.id]: null } });
    }
  }

  /** 参考图从上传目录拷进系列目录（ref-<n>.<ext>）；只收 Hob 数据目录里能读到的图片路径。返回页面能读的路径。 */
  private copyRefs(seriesId: string, refs: string[]): { paths: string[]; error?: string } {
    const out: string[] = [];
    for (const ref of refs.slice(0, MAX_REFS)) {
      const lookup = lookupFile(this.runtime.home, ref, []);
      if (!lookup.ok) return { paths: [], error: t("参考图读不到：要先用上传接口传上来。") };
      const ext = extname(ref).toLowerCase().replace(/^\./, "").replace(/^jpeg$/, "jpg");
      if (!REF_EXTS.includes(ext)) return { paths: [], error: t("参考图只认 webp / png / jpg。") };
      const name = `ref-${out.length + 1}.${ext}`;
      const target = this.avatars.refFile(seriesId, out.length + 1, ext);
      mkdirSync(join(target, ".."), { recursive: true });
      copyFileSync(lookup.info.path, target);
      out.push(`/api/avatars/${avatarSeriesDirName(seriesId)}/${name}`);
    }
    return { paths: out };
  }
}
