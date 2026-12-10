/**
 * 知识库展示方式：列表 / 图标。
 *
 * 和界面样式、配色一样只存在当前浏览器（localStorage 的 hob.knowledge.view），不上传服务端；
 * 没存过、存坏了或隐私模式下无法读写时，安全回退到默认「列表」。
 */

export const KNOWLEDGE_VIEWS = ["list", "grid"] as const;

export type KnowledgeView = (typeof KNOWLEDGE_VIEWS)[number];

export const DEFAULT_KNOWLEDGE_VIEW: KnowledgeView = "list";

export const KNOWLEDGE_VIEW_KEY = "hob.knowledge.view";

export function isKnowledgeView(value: unknown): value is KnowledgeView {
  return typeof value === "string" && (KNOWLEDGE_VIEWS as readonly string[]).includes(value);
}

/** localStorage 里读上次用的知识库视图；读不出来或值非法时回退默认列表视图。 */
export function readStoredKnowledgeView(): KnowledgeView {
  try {
    const value = localStorage.getItem(KNOWLEDGE_VIEW_KEY);
    return isKnowledgeView(value) ? value : DEFAULT_KNOWLEDGE_VIEW;
  } catch {
    return DEFAULT_KNOWLEDGE_VIEW;
  }
}

export function storeKnowledgeView(view: KnowledgeView) {
  try {
    localStorage.setItem(KNOWLEDGE_VIEW_KEY, view);
  } catch {
    // 隐私模式或存储受限时只在当前页面生效
  }
}
