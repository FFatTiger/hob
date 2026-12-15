import { cardRepairPrompt, isAbnormalStopReason, parseReply, repairedCardSource, type ReplySegment } from "simple-intelligent-ui";
import { completeWithUsage } from "./background-usage.ts";
import { conversationPick } from "./models.ts";
import { CARD_CHEATSHEET_ZH } from "./prompt.ts";
import type { HobRuntime } from "./runtime.ts";
import { textOfContent } from "./transcript.ts";

type CardSegment = Extract<ReplySegment, { type: "card" }>;

const REPAIR_TIMEOUT_MS = 90_000;
const REPAIR_SYSTEM_PROMPT = `你刚给用户写了一条回复，里面有一张卡片没写对，用户还没看到完整的样子。照要求只重写那一张卡片。\n\n${CARD_CHEATSHEET_ZH}`;

/**
 * 写完的回复里坏到用户看得出来的卡片（第几张，从 0 数）：半截标签把卡片截断了、字段按钮降成只读、组件原文露成了字。
 * 用户按停或出错收尾的不修：那一轮本来就没写完。
 */
export function degradedCards(text: string, stopReason?: string): number[] {
  if (isAbnormalStopReason(stopReason)) return [];
  const cards = parseReply(text).segments.filter((segment): segment is CardSegment => segment.type === "card");
  return cards.flatMap((card, index) => (card.degraded ? [index] : []));
}

/**
 * 让写这条回复的助手用它的对话模型把坏掉的卡片逐张重写，换回原文里原来的位置，前后的文字不动。
 * 返回修好后的全文；一张也没修成（没配模型、调用失败、重写的还是坏的）返回 null，调用方照原文显示。
 */
export async function repairCards(runtime: HobRuntime, assistantId: string, text: string, indices: readonly number[]): Promise<string | null> {
  const assistant = runtime.store.assistant(assistantId);
  if (!assistant || !indices.length) return null;
  let ref: string;
  try {
    ref = conversationPick(runtime.settings.settings.models, assistant).ref!;
  } catch {
    return null;
  }
  const model = await runtime.pi.model(ref);
  const piRuntime = await runtime.pi.runtime();
  const cards = parseReply(text).segments.filter((segment): segment is CardSegment => segment.type === "card");
  // 从后往前换：前面卡片的位置不受后面替换的影响
  let fixed = text.replace(/\r\n?/g, "\n");
  let changed = false;
  for (const index of [...indices].sort((a, b) => b - a)) {
    const card = cards[index];
    if (!card?.degraded) continue;
    try {
      const response = await completeWithUsage(
        piRuntime,
        model,
        {
          systemPrompt: REPAIR_SYSTEM_PROMPT,
          messages: [{ role: "user", content: `你上一条回复的原文：\n\n${text}\n\n${cardRepairPrompt(card, index)}`, timestamp: Date.now() }],
        },
        { reasoning: "off", maxTokens: 8000, signal: AbortSignal.timeout(REPAIR_TIMEOUT_MS), disableContinuation: true } as unknown as Parameters<typeof piRuntime.completeSimple>[2],
        { home: runtime.home, source: "chat", assistantId },
      );
      if (response.stopReason === "error" || response.stopReason === "aborted") continue;
      const markup = repairedCardSource(textOfContent(response.content));
      if (!markup) continue;
      fixed = fixed.slice(0, card.range[0]) + markup + fixed.slice(card.range[1]);
      changed = true;
    } catch (error) {
      console.error("重写卡片失败：", error instanceof Error ? error.message : String(error));
    }
  }
  return changed ? fixed : null;
}
