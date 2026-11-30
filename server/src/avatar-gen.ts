// 为缺图、要重画、新设计的头像生成图：选角表里定下长什么样（AvatarRole）→ 出图（设置里的图像生成，带基准图等参考）→
// 规整（avatar-normalize.ts）→ 检查（avatar-check.ts）→ 不通过带着原因重画，最多 3 次。
// 画的对象是头像（shared/faces.ts）：画好的图按头像存，一个头像在一套里最多一张；用这个头像的助手一起变。
// 只有这一条路：没有给头像画图的设计（castDesign）的系列不能生成。
// 在服务端跑，和页面开没开无关；几个头像并发（最多 2 个），每一步的状态和产物通过 avatar-gen 事件推给页面。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assistantColorOf,
  avatarSeriesDirName,
  characterForFace,
  getAvatarSeries,
  type AvatarSeries,
  type GeneratedAvatarCharacter,
  type ImageAvatarCharacter,
  type PixelAvatarCharacter,
  type PixelAvatarSeries,
} from "../../shared/avatar-series.ts";
import { faceById } from "../../shared/faces.ts";
import type { AvatarRole } from "../../shared/avatar-roles.ts";
import { t } from "../../shared/i18n.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { Assistant, AvatarGenAttempt, AvatarGenRun, AvatarGenView } from "../../shared/types.ts";
import { castDesignOf } from "./avatar-cast-plan.ts";
import { checkImageAvatar, checkPixelAvatar, failureReason } from "./avatar-check.ts";
import { castImagePrompt } from "./avatar-prompt.ts";
import { NormalizeError, decodeImage, encodeWebp, normalizeImage, normalizePixel, renderPixelArtPng, type Raster } from "./avatar-normalize.ts";
import { cacheDir } from "./config.ts";
import { generateImage, imageConfigured, type ImageContext } from "./image.ts";
import { newId } from "./ids.ts";
import type { HobRuntime } from "./runtime.ts";

/** 同时生成几个（出图是等网络，不占内存，但别一次打太多请求）。 */
export const MAX_CONCURRENT = 2;
/** 不通过最多重画几次（含第一次）。 */
export const MAX_ATTEMPTS = 3;
/** 出图时要求的纯色背景（没写时按这个，规整时按它去背景）。 */
const DEFAULT_BACKGROUND = "#ff00ff";



export interface AvatarGenManagerOptions {
  /** 测试注入假的服务商接口（出图） */
  fetchImpl?: typeof fetch;
  /** 前端静态目录（dist/web）：图片系列已有角色的图在这里，出图时当风格参考 */
  webDir?: string;
}

/** 开始生成时多带的选项。 */
export interface AvatarGenStartOptions {
  /** 生成好自动换上（新建助手自动配头像、设计新系列时的样图） */
  auto?: boolean;
  /** 新流程：这一次用哪张选角表（插件装的系列落不了盘、新助手刚选好的角色，从这里传） */
  roles?: AvatarRole[];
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
    return { generated: [...this.runtime.avatars.list()], runs, ...this.runtime.avatarSeries.view() };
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

  /** 新流程里这个头像在这套系列里最新的那次 run（定基准时拿主助手那张用）。 */
  latestRoleRun(seriesId: string, face: string): AvatarGenRun | undefined {
    return this.runsOf(seriesId).find((run) => run.face === face && run.role);
  }

  /**
   * 选角这一步就失败了（只读的自带 / 插件系列写不回系列定义）：记成这个头像在这套里的一次失败生成，
   * 详情页那一格能看到原因、点「重试」；失败了要说实话，不能只把「正在选角」收掉。
   */
  recordFailure(seriesId: string, face: string, faceName: string, error: string): AvatarGenRun {
    const now = new Date().toISOString();
    const run: AvatarGenRun = { id: newId("gen-"), seriesId, assistantId: "", assistantName: faceName, face, status: "failed", attempts: [], startedAt: now, endedAt: now, error };
    this.runs.set(run.id, run);
    this.emit(run);
    return run;
  }

  /** 这个头像在这个系列里正在跑的生成。 */
  runningFor(seriesId: string, face: string): AvatarGenRun | undefined {
    return [...this.runs.values()].find((run) => run.seriesId === seriesId && run.face === face && run.status === "running");
  }

  /** 用这个头像的助手（名字用、画图时取颜色用）；没人用时就是头像自己。 */
  private usersOf(face: string): Assistant[] {
    return this.runtime.store.assistants().filter((assistant) => parseSprite(assistant.sprite)?.face === face);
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

  /** 能不能生成：系列在登记表里、带着给头像画图的输入（castDesign，还在设计的看 design 里的草稿）、是像素或图片系列、图像生成配了。 */
  private generatable(seriesId: string): { series?: AvatarSeries; error?: string; status?: number } {
    const series = getAvatarSeries(seriesId);
    if (series.id !== seriesId) return { error: t("头像系列不存在。"), status: 404 };
    if (!castDesignOf(series) || (series.kind !== "pixel" && series.kind !== "image")) {
      return { error: t("这个系列不能生成头像：没有给头像画图的设计（世界描述、画风、基准），或者不是像素 / 图片系列。"), status: 400 };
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

  /**
   * 画一个头像：长什么样是选角表里定好的（run.role），出图提示词由代码拼
   * （server/src/avatar-prompt.ts），非基准的带着基准图当参考。一个头像一个 run，排进队列，最多 MAX_CONCURRENT 个同时跑。
   */
  startRoles(seriesId: string, faces: string[], options: AvatarGenStartOptions = {}): { runs: AvatarGenRun[]; error?: string; status?: number } {
    const checked = this.generatable(seriesId);
    if (checked.error) return { runs: [], error: checked.error, status: checked.status };
    const series = checked.series!;
    const roles = options.roles ?? series.design?.roles ?? [];
    if (!roles.length) return { runs: [], error: t("这套系列还没有选角表。"), status: 400 };
    const created: AvatarGenRun[] = [];
    const now = new Date().toISOString();
    for (const face of new Set(faces)) {
      const target = faceById(face);
      if (!target) return { runs: [], error: t("没有这个头像。"), status: 404 };
      const role = roles.find((entry) => entry.face === face);
      if (!role) return { runs: [], error: t("选角表里没有「{name}」这个头像。", { name: target.name }), status: 400 };
      if (this.runningFor(seriesId, face)) continue;
      const users = this.usersOf(face);
      created.push(this.enqueue({
        id: newId("gen-"),
        seriesId,
        assistantId: users[0]?.id ?? "",
        assistantName: users.map((assistant) => assistant.name).join("、") || target.name,
        face,
        status: "running",
        step: "image",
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
   * 失败后重试：同一个头像、同一个系列，新开一个 run（还是画那个角色）。
   * 重试是「重画」，和详情页的「重画」一样：重新选角、带着基准画，模型写的标志物先重写（走 generateForFace，
   * 新的 run 稍后才出现，页面靠事件接，这里回被重试的那一次）。没有选角记录的老 run 也是这一条。
   */
  retry(runId: string): { run: AvatarGenRun; error?: string; status?: number } {
    const previous = this.runs.get(runId);
    if (!previous?.face) return { run: previous as unknown as AvatarGenRun, error: t("生成记录不存在。"), status: 404 };
    const result = this.runtime.avatarDesign.generateForFace(previous.seriesId, previous.face, { regenerate: true });
    if (result.error) return { run: previous, error: result.error, status: result.status };
    return { run: previous };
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
    const face = run.face ? faceById(run.face) : undefined;
    if (!face) {
      this.update(run.id, { status: "failed", step: undefined, error: t("头像已经不在了。"), endedAt: new Date().toISOString() });
      return;
    }
    const role = run.role;
    if (!role) {
      this.update(run.id, { status: "failed", step: undefined, error: t("这个头像还没有选角，不知道长什么样。"), endedAt: new Date().toISOString() });
      return;
    }

    // 出图 → 规整 → 检查，不通过带着原因重画，最多 MAX_ATTEMPTS 次。每次出图都是一次图像生成调用，都记在 attempts 里
    const attempts: AvatarGenAttempt[] = [];
    const setAttempts = (step: AvatarGenRun["step"], extra: Partial<AvatarGenRun> = {}) => this.update(run.id, { step, attempts: attempts.map((a) => ({ ...a })), ...extra });
    let reason = "";
    for (let n = 1; n <= MAX_ATTEMPTS; n++) {
      const attempt: AvatarGenAttempt = { n };
      attempts.push(attempt);
      let rawFile = "";
      let checks: NonNullable<AvatarGenAttempt["checks"]>;
      let character: GeneratedAvatarCharacter["character"] | undefined;
      let cropped: Raster | undefined;
      setAttempts("image");
      try {
        const raw = await generateImage(this.imageContext(run.seriesId), { prompt: this.rolePrompt(series, run, reason), refs: await this.referenceImages(series, run) });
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
        const bg = hexToRgb(series.background ?? DEFAULT_BACKGROUND);
        if (series.kind === "pixel") {
          const { result, report } = normalizePixel(raster, series.size, bg);
          attempt.result = result;
          setAttempts("check");
          checks = checkPixelAvatar(series, result, report);
          if (checks.every((check) => check.ok)) {
            character = { id: run.id, name: role.name, keywords: [], face: run.face, defaultColor: assistantColorOf(this.usersOf(run.face!)[0]?.sprite ?? "hob"), art: result.art, pal: result.pal, ...(result.eyeBg ? { eyeBg: result.eyeBg } : {}), ...(result.eyeColor ? { eyeColor: result.eyeColor } : {}) };
          }
        } else if (series.kind === "image") {
          const normalized = normalizeImage(raster, 256, bg);
          cropped = normalized.raster;
          attempt.result = { kind: "image", src: `/api/avatars/${avatarSeriesDirName(series.id)}/${run.id}.webp` };
          setAttempts("check");
          const candidate: ImageAvatarCharacter = { id: run.id, name: role.name, keywords: [], face: run.face, src: attempt.result.src };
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
        await this.finish(run, series, role, character, cropped);
        return;
      }
      reason = failureReason(checks);
    }
    this.update(run.id, { status: "failed", step: undefined, error: t("{n} 次都没通过检查：{reason}", { n: MAX_ATTEMPTS, reason }), endedAt: new Date().toISOString() });
  }

  /**
   * 出图的提示词：画风那一句、角色、代表色、动作、照着基准画，都按票里定的顺序拼（server/src/avatar-prompt.ts）。
   * 定基准那一步（还没有 base）不算非基准；同一角色的变体里外观那一行换成「同参考图里的角色」。
   */
  private rolePrompt(series: AvatarSeries, run: AvatarGenRun, reason: string): string {
    const design = castDesignOf(series);
    return castImagePrompt({
      style: design?.style || "",
      role: run.role!,
      color: assistantColorOf(this.usersOf(run.face!)[0]?.sprite ?? "hob", "orange"),
      base: !design?.base,
      sameCharacter: Boolean(design?.character),
      pixel: series.kind === "pixel",
      ...(reason ? { reason } : {}),
    });
  }

  /**
   * 风格参考：基准图 + 用户参考图（沿用另一套的角色时再加源系列里这个角色的图，最多共 3 张）。
   * 像素系列把网格放大画成 png；图片系列用 webp：自带的在前端静态目录，生成出来的在 avatars/<系列 id>/ 下，插件装的在插件目录里。
   */
  private async referenceImages(series: AvatarSeries, run?: AvatarGenRun): Promise<string[]> {
    const out: string[] = [];
    const design = castDesignOf(series);
    if (!design) return out;
    if (design.base) {
      const base = await this.characterReferenceFile(series, design.base);
      if (base) out.push(base);
    }
    const source = run?.face ? await this.sourceReferenceFile(series, run.face) : undefined;
    if (source) out.push(source);
    for (const ref of design.refs ?? []) {
      const file = join(this.runtime.avatars.seriesDir(series.id), basename(ref));
      if (AVATAR_FILE_NAME.test(basename(ref)) && existsSync(file)) out.push(file);
    }
    return out.slice(0, 3);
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

  /** 沿用另一套的图时：这个头像在源系列里对应的图，让换了画风还认得出是同一个。 */
  private async sourceReferenceFile(series: AvatarSeries, faceId: string): Promise<string | undefined> {
    const sourceId = series.design?.source;
    if (!sourceId) return undefined;
    const source = getAvatarSeries(sourceId);
    const character = characterForFace(source, faceId);
    return character ? this.characterReferenceFile(source, character.id) : undefined;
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
   * 通过了：存成这个头像在这一套里的图（像素系列另存一张放大 12 倍的预览，图片系列存 256×256 的 webp），run 记为完成。
   * 同一个头像旧的生成图删掉（生成过程的记录留着）；登记表里这套系列多了一张图，刷新一下。
   */
  private async finish(run: AvatarGenRun, series: AvatarSeries, role: AvatarRole, character: GeneratedAvatarCharacter["character"], cropped: Raster | undefined): Promise<void> {
    mkdirSync(this.runtime.avatars.seriesDir(series.id), { recursive: true });
    if (series.kind === "pixel") {
      const pixel = character as PixelAvatarCharacter;
      writeFileSync(this.runtime.avatars.imageFile(series.id, run.id, "png"), await renderPixelArtPng({ kind: "pixel", art: pixel.art, pal: pixel.pal, eyeBg: pixel.eyeBg, eyeColor: pixel.eyeColor, ink: (series as PixelAvatarSeries).ink }));
    } else if (cropped) {
      writeFileSync(this.runtime.avatars.imageFile(series.id, run.id, "webp"), await encodeWebp(cropped));
    }
    const entry: GeneratedAvatarCharacter = { id: run.id, seriesId: series.id, face: run.face!, createdAt: new Date().toISOString(), subject: role.subject, character };
    this.runtime.avatars.save(entry);
    if (series.origin) this.runtime.avatarSeries.refresh();
    this.update(run.id, { status: "done", step: undefined, characterId: entry.id, endedAt: new Date().toISOString() });
    this.runtime.bus.emit({ type: "avatar-gen", generated: [...this.runtime.avatars.list()], series: [...this.runtime.avatarSeries.list()] });
  }
}

const AVATAR_FILE_NAME = /^[A-Za-z0-9-]+\.(?:webp|png|jpe?g)$/;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function hexToRgb(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
