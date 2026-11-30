// 为映射不上的助手生成头像：写主体（对话模型）→ 出图（设置里的图像生成，带 2 到 3 个已有角色当风格参考）→
// 规整（avatar-normalize.ts）→ 检查（avatar-check.ts）→ 不通过带着原因重画，最多 3 次。
// 按角色表画的（设计新系列选了「沿用动物」、给没画好的角色重画）不写主体：主体就是角色表里的英文描述，角色是定的，第 3 次不换主体。
// 在服务端跑，和页面开没开无关；几个助手并发（最多 2 个），每一步的状态和产物通过 avatar-gen 事件推给页面。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assistantColorOf,
  avatarName,
  avatarSeriesDirName,
  getAvatarSeries,
  hasCastFlow,
  resolveSeriesPicks,
  type AvatarSeries,
  type GeneratedAvatarCharacter,
  type ImageAvatarCharacter,
  type PixelAvatarCharacter,
  type PixelAvatarSeries,
} from "../../shared/avatar-series.ts";
import { castOf, type CastCharacter } from "../../shared/avatar-cast.ts";
import { castingRowForGenerated } from "../../shared/avatar-casting.ts";
import type { AvatarRole } from "../../shared/avatar-roles.ts";
import { lookOf } from "../../shared/look.ts";
import { faceById } from "../../shared/faces.ts";
import { t } from "../../shared/i18n.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { Assistant, AvatarGenAttempt, AvatarGenRun, AvatarGenView, CustomProp } from "../../shared/types.ts";
import { castFlowOf } from "./avatar-cast-plan.ts";
import { checkImageAvatar, checkPixelAvatar, failureReason } from "./avatar-check.ts";
import { castImagePrompt } from "./avatar-prompt.ts";
import { NormalizeError, decodeImage, encodeWebp, normalizeImage, normalizePixel, renderPixelArtPng, type Raster } from "./avatar-normalize.ts";
import { updateAssistant } from "./actions.ts";
import { cacheDir } from "./config.ts";
import { generateImage, imageConfigured, type ImageContext } from "./image.ts";
import { newId } from "./ids.ts";
import { NoModelError, conversationPick } from "./models.ts";
import type { HobRuntime } from "./runtime.ts";
import { textOfContent } from "./transcript.ts";

/** 同时生成几个（出图是等网络，不占内存，但别一次打太多请求）。 */
export const MAX_CONCURRENT = 2;
/** 不通过最多重画几次（含第一次）。 */
export const MAX_ATTEMPTS = 3;
/** 写主体那一句最多几个词。 */
const SUBJECT_MAX_WORDS = 25;
/** 中文短名最多几个字（提示词要求 2 到 6 个，模型写长了就截）。 */
const SHORT_NAME_MAX = 6;

/** 查默认对话模型用的空助手（不看助手自己的模型）。 */
const BLANK_ASSISTANT: Assistant = { id: "", name: "", duty: "", sprite: "hob", primary: false, pinned: false, hidden: false, notify: true, createdAt: "" };

/** 写主体用的提示词（票里给的原文，不改字；真实评测后用户同意改成两行输出的这一版）。 */
export const SUBJECT_PROMPT = `你在为一套头像系列补一个角色。
系列：{series}。画风：{style}。
这套里已有的角色：{existing}。
要补的助手叫「{name}」，职责：{duty}。{custom}
选一个和这套系列同一类的主体（比如这是动物系列就选一种动物），不要和已有角色重复，最好让人一看就能联想到这个助手是做什么的；可以带一件和职责有关的小道具，道具要小，不能挡住脸和眼睛。
头像的眼睛会上下左右看，所以眼睛四周要留一圈干净的单色脸：和职责有关的配饰放在头顶、耳朵或手里的道具上，眼睛附近不戴东西（比如眼镜、护目镜、帽檐），也不画条纹、斑块。
输出两行，只输出这两行：
第一行：这个角色的中文短名，2 到 6 个字。
第二行：一句英文名词短语，描述这个角色的外观（是什么、主要颜色、道具），不超过 25 个词。`;

/** 第 3 次重画前换主体时，接在写主体提示词后面的一段（票里给的原文，不改字）。 */
export const SUBJECT_SWITCH_PROMPT = `上一个主体是「{previousName}」（{previousSubject}），画了两次，眼睛四周都不够空，眼睛动不起来。换一个主体，这次让眼睛四周留出更多干净的脸。`;

export interface AvatarGenManagerOptions {
  /** 测试注入假的服务商接口（出图） */
  fetchImpl?: typeof fetch;
  /** 前端静态目录（dist/web）：图片系列已有角色的图在这里，出图时当风格参考 */
  webDir?: string;
}

/** 写主体 parsed：中文短名（没有就退回英文描述）和出图用的英文描述。 */
export interface Subject {
  ok: true;
  shortName: string;
  subject: string;
}

/** 开始生成时多带的选项。 */
export interface AvatarGenStartOptions {
  /** 生成好自动换上（新建助手自动配头像、设计新系列时的样图） */
  auto?: boolean;
  /** 新流程：这一次用哪张选角表（插件装的系列落不了盘、新助手刚选好的角色，从这里传） */
  roles?: AvatarRole[];
}

const CJK = /[\u3400-\u9fff]/;
const LINE_LABEL = /^(?:第[一二两]\行|中文短名|短名|名字|英文描述|英文短语|英文名|外观|描述)\s*[:：]\s*/;

/**
 * 解析模型的回答：含中文的那一行是短名，另一行是英文描述（出图只用它）。
 * 带了多余内容就取对应的那一行；超长截断；空的当失败（不编一个默认值冒充）。
 * 没有英文描述算失败；只缺中文短名时短名退回用英文描述，不算失败。
 */
export function parseSubjectAnswer(text: string): { ok: false; error: string } | ({ ok: true } & Subject) {
  const lines = text.split(/\r?\n/).map((line) => line.replace(LINE_LABEL, "").replace(/^[\*\-•\d.、\s]+/, "").replace(/^["“”'「」]+|["“”'「」]+$/g, "").trim()).filter((line) => line && !/^[（(]?\s*[)）]$/.test(line));
  const cleanEnglish = (line: string): string => {
    const unquoted = line.replace(/[.。!！]+$/, "").trim();
    const words = unquoted.split(/\s+/);
    return words.length > SUBJECT_MAX_WORDS ? words.slice(0, SUBJECT_MAX_WORDS).join(" ") : unquoted;
  };
  let shortName = "";
  let subject = "";
  for (const line of lines) {
    if (CJK.test(line)) {
      if (!shortName) shortName = line.replace(/[。.!！，,、\s]+$/g, "").slice(0, SHORT_NAME_MAX);
    } else if (!subject && /[a-z]/i.test(line)) {
      subject = cleanEnglish(line);
    }
  }
  if (!subject) return { ok: false, error: t("写主体失败：模型没有给出英文描述（回答：{answer}）", { answer: text.trim().slice(0, 120) || t("空") }) };
  return { ok: true, shortName: shortName || subject, subject };
}

/** 颜色的名字，显示时再翻。 */
const NAMED_COLORS: [() => string, [number, number, number]][] = [
  [() => t("红"), [220, 40, 40]], [() => t("橙"), [240, 130, 30]], [() => t("黄"), [250, 210, 40]], [() => t("绿"), [60, 170, 70]], [() => t("青"), [40, 180, 180]],
  [() => t("蓝"), [50, 110, 230]], [() => t("紫"), [150, 60, 210]], [() => t("粉"), [245, 130, 180]], [() => t("棕"), [130, 80, 40]], [() => t("灰"), [140, 140, 140]],
  [() => t("黑"), [20, 20, 20]], [() => t("白"), [245, 245, 245]], [() => t("米白"), [240, 230, 200]],
];

/** 自画道具的说明：画里没存文字，只能照像素说：多大、什么颜色、画在火苗的哪儿。 */
export function describeCustomProp(prop: CustomProp | undefined): string {
  if (!prop) return "";
  const rows = prop.art ?? [];
  let x0 = 16, y0 = 16, x1 = -1, y1 = -1;
  const counts = new Map<string, number>();
  rows.forEach((row, y) => [...(row ?? "")].forEach((ch, x) => {
    if (!ch || ch === ".") return;
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    if (ch !== "k") counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }));
  const names = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([key]) => {
    const hex = prop.pal?.[key];
    if (!hex) return key;
    const rgb: [number, number, number] = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
    let best = NAMED_COLORS[0]!;
    for (const entry of NAMED_COLORS) {
      const d = (c: [number, number, number]) => Math.abs(c[0] - rgb[0]) + Math.abs(c[1] - rgb[1]) + Math.abs(c[2] - rgb[2]);
      if (d(entry[1]) < d(best[1])) best = entry;
    }
    return best[0]();
  });
  const where = prop.dx === 2 ? t("头顶上") : t("身侧");
  const size = x1 >= 0 ? t("大约 {w}×{h} 像素", { w: x1 - x0 + 1, h: y1 - y0 + 1 }) : "";
  return t("一件 16×16 像素的自画小道具，{size}，颜色是{colors}，画在火苗的{where}", { size, colors: names.join("、") || t("深色"), where });
}

export class AvatarGenManager {
  private runs = new Map<string, AvatarGenRun>();
  private queue: string[] = [];
  private active = 0;
  private options: AvatarGenManagerOptions;
  /** 一个 run 跑完（成功或失败）后告诉设计流程：样图出来了好接着排下一个，排队的都跑完了进画廊 */
  onFinish?: (run: AvatarGenRun) => void;

  constructor(private readonly runtime: HobRuntime, options: AvatarGenManagerOptions = {}) {
    this.options = options;
    for (const run of runtime.avatars.runs()) this.runs.set(run.id, run);
  }

  setWebDir(webDir: string | undefined): void {
    this.options.webDir = webDir;
  }

  /** 重启后还在跑的生成接不上：标为失败，原因写明；角色和过程记录都还在。 */
  recover(): AvatarGenRun[] {
    const interrupted: AvatarGenRun[] = [];
    for (const [id, run] of this.runs) {
      if (run.status !== "running") continue;
      const failed: AvatarGenRun = { ...run, status: "failed", step: undefined, error: t("Hob 重启，生成中断了"), endedAt: new Date().toISOString() };
      this.runs.set(id, failed);
      this.runtime.avatars.saveRun(failed);
      interrupted.push(failed);
    }
    return interrupted;
  }

  view(): AvatarGenView {
    const runs = [...this.runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    // 第一次打开时把登记过的形象都补一份选角（第一次用到的形象 seed，之后不再现算）
    this.runtime.casting.ensureAll(this.runtime.store.assistants());
    return { generated: [...this.runtime.avatars.list()], runs, ...this.runtime.avatarSeries.view(), casting: this.runtime.casting.snapshot() };
  }

  /** 还在跑的 run 数（设计流程用它判断排队的都跑完没有）。 */
  runningCount(seriesId: string): number {
    return [...this.runs.values()].filter((run) => run.seriesId === seriesId && run.status === "running").length;
  }

  run(id: string): AvatarGenRun | undefined {
    return this.runs.get(id);
  }

  /** 这套系列的全部 run（新的在前）。 */
  runsOf(seriesId: string): AvatarGenRun[] {
    return [...this.runs.values()].filter((run) => run.seriesId === seriesId).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /** 新流程里这个助手在这套系列里最新的那次 run（定基准时拿主助手那张用）。 */
  latestRoleRun(seriesId: string, assistantId: string): AvatarGenRun | undefined {
    return this.runsOf(seriesId).find((run) => run.assistantId === assistantId && run.role);
  }

  /**
   * 选角这一步就失败了（只读的自带 / 插件系列写不回系列定义）：记成这个助手在这套里的一次失败生成，
   * 详情页那一行能看到原因、点「重试」；失败了要说实话，不能只把「正在选角」收掉。
   */
  recordFailure(seriesId: string, assistantId: string, assistantName: string, error: string): AvatarGenRun {
    const now = new Date().toISOString();
    const run: AvatarGenRun = { id: newId("gen-"), seriesId, assistantId, assistantName, status: "failed", attempts: [], startedAt: now, endedAt: now, error };
    this.runs.set(run.id, run);
    this.emit(run);
    return run;
  }

  /** 这个助手在这个系列里正在跑的生成。 */
  runningFor(seriesId: string, assistantId: string): AvatarGenRun | undefined {
    return [...this.runs.values()].find((run) => run.seriesId === seriesId && run.assistantId === assistantId && run.status === "running");
  }

  /** 角色表里这个角色在这个系列里正在跑的生成。 */
  runningCast(seriesId: string, characterId: string): AvatarGenRun | undefined {
    return [...this.runs.values()].find((run) => run.seriesId === seriesId && run.castCharacter === characterId && run.status === "running");
  }

  /** 图像生成的上下文：Key 从 secrets.json 读，图片先落在 runs/ 目录。 */
  private imageContext(seriesId: string): ImageContext {
    return {
      home: this.runtime.home,
      dir: this.runtime.avatars.runsDir(seriesId),
      config: this.runtime.settings.settings.image,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    };
  }

  /** 能不能生成：系列在登记表里、是像素或图片系列且有模板、图像生成配了。 */
  private generatable(seriesId: string): { series?: AvatarSeries; error?: string; status?: number } {
    const series = getAvatarSeries(seriesId);
    if (series.id !== seriesId) return { error: t("头像系列不存在。"), status: 404 };
    if (!series.generation || (series.kind !== "pixel" && series.kind !== "image")) {
      return { error: t("这个系列不能生成头像：没有生成模板，或者不是像素 / 图片系列。"), status: 400 };
    }
    if (!imageConfigured(this.runtime.settings.settings.image)) {
      return { error: t("尚未配置图像生成：请在「设置 → 图像生成」中配置。"), status: 400 };
    }
    return { series };
  }

  private enqueue(run: AvatarGenRun): AvatarGenRun {
    this.runs.set(run.id, run);
    this.runtime.avatars.saveRun(run);
    this.queue.push(run.id);
    this.emit(run);
    return run;
  }

  /** 开始生成：一个助手一个 run，排进队列，最多 MAX_CONCURRENT 个同时跑。 */
  start(seriesId: string, assistantIds: string[], options: AvatarGenStartOptions = {}): { runs: AvatarGenRun[]; error?: string; status?: number } {
    const checked = this.generatable(seriesId);
    if (checked.error) return { runs: [], error: checked.error, status: checked.status };
    // 写主体要用默认的对话模型：没配就别开
    try {
      conversationPick(this.runtime.settings.settings.models, BLANK_ASSISTANT);
    } catch (error) {
      return { runs: [], error: error instanceof Error ? error.message : String(error), status: 400 };
    }
    const created: AvatarGenRun[] = [];
    const now = new Date().toISOString();
    for (const assistantId of new Set(assistantIds)) {
      const assistant = this.runtime.store.assistant(assistantId);
      if (!assistant) return { runs: [], error: t("助手不存在。"), status: 404 };
      if (this.runningFor(seriesId, assistantId)) continue;
      created.push(this.enqueue({
        id: newId("gen-"),
        seriesId,
        assistantId,
        assistantName: assistant.name,
        status: "running",
        step: "subject",
        attempts: [],
        startedAt: now,
        ...(options.auto ? { auto: true } : {}),
      }));
    }
    this.pump();
    return { runs: created };
  }

  /**
   * 按角色表画：一个角色一个 run，主体直接用角色表里的英文外观描述，不调写主体的模型（所以不要对话模型）；
   * 画好的角色不带 owner，id、名字、关键词照角色表，进系列定义（series.json）。
   */
  startCast(seriesId: string, characterIds: string[], options: AvatarGenStartOptions = {}): { runs: AvatarGenRun[]; error?: string; status?: number } {
    const checked = this.generatable(seriesId);
    if (checked.error) return { runs: [], error: checked.error, status: checked.status };
    const cast = castOf(checked.series!);
    if (!cast) return { runs: [], error: t("这套系列没有角色表，不能按角色表画。"), status: 400 };
    // 画好的角色要写进这套系列的 series.json：只有自己设计的系列有，自带的、插件装的是只读的
    if (checked.series?.origin?.source !== "user") return { runs: [], error: t("只有自己设计的系列能按角色表画。"), status: 400 };
    const created: AvatarGenRun[] = [];
    const now = new Date().toISOString();
    for (const characterId of new Set(characterIds)) {
      const character = cast.characters.find((c) => c.id === characterId);
      if (!character) return { runs: [], error: t("角色表里没有「{id}」这个角色。", { id: characterId }), status: 400 };
      if (this.runningCast(seriesId, characterId)) continue;
      const run: AvatarGenRun = {
        id: newId("gen-"),
        seriesId,
        assistantId: "",
        assistantName: character.name,
        castCharacter: characterId,
        subject: character.subject,
        shortName: character.name,
        status: "running",
        step: "image",
        attempts: [],
        startedAt: now,
        ...(options.auto ? { auto: true } : {}),
      };
      this.enqueue(run);
      created.push(run);
    }
    this.pump();
    return { runs: created };
  }

  /**
   * 新流程（选角表）里画一个助手：角色是选角表里定好的，不调写主体的模型；出图提示词由代码拼
   * （server/src/avatar-prompt.ts），非基准的带着基准图当参考。长好的角色带 owner，和 297 的一致。
   */
  startRoles(seriesId: string, assistantIds: string[], options: AvatarGenStartOptions = {}): { runs: AvatarGenRun[]; error?: string; status?: number } {
    const checked = this.generatable(seriesId);
    if (checked.error) return { runs: [], error: checked.error, status: checked.status };
    const series = checked.series!;
    const roles = options.roles ?? castFlowOf(series)?.roles ?? [];
    if (!roles.length) return { runs: [], error: t("这套系列还没有选角表。"), status: 400 };
    const created: AvatarGenRun[] = [];
    const now = new Date().toISOString();
    for (const assistantId of new Set(assistantIds)) {
      const assistant = this.runtime.store.assistant(assistantId);
      if (!assistant) return { runs: [], error: t("助手不存在。"), status: 404 };
      const role = roles.find((entry) => entry.assistantId === assistantId);
      if (!role) return { runs: [], error: t("选角表里没有「{name}」这个助手。", { name: assistant.name }), status: 400 };
      if (this.runningFor(seriesId, assistantId)) continue;
      created.push(this.enqueue({
        id: newId("gen-"),
        seriesId,
        assistantId,
        assistantName: assistant.name,
        status: "running",
        step: "image",
        subject: role.subject,
        shortName: role.name,
        role,
        attempts: [],
        startedAt: now,
        ...(options.auto ? { auto: true } : {}),
      }));
    }
    this.pump();
    return { runs: created };
  }

  /**
   * 失败后重试：同一个助手、同一个系列，新开一个 run（按角色表画的就还是画那个角色）。
   * 有给新助手画头像的设计（自己设计的选角表，或自带 / 插件系列的 castDesign）：和详情页的「重新生成」一样重新选角、
   * 带着基准画，模型写的标志物先重写；没有这份设计的老系列（297 / 298 做的、老插件包）照旧重写主体。
   * 新流程要先选角，新的 run 稍后才出现（页面靠事件接）：这里回被重试的那一次。
   */
  retry(runId: string): { run: AvatarGenRun; error?: string; status?: number } {
    const previous = this.runs.get(runId);
    if (!previous) return { run: previous as unknown as AvatarGenRun, error: t("生成记录不存在。"), status: 404 };
    if (!previous.role && !previous.castCharacter && hasCastFlow(getAvatarSeries(previous.seriesId))) {
      const result = this.runtime.avatarDesign.generateForAssistant(previous.seriesId, previous.assistantId, { regenerate: true });
      if (result.error) return { run: previous, error: result.error, status: result.status };
      return { run: previous };
    }
    const started = previous.role
      ? this.startRoles(previous.seriesId, [previous.assistantId], { roles: [previous.role] })
      : previous.castCharacter ? this.startCast(previous.seriesId, [previous.castCharacter]) : this.start(previous.seriesId, [previous.assistantId]);
    if (started.error || !started.runs.length) {
      return { run: previous, error: started.error ?? (previous.castCharacter ? t("这个角色已经在画了。") : t("这个助手已经在生成了。")), status: started.status ?? 409 };
    }
    return { run: started.runs[0]! };
  }

  /** 「用这个」：把生成的角色记成这个助手在这个系列里的选择。 */
  async accept(runId: string): Promise<{ run: AvatarGenRun; error?: string; status?: number }> {
    const run = this.runs.get(runId);
    if (!run) return { run: run as unknown as AvatarGenRun, error: t("生成记录不存在。"), status: 404 };
    if (run.status !== "done" || !run.characterId) return { run, error: t("这个生成还没有结果。"), status: 400 };
    if (run.castCharacter) return { run, error: t("按角色表画的角色按职责分给助手，不用「用这个」。"), status: 400 };
    if (!this.runtime.avatars.character(run.seriesId, run.characterId)) return { run, error: t("生成的角色已经不在了。"), status: 404 };
    const result = await updateAssistant(this.runtime, run.assistantId, { avatarPicks: { [run.seriesId]: run.characterId } });
    if (result.status !== 200) return { run, error: (result.body as { error?: string }).error ?? t("保存失败。"), status: result.status };
    return { run };
  }

  private emit(run: AvatarGenRun, generated?: GeneratedAvatarCharacter[]): void {
    this.runtime.avatars.saveRun(run);
    this.runtime.bus.emit({ type: "avatar-gen", run: clone(run), ...(generated ? { generated } : {}) });
  }

  private pump(): void {
    while (this.active < MAX_CONCURRENT && this.queue.length) {
      const id = this.queue.shift()!;
      const run = this.runs.get(id);
      if (!run || run.status !== "running") continue;
      this.active++;
      void this.execute(run)
        .catch((error) => {
          const failed: AvatarGenRun = { ...run, status: "failed", step: undefined, error: error instanceof Error ? error.message : String(error), endedAt: new Date().toISOString() };
          this.runs.set(id, failed);
          this.emit(failed);
        })
        .finally(() => {
          this.active--;
          // 跑完（成功、失败都算）先告诉设计流程，再接着排下一个
          this.onFinish?.(this.runs.get(id) ?? run);
          this.pump();
        });
    }
  }

  private update(id: string, patch: Partial<AvatarGenRun>): AvatarGenRun {
    const next = { ...this.runs.get(id)!, ...patch };
    this.runs.set(id, next);
    this.emit(next);
    return next;
  }

  private async execute(run: AvatarGenRun): Promise<void> {
    const series = getAvatarSeries(run.seriesId);
    const castCharacter = run.castCharacter ? castOf(series)?.characters.find((c) => c.id === run.castCharacter) : undefined;
    const assistant = castCharacter ? undefined : this.runtime.store.assistant(run.assistantId);
    if (!castCharacter && !assistant) {
      this.update(run.id, { status: "failed", step: undefined, error: t("助手已经不在了。"), endedAt: new Date().toISOString() });
      return;
    }
    // 1. 写主体。新流程的角色是选角表里定好的，按角色表画的角色也是定的：这两种都不调写主体的模型
    let subject: { ok: false; error: string } | Subject;
    if (run.role) {
      subject = { ok: true, shortName: run.role.name, subject: run.role.subject };
    } else if (castCharacter) {
      subject = { ok: true, shortName: castCharacter.name, subject: castCharacter.subject };
    } else {
      this.update(run.id, { step: "subject" });
      subject = await this.writeSubject(series, assistant!);
      if (subject.ok) this.update(run.id, { subject: subject.subject, shortName: subject.shortName });
      else {
        this.update(run.id, { status: "failed", step: undefined, error: subject.error, endedAt: new Date().toISOString() });
        return;
      }
    }
    if (!subject.ok) return;

    // 2. 出图 → 规整 → 检查，不通过带着原因重画，最多 MAX_ATTEMPTS 次。每次出图都是一次图像生成调用，都记在 attempts 里
    const attempts: AvatarGenAttempt[] = [];
    const setAttempts = (step: AvatarGenRun["step"], extra: Partial<AvatarGenRun> = {}) => this.update(run.id, { step, attempts: attempts.map((a) => ({ ...a })), ...extra });
    let reason = "";
    for (let n = 1; n <= MAX_ATTEMPTS; n++) {
      const attempt: AvatarGenAttempt = { n };
      attempts.push(attempt);
      // 前两次都是眼睛能动的地方不够（主体本身把眼睛围住了，比如戴眼镜）：同一个主体画几次都过不了，第 3 次前先换一个主体。
      // 其他原因（格子量错、贴边、找不到眼睛）照旧沿用原主体重画；新流程和按角色表画的角色是定的，不换主体，三次没过就失败
      if (!castCharacter && !run.role && n === MAX_ATTEMPTS && attempts.slice(0, -1).length === MAX_ATTEMPTS - 1 && attempts.slice(0, -1).every((a) => a.checks?.some((check) => check.key === "eyeReach" && !check.ok))) {
        this.update(run.id, { step: "subject" });
        const next = await this.writeSubject(series, assistant!, subject);
        if (next.ok) {
          // 进度里看得出这一次换了主体；最终结果里的 subject / 短名是最后用的这个
          attempt.subjectSwitch = { shortName: next.shortName, subject: next.subject, previous: { shortName: subject.shortName, subject: subject.subject } };
          subject = next;
          this.update(run.id, { subject: next.subject, shortName: next.shortName });
        }
      }
      let rawFile = "";
      let checks: NonNullable<AvatarGenAttempt["checks"]>;
      let character: GeneratedAvatarCharacter["character"] | undefined;
      let cropped: Raster | undefined;
      setAttempts("image");
      try {
        const raw = await generateImage(this.imageContext(run.seriesId), { prompt: run.role ? this.rolePrompt(series, run, reason) : this.imagePrompt(series, subject.subject, reason), refs: await this.referenceImages(series, run) });
        const kept = await this.keepRawImage(run.seriesId, run.id, n, raw);
        attempt.image = kept.image;
        rawFile = kept.file;
      } catch (error) {
        // 出图这一步失败（接口、Key、网络）不重画：同样的请求再来一次也一样
        attempt.error = error instanceof Error ? error.message : String(error);
        setAttempts(undefined, { status: "failed", error: t("第 {n} 次出图失败：{error}", { n, error: attempt.error }), endedAt: new Date().toISOString() });
        return;
      }
      setAttempts("normalize");
      try {
        const raster = await decodeImage(new Uint8Array(readFileSync(rawFile)));
        const bg = hexToRgb(series.generation!.background);
        if (series.kind === "pixel") {
          const { result, report } = normalizePixel(raster, series.size, bg);
          attempt.result = result;
          setAttempts("check");
          checks = checkPixelAvatar(series, result, report);
          if (checks.every((check) => check.ok)) {
            character = castCharacter
              ? { id: castCharacter.id, name: castCharacter.name, nameEn: castCharacter.nameEn, keywords: castCharacter.keywords, defaultColor: castCharacter.defaultColor, art: result.art, pal: result.pal, ...(result.eyeBg ? { eyeBg: result.eyeBg } : {}), ...(result.eyeColor ? { eyeColor: result.eyeColor } : {}) }
              : { id: run.id, name: subject.shortName, keywords: [], defaultColor: assistantColorOf(assistant!.sprite), art: result.art, pal: result.pal, ...(result.eyeBg ? { eyeBg: result.eyeBg } : {}), ...(result.eyeColor ? { eyeColor: result.eyeColor } : {}) };
          }
        } else if (series.kind === "image") {
          const normalized = normalizeImage(raster, 256, bg);
          cropped = normalized.raster;
          attempt.result = { kind: "image", src: `/api/avatars/${avatarSeriesDirName(series.id)}/${run.id}.webp` };
          setAttempts("check");
          const candidate: ImageAvatarCharacter = castCharacter
            ? { id: castCharacter.id, name: castCharacter.name, nameEn: castCharacter.nameEn, keywords: castCharacter.keywords, src: attempt.result.src }
            : { id: run.id, name: subject.shortName, keywords: [], src: attempt.result.src };
          checks = checkImageAvatar(series, candidate, normalized.report, 256);
          if (checks.every((check) => check.ok)) character = candidate;
        } else {
          throw new NormalizeError(t("这个系列不能生成头像：矢量系列没有生成流程。"));
        }
      } catch (error) {
        if (!(error instanceof NormalizeError)) throw error;
        // 规整不了（找不到眼睛、格子太大…）也算不通过，原因拿去重画
        attempt.error = error.message;
        checks = [{ key: "eyes", ok: false, text: error.message }];
      }
      attempt.checks = checks;
      setAttempts(undefined);
      if (character) {
        await this.finish(run, series, subject, character, cropped);
        return;
      }
      reason = failureReason(checks);
    }
    this.update(run.id, { status: "failed", step: undefined, error: t("{n} 次都没通过检查：{reason}", { n: MAX_ATTEMPTS, reason }), endedAt: new Date().toISOString() });
  }

  /**
   * 写主体：用默认的对话模型调一次，照提示词原文；换了主体那一次在后面接一段说上一个主体为什么不行。
   * 没配模型就抛错（原因原样给用户）；模型没给英文描述返回失败和原因。
   */
  private async writeSubject(series: AvatarSeries, assistant: Assistant, previous?: Subject): Promise<{ ok: false; error: string } | Subject> {
    const ref = conversationPick(this.runtime.settings.settings.models, BLANK_ASSISTANT).ref;
    const model = await this.runtime.pi.model(ref);
    const piRuntime = await this.runtime.pi.runtime();
    const existing = series.characters.map((character) => avatarName(character)).join("，");
    const face = faceById(parseSprite(assistant.sprite)?.face);
    const flame = face?.flame;
    const custom = flame && typeof flame === "object" ? t("它原来的头像上画的是：{desc}。", { desc: describeCustomProp(flame) }) : "";
    let prompt = SUBJECT_PROMPT
      .replace("{series}", avatarName(series))
      // 画风用模板里那句中文；自己设计的系列多带一句主体类别（写画风那一步定的），让挑角色的知道该往哪类里挑
      .replace("{style}", series.generation?.subjectClass ? t("{style}（这套是{subjectClass}系列）", { style: series.generation.style, subjectClass: series.generation.subjectClass }) : series.generation?.style ?? "")
      .replace("{existing}", existing)
      .replace("{name}", assistant.name)
      .replace("{duty}", assistant.duty)
      .replace("{custom}", custom);
    if (previous) prompt += `\n${SUBJECT_SWITCH_PROMPT.replace("{previousName}", previous.shortName).replace("{previousSubject}", previous.subject)}`;
    const response = await piRuntime.completeSimple(
      model,
      { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      {
        reasoning: "off",
        maxTokens: 160,
        signal: AbortSignal.timeout(45_000),
        disableContinuation: true,
      } as unknown as Parameters<typeof piRuntime.completeSimple>[2],
    );
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      return { ok: false, error: t("写主体失败：{reason}", { reason: response.errorMessage || (response.stopReason === "aborted" ? t("45 秒内没有回答") : t("模型没有给出回答")) }) };
    }
    return parseSubjectAnswer(textOfContent(response.content));
  }

  /** 出图的提示词：模板正文填进主体；重画时把上一次不通过的原因附在后面。 */
  imagePrompt(series: AvatarSeries, subject: string, reason: string): string {
    const prompt = (series.generation?.prompt ?? "").replaceAll("{subject}", subject);
    return reason ? `${prompt}\n\nThe previous attempt failed these checks; fix them in the new image:\n- ${reason}` : prompt;
  }

  /**
   * 新流程的出图提示词：画风那一句、角色、代表色、动作、照着基准画，都按票里定的顺序拼（server/src/avatar-prompt.ts）。
   * 定基准那一步（还没有 base）不算非基准；同一角色的变体里外观那一行换成「同参考图里的角色」。
   */
  private rolePrompt(series: AvatarSeries, run: AvatarGenRun, reason: string): string {
    const flow = castFlowOf(series);
    const assistant = this.runtime.store.assistant(run.assistantId);
    return castImagePrompt({
      style: flow?.styleText || series.generation?.style || "",
      role: run.role!,
      color: assistant ? lookOf(assistant).color : "slate",
      base: !flow?.base,
      sameCharacter: Boolean(flow?.character),
      pixel: series.kind === "pixel",
      ...(reason ? { reason } : {}),
    });
  }

  /**
   * 风格参考：新流程里是基准图 + 用户参考图（沿用另一套的角色时再加源系列里这个角色的图，最多共 3 张）；
   * 老系列还是模板指定的已有角色加上用户参考图。
   * 像素系列把网格放大画成 png；图片系列用 webp：自带的在前端静态目录，生成出来的在 avatars/<系列 id>/ 下，插件装的在插件目录里。
   */
  private async referenceImages(series: AvatarSeries, run?: AvatarGenRun): Promise<string[]> {
    const out: string[] = [];
    const flow = castFlowOf(series);
    if (flow) {
      if (flow.base) {
        const base = await this.characterReferenceFile(series, flow.base);
        if (base) out.push(base);
      }
      const source = run?.role ? await this.sourceReferenceFile(series, run.assistantId) : undefined;
      if (source) out.push(source);
      for (const ref of flow.refs) {
        const file = join(this.runtime.avatars.seriesDir(series.id), basename(ref));
        if (AVATAR_FILE_NAME.test(basename(ref)) && existsSync(file)) out.push(file);
      }
      return out.slice(0, 3);
    }
    for (const id of (series.generation?.refs ?? []).slice(0, 3)) {
      const file = await this.characterReferenceFile(series, id);
      if (file) out.push(file);
    }
    for (const ref of series.design?.refs ?? []) {
      const file = join(this.runtime.avatars.seriesDir(series.id), basename(ref));
      if (AVATAR_FILE_NAME.test(basename(ref)) && existsSync(file)) out.push(file);
    }
    return out;
  }

  /** 一个角色在本机当参考图的文件：像素系列现画一张放大的 png，图片系列找它的 webp。 */
  private async characterReferenceFile(series: AvatarSeries, characterId: string): Promise<string | undefined> {
    const character = series.characters.find((c) => c.id === characterId);
    if (!character) return undefined;
    if (series.kind === "pixel" && "art" in character) {
      const file = join(cacheDir(this.runtime.home), "avatar-refs", avatarSeriesDirName(series.id), `${characterId}.png`);
      if (!existsSync(file)) {
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, await renderPixelArtPng({ kind: "pixel", art: character.art, pal: character.pal, eyeBg: character.eyeBg, eyeColor: character.eyeColor, ink: series.ink }));
      }
      return file;
    }
    if (series.kind === "image" && "src" in character) return this.characterImageFile(series, character.src, character.id);
    return undefined;
  }

  /** 沿用另一套的角色时：那个助手在源系列里现在的角色那张图，让换了画风还认得出是同一只。 */
  private async sourceReferenceFile(series: AvatarSeries, assistantId: string): Promise<string | undefined> {
    const sourceId = series.design?.source;
    if (!sourceId) return undefined;
    const source = getAvatarSeries(sourceId);
    const picks = resolveSeriesPicks(source, this.runtime.store.assistants());
    const characterId = picks[assistantId];
    return characterId ? this.characterReferenceFile(source, characterId) : undefined;
  }

  /** 一个图片系列角色的图在本机的位置：插件装的在插件目录，生成出来的在 avatars/<系列 id>/，自带的在前端静态目录。 */
  private characterImageFile(series: AvatarSeries, src: string, id: string): string | undefined {
    if (series.origin?.source === "plugin" && src.startsWith(`/api/plugins/${encodeURIComponent(series.origin.pluginId ?? "")}/`)) {
      const file = join(this.runtime.home, "plugins", series.origin.pluginId!, decodeURIComponent(src.slice(`/api/plugins/${encodeURIComponent(series.origin.pluginId ?? "")}/`.length)));
      return existsSync(file) ? file : undefined;
    }
    if (series.origin?.source === "user") {
      const file = this.runtime.avatars.imageFile(series.id, id, "webp");
      return existsSync(file) ? file : undefined;
    }
    return this.findWebFile(`avatars/${series.id}/${id}.webp`);
  }

  /** 前端静态目录里的文件：生产是 dist/web，开发仓库里是 web/public。 */
  private findWebFile(relative: string): string | undefined {
    const here = import.meta.url;
    const candidates = [
      this.options.webDir ? join(this.options.webDir, relative) : undefined,
      fileURLToPath(new URL(`../../dist/web/${relative}`, here)),
      fileURLToPath(new URL(`../../web/public/${relative}`, here)),
    ];
    return candidates.find((file) => file && existsSync(file));
  }

  /** 原图改名为 runs/<run id>-<n>.<ext>，记下页面能读的路径；本地文件路径也带回去（规整时要读）。 */
  private async keepRawImage(seriesId: string, runId: string, n: number, rawPath: string): Promise<{ image: { path: string; width: number; height: number }; file: string }> {
    const ext = extname(rawPath).toLowerCase().replace(/^\./, "") || "png";
    const file = this.runtime.avatars.attemptFile(seriesId, runId, n, ext);
    mkdirSync(join(file, ".."), { recursive: true });
    if (file !== rawPath) renameSync(rawPath, file);
    const raster = await decodeImage(new Uint8Array(readFileSync(file)));
    return { image: { path: `/api/avatars/${avatarSeriesDirName(seriesId)}/runs/${runId}-${n}.${ext}`, width: raster.width, height: raster.height }, file };
  }

  /**
   * 通过了：存成这个助手的角色（像素系列另存一张放大 12 倍的预览，图片系列存 256×256 的 webp），run 记为完成。
   * 生成成功就把这个助手的选角写成这个角色（不用用户再点「用这个」）；登记表里这套系列多了一个角色，刷新一下。
   * 按角色表画的：角色不带 owner，id、名字、关键词照角色表，写进系列定义（series.json）而不是单独的角色文件。
   */
  private async finish(run: AvatarGenRun, series: AvatarSeries, subject: Subject, character: GeneratedAvatarCharacter["character"], cropped: Raster | undefined): Promise<void> {
    mkdirSync(this.runtime.avatars.seriesDir(series.id), { recursive: true });
    if (series.kind === "pixel") {
      const pixel = character as PixelAvatarCharacter;
      writeFileSync(this.runtime.avatars.imageFile(series.id, run.id, "png"), await renderPixelArtPng({ kind: "pixel", art: pixel.art, pal: pixel.pal, eyeBg: pixel.eyeBg, eyeColor: pixel.eyeColor, ink: (series as PixelAvatarSeries).ink }));
    } else if (cropped) {
      writeFileSync(this.runtime.avatars.imageFile(series.id, run.id, "webp"), await encodeWebp(cropped));
    }
    if (run.castCharacter) {
      this.saveCastCharacter(series.id, character);
      this.update(run.id, { status: "done", step: undefined, characterId: character.id, endedAt: new Date().toISOString() });
      return;
    }
    const entry: GeneratedAvatarCharacter = { id: run.id, seriesId: series.id, owner: run.assistantId, createdAt: new Date().toISOString(), subject: subject.subject, character };
    this.runtime.avatars.save(entry);
    // 生成好就把它记成这个助手的选角：换到别的画风找不到这张时，退回原来的角色
    this.runtime.casting.setRow(series, run.assistantId, castingRowForGenerated(entry.id, this.runtime.casting.row(series, run.assistantId), (id) => id.startsWith("gen-")));
    if (series.origin) this.runtime.avatarSeries.refresh();
    this.update(run.id, { status: "done", step: undefined, characterId: entry.id, endedAt: new Date().toISOString() });
    this.runtime.bus.emit({ type: "avatar-gen", generated: [...this.runtime.avatars.list()], casting: this.runtime.casting.snapshot() });
  }

  /** 按角色表画好的角色进系列定义：有同一个 id 的旧角色（重画前的那张）就换掉，顺序照角色表。只写定义，不碰旁边的生成角色文件。 */
  private saveCastCharacter(seriesId: string, character: GeneratedAvatarCharacter["character"]): void {
    const raw = this.runtime.avatars.readSeries(seriesId);
    if (!raw) throw new Error(t("这套系列的定义文件不在了。"));
    const order = castOf(raw)?.characters.map((c) => c.id) ?? [];
    const rank = (id: string) => { const index = order.indexOf(id); return index < 0 ? order.length : index; };
    const characters = [...raw.characters.filter((c) => c.id !== character.id), character]
      .map((c, index) => ({ c, index }))
      .sort((a, b) => rank(a.c.id) - rank(b.c.id) || a.index - b.index)
      .map((entry) => entry.c);
    this.runtime.avatars.writeSeries({ ...raw, characters } as AvatarSeries);
    this.runtime.avatarSeries.refresh();
  }
}

const AVATAR_FILE_NAME = /^[A-Za-z0-9-]+\.(?:webp|png|jpe?g)$/;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function hexToRgb(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
