import { isThinkingLevel } from "./thinking.ts";
import type { ModelPick } from "./types.ts";

function validPick(raw: unknown): ModelPick | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const ref = typeof obj.ref === "string" ? obj.ref.trim() : "";
  if (!ref) return undefined;
  const thinking = isThinkingLevel(obj.thinking) ? obj.thinking : "off";
  return { ref, thinking };
}

/** 读群或群话题的成员默认模型：新字段 default → 老的 conversation → 老的 work；读不出来返回 undefined。 */
export function readGroupDefaultModel(models: unknown): ModelPick | undefined {
  if (!models || typeof models !== "object" || Array.isArray(models)) return undefined;
  const obj = models as Record<string, unknown>;
  return validPick(obj.default) ?? validPick(obj.conversation) ?? validPick(obj.work);
}

/** 读群或群话题的成员单设模型：新字段 model → 老的 work；读不出来返回 undefined。 */
export function readGroupMemberModel(entry: unknown): ModelPick | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const obj = entry as Record<string, unknown>;
  return validPick(obj.model) ?? validPick(obj.work);
}
