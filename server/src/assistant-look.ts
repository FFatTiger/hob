// 助手的形象定义（标志物、气质；代表色就是 sprite 里的颜色）：缺的项让模型写。
// 用全局的对话模型单独调一次（reasoning off，45 秒超时），不走助手自己的会话。
// 什么时候写：新建助手以后在后台写一次（不挡建助手；写失败不影响助手，原因记在 look.error，设置页上看得到、能重试；
// 没配对话模型时不写、不报错）；老助手不批量补，设置页上点「让模型写」；改了职责不自动重写。
// 模型只填空着的项，用户写过的不会被覆盖；点「重新写」才整份重写。以后画头像的流程缺的时候调 write()。
import { clampLookText, EMBLEM_MAX, lookOf, VIBE_MAX, type AssistantLook } from "../../shared/look.ts";
import { t } from "../../shared/i18n.ts";
import type { Assistant, AssistantSummary } from "../../shared/types.ts";
import { updateAssistant } from "./actions.ts";
import { NoModelError, conversationPick } from "./models.ts";
import type { HobRuntime } from "./runtime.ts";
import { textOfContent } from "./transcript.ts";

/** 标志物也缺时（或者点了「重新写」）的提示词：票里给的原文，不改字。 */
export const LOOK_PROMPT_FULL = `为一个助手写它的形象定义。这份定义只在给它画头像时用：以后不管把它画成什么角色、什么画风，都带着同一个标志物，让人认得出是它。
助手叫「{name}」，职责：{duty}。{有详细职责时：详细职责：{dutyLong}}
输出两行，只输出这两行：
第一行：标志物的中文名，2 到 6 个字。选一个让人一眼联想到这份职责的小物件，形状简单，缩得很小也认得出。
第二行：用中文一句话写这个助手的气质：性格和给人的感觉，不超过 30 个字。`;

/** 标志物已经有了（道具推出来的、用户写过的）或者是主助手，只缺气质时的提示词：票里给的原文，不改字。 */
export const LOOK_PROMPT_VIBE = `为一个助手写它的气质。这句话只在给它画头像时用，决定它在头像里是什么神态。
助手叫「{name}」，职责：{duty}。{有详细职责时：详细职责：{dutyLong}}{有标志物时：它的标志物是「{emblem}」。}
输出一行，只输出这一行：用中文一句话写这个助手的气质：性格和给人的感觉，不超过 30 个字。`;

export type LookPromptMode = "full" | "vibe";

/** 拼提示词：名字、职责、详细职责填进去；只写气质时带上标志物（有的话）。 */
export function lookPrompt(assistant: Pick<Assistant, "name" | "duty" | "dutyLong">, emblem: string | undefined, mode: LookPromptMode): string {
  const dutyLong = assistant.dutyLong?.trim() ? `详细职责：${assistant.dutyLong.trim()}` : "";
  return (mode === "full" ? LOOK_PROMPT_FULL : LOOK_PROMPT_VIBE)
    .replace("{name}", () => assistant.name)
    .replace("{duty}", () => assistant.duty)
    .replace("{有详细职责时：详细职责：{dutyLong}}", () => dutyLong)
    .replace("{有标志物时：它的标志物是「{emblem}」。}", () => (emblem ? `它的标志物是「${emblem}」。` : ""));
}

/** 行首的前缀：「第一行：」「标志物：」「气质：」这类，连带前面的序号、项目符号。 */
const LINE_LABEL = /^(?:第[一二两12]\s*行|标志物|气质)\s*[:：]\s*/;
const LEADING = /^[\*\-•>\d.、\s]+/;
const QUOTES = /^[「『“"'‘(（]+|[」』”"'’)+]+$/g;
const TRAILING = /[。.!！,，;；:：、~～\s]+$/g;
/** 物件名里不会有的符号：模型在名字后面加了说明（「小铲子（花盆里那种）」）就从这里截。 */
const NOT_IN_NAME = /[/（(，,。；;：:、！!？?]/;

function stripLabel(line: string): string {
  let text = line.trim();
  for (;;) {
    const next = text.replace(LINE_LABEL, "").replace(LEADING, "");
    if (next === text) break;
    text = next;
  }
  return text;
}

function emblemOf(line: string): string {
  const name = stripLabel(line).split(NOT_IN_NAME)[0]!.replace(QUOTES, "").replace(TRAILING, "").trim();
  return clampLookText(name, EMBLEM_MAX) ?? "";
}

function vibeOf(line: string): string {
  return clampLookText(stripLabel(line).replace(QUOTES, "").replace(TRAILING, ""), VIBE_MAX) ?? "";
}

/**
 * 解析模型的回答：按行取，去掉「第一行：」这类前缀、首尾的引号和标点；标志物超过 6 个字、气质超过 30 个字截断，不算失败。
 * 两行模式第一行是标志物、第二行是气质（带了「标志物：」「气质：」标签的按标签认）；一行模式只要气质。
 * 该有的行是空的算失败，原因里带上模型的回答。
 */
export function parseLookAnswer(text: string, mode: LookPromptMode): { ok: false; error: string } | { ok: true; emblem?: string; vibe: string } {
  const answer = text.trim().slice(0, 120) || t("空");
  const lines = text.split(/\r?\n/).map((raw) => {
    const label = /^(?:第[一1]\s*行|标志物)/.test(raw.trim()) ? "emblem" : /^(?:第[二2]\s*行|气质)/.test(raw.trim()) ? "vibe" : undefined;
    return { label, text: stripLabel(raw) };
  }).filter((line) => line.text);
  const used = new Set<number>();
  const take = (label: "emblem" | "vibe"): string | undefined => {
    const index = lines.findIndex((line, i) => !used.has(i) && line.label === label);
    const free = index < 0 ? lines.findIndex((line, i) => !used.has(i) && !line.label) : index;
    if (free < 0) return undefined;
    used.add(free);
    return lines[free]!.text;
  };
  if (mode === "vibe") {
    const vibe = take("vibe");
    if (!vibe) return { ok: false, error: t("写形象定义失败：模型没有给气质（回答：{answer}）", { answer }) };
    return { ok: true, vibe: vibeOf(vibe) };
  }
  const emblem = take("emblem");
  if (!emblem) return { ok: false, error: t("写形象定义失败：模型没有给标志物（回答：{answer}）", { answer }) };
  const vibe = take("vibe");
  if (!vibe) return { ok: false, error: t("写形象定义失败：模型没有给气质（回答：{answer}）", { answer }) };
  return { ok: true, emblem: emblemOf(emblem), vibe: vibeOf(vibe) };
}

/** 查默认对话模型用的空助手（不看助手自己的模型），和写主体、写画风一样。 */
const BLANK_ASSISTANT: Assistant = { id: "", name: "", duty: "", sprite: "hob", primary: false, pinned: false, hidden: false, notify: true, createdAt: "" };

export type LookWriteResult =
  | { ok: true; written: boolean; assistant: AssistantSummary; error?: string }
  | { ok: false; status: number; error: string };

export class AssistantLookManager {
  /** 新建助手以后要不要在后台写一次。测试里关掉：后台那一次会抢假模型排好的回答。 */
  autoWrite = true;
  private writing = new Set<string>();

  constructor(private readonly runtime: HobRuntime) {}

  isWriting(assistantId: string): boolean {
    return this.writing.has(assistantId);
  }

  /** 新建助手以后在后台写一次：只填空着的项；没配对话模型不写、不报错；写失败把原因记在 look.error。永远不抛。 */
  writeInBackground(assistantId: string): Promise<void> {
    if (!this.autoWrite) return Promise.resolve();
    return this.write(assistantId, { background: true }).then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * 让模型写形象定义。不点「重新写」只填空着的项（标志物缺就两行都要，只缺气质就只写气质）；
   * rewrite 整份重写（主助手不写标志物）。没配对话模型：后台的那次悄悄跳过，设置页上点的回 400 说清原因。
   */
  async write(assistantId: string, options: { rewrite?: boolean; background?: boolean } = {}): Promise<LookWriteResult> {
    const { store, bus } = this.runtime;
    const assistant = store.assistant(assistantId);
    if (!assistant) return { ok: false, status: 404, error: t("助手不存在。") };
    if (this.writing.has(assistantId)) return { ok: false, status: 409, error: t("这个助手的形象定义正在写。") };
    const current: AssistantLook = lookOf(assistant);
    const needEmblem = !assistant.primary && (options.rewrite === true || !current.emblem);
    const needVibe = options.rewrite === true || !current.vibe;
    if (!needEmblem && !needVibe) return { ok: true, written: false, assistant: this.runtime.router.summary(assistant) };
    let ref: string;
    try {
      ref = conversationPick(this.runtime.settings.settings.models, BLANK_ASSISTANT).ref;
    } catch (error) {
      if (options.background && error instanceof NoModelError) return { ok: true, written: false, assistant: this.runtime.router.summary(assistant) };
      return { ok: false, status: 400, error: error instanceof Error ? error.message : String(error) };
    }
    this.writing.add(assistantId);
    bus.emit({ type: "assistant-look", assistantId, writing: true });
    try {
      const answer = await this.ask(ref, assistant, needEmblem ? "full" : "vibe", current.emblem);
      // 写失败不动已有的内容，只记原因；写成功清掉上一次的原因
      const look: NonNullable<Assistant["look"]> = { ...(assistant.look ?? {}) };
      delete look.error;
      if (answer.ok) {
        if (needEmblem && answer.emblem) look.emblem = answer.emblem;
        if (needVibe) look.vibe = answer.vibe;
      } else {
        look.error = answer.error;
      }
      const saved = await updateAssistant(this.runtime, assistantId, { look });
      if (saved.status !== 200) return { ok: false, status: saved.status, error: (saved.body as { error?: string }).error ?? t("保存失败。") };
      return { ok: true, written: answer.ok, assistant: (saved.body as { assistant: AssistantSummary }).assistant, ...(answer.ok ? {} : { error: answer.error }) };
    } finally {
      this.writing.delete(assistantId);
      bus.emit({ type: "assistant-look", assistantId, writing: false });
    }
  }

  /** 调一次模型：reasoning off，45 秒超时，不走助手自己的会话。模型出错、超时都算写失败，原因照实给。 */
  private async ask(ref: string, assistant: Assistant, mode: LookPromptMode, emblem: string | undefined): Promise<ReturnType<typeof parseLookAnswer>> {
    const prompt = lookPrompt(assistant, emblem, mode);
    try {
      const model = await this.runtime.pi.model(ref);
      const piRuntime = await this.runtime.pi.runtime();
      const response = await piRuntime.completeSimple(
        model,
        { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
        { reasoning: "off", maxTokens: 160, signal: AbortSignal.timeout(45_000), disableContinuation: true } as unknown as Parameters<typeof piRuntime.completeSimple>[2],
      );
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        return { ok: false, error: t("写形象定义失败：{reason}", { reason: response.errorMessage || (response.stopReason === "aborted" ? t("45 秒内没有回答") : t("模型没有给出回答")) }) };
      }
      return parseLookAnswer(textOfContent(response.content), mode);
    } catch (error) {
      return { ok: false, error: t("写形象定义失败：{reason}", { reason: error instanceof Error ? error.message : String(error) }) };
    }
  }
}
