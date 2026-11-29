// 选角表：新的头像设计流程里，每个助手在这套形象里演谁（设计见 .scratch/v2/design-avatar-identity.md）。
// 一次模型调用读完所有助手，给每个助手一行：角色中文名、出图用的英文外观、英文动作神态、带不带标志物。
// 用户可以在设计页改任何一行；出图提示词由代码按这张表拼（server/src/avatar-prompt.ts），不再让模型现写。

/** 一个助手在这套形象里的角色。 */
export interface AvatarRole {
  /** 演这个角色的是哪个助手 */
  assistantId: string;
  /** 角色中文名（2 到 6 个字），界面上显示 */
  name: string;
  /** 出图用的英文外观描述：一句名词短语，写是什么、主要特征，不带标志物 */
  subject: string;
  /** 英文动作神态：和标志物有关的一个小动作；不带标志物的助手也有一句神态，可以留空 */
  action: string;
  /** 带不带这个助手的标志物（默认带；主助手没有标志物） */
  emblem: boolean;
}

/** 选角表里这个助手的角色（没有就是没有）。 */
export function roleOf(roles: readonly AvatarRole[] | undefined, assistantId: string): AvatarRole | undefined {
  return roles?.find((role) => role.assistantId === assistantId);
}

/** 规范化一句英文（比较用）：小写、去掉标点和多余空白。 */
function normalizeEnglish(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * 世界是不是同一个角色的变体：模型对同一个角色会写同一句外观描述，所以每行外观都相同时算变体。
 * 变体世界里所有头像都是这个角色，差别只靠动作、标志物和颜色，出图时外观那一行换成「同参考图里的角色」。
 */
export function isSameCharacter(roles: readonly AvatarRole[]): boolean {
  if (roles.length < 2) return false;
  const first = normalizeEnglish(roles[0]!.subject);
  return Boolean(first) && roles.every((role) => normalizeEnglish(role.subject) === first);
}
