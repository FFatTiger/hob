// 各助手最近几句对话：首页推荐和主动看一眼用同一份材料。
import type { Assistant, AssistantTopic, Item, Place } from "../../shared/types.ts";
import { assistantHistory, type FollowUpTurn } from "./follow-up.ts";
import type { HobRuntime } from "./runtime.ts";
import { RECENT_TALK } from "./session-tail.ts";

/** 一句话最多带多少字，超出截掉。 */
const TURN_CHARS = 240;

/** 助手那边的一段对话（主对话或某个话题）里最后几句：只带这阵子还说过的，句子截短。 */
export interface ConversationMaterial {
  key: string;
  assistantId: string;
  label: string;
  turns: FollowUpTurn[];
  last: Item;
}

function conversationLabel(assistant: Assistant, topic?: AssistantTopic): string {
  if (topic) return assistant.primary ? `你的话题「${topic.name}」` : `${assistant.name} 的话题「${topic.name}」`;
  const main = assistant.topics ? "主对话" : "单聊";
  return assistant.primary ? `你的${main}` : `${assistant.name} 的${main}`;
}

function shortText(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return [...clean].length > TURN_CHARS ? `${[...clean].slice(0, TURN_CHARS).join("")}…` : clean;
}

export function recentConversations(runtime: HobRuntime, oldest: number, max: number, skip?: string): ConversationMaterial[] {
  const out: ConversationMaterial[] = [];
  const collect = (assistant: Assistant, place: Place | undefined, topic?: AssistantTopic) => {
    const items = runtime.router.recentItems(assistant.id, place, oldest);
    const last = items.at(-1);
    if (!last || !(Date.parse(last.at) > oldest)) return;
    const turns = assistantHistory(items, assistant.name)
      .slice(-RECENT_TALK)
      .map((turn) => ({ ...turn, text: shortText(turn.text) }))
      .filter((turn) => turn.text);
    if (!turns.some((turn) => turn.role === "user")) return;
    out.push({
      key: place?.topicId ? `topic:${assistant.id}:${place.topicId}` : `assistant:${assistant.id}`,
      assistantId: assistant.id,
      label: conversationLabel(assistant, topic),
      turns,
      last,
    });
  };
  for (const assistant of runtime.store.assistants()) {
    collect(assistant, undefined);
    for (const topic of runtime.store.assistantTopics(assistant.id)) {
      if (topic.closedAt) continue;
      collect(assistant, { topicId: topic.id }, topic);
    }
  }
  return out.filter((entry) => entry.key !== skip).sort((a, b) => b.last.at.localeCompare(a.last.at)).slice(0, max);
}
