import type { Place } from "./types.ts";

/**
 * 规范化会话目标标识：服务端推送（pushTarget）和前端可见状态上报（activeTarget）共用这一处。
 * - 群 / 群话题："group:<gid>"
 * - 助手话题："assistant:<aid>@<tid>"
 * - 助手单聊 / 主对话："assistant:<aid>"
 */
export function conversationTarget(assistantId: string, place?: Pick<Place, "groupId" | "topicId"> | null): string {
  if (place?.groupId) return `group:${place.groupId}`;
  if (place?.topicId) return `assistant:${assistantId}@${place.topicId}`;
  return `assistant:${assistantId}`;
}

function decode(part: string | undefined): string | null {
  try {
    return part ? decodeURIComponent(part) : null;
  } catch {
    return null;
  }
}

/**
 * conversationTarget 的反向：点开推送去的地址（`/?a=<aid>`、`/#/chat/<aid>[/topic/<tid>]`、
 * `/#/group/<gid>`）对应哪个对话。页面上回到前台时靠它把已经读过的那几条通知收掉；认不出就返回 null。
 */
export function targetOfPushUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, "http://hob.invalid");
  } catch {
    return null;
  }
  const [kind, arg, sub, subArg] = parsed.hash.replace(/^#\/?/, "").split("/");
  const id = decode(arg);
  if (kind === "group" && id) return `group:${id}`;
  if (kind === "chat" && id) {
    const topic = sub === "topic" ? decode(subArg) : null;
    return topic ? `assistant:${id}@${topic}` : `assistant:${id}`;
  }
  const assistant = parsed.searchParams.get("a");
  return assistant ? `assistant:${assistant}` : null;
}
