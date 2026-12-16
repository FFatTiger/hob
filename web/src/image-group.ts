import { fileKind } from "../../shared/files.ts";
import { t } from "../../shared/i18n.ts";
import { attachmentName, isImagePath } from "../../shared/media.ts";
import type { Card, CardElement, CardRecord, CardText, Item } from "../../shared/types.ts";
import { cardElementChildren, mayHaveInlineCards, parseReply } from "simple-intelligent-ui";
import { resolveInlineCardRecord } from "../../shared/cards.ts";
import { markdownImages, SAFE_IMAGE_SRC } from "./markdown.ts";

export type ViewerImage = { path: string; name: string; external?: boolean };
export type ImageGroup = { images: ViewerImage[]; index: number };

export function isPreviewImage(path: string) {
  const kind = fileKind(path);
  return kind === "image" || kind === "svg";
}

export function fileImage(path: string, name = path.split("/").pop() || path): ViewerImage {
  return { path, name };
}

export const embeddedImageSelector = "[data-markdown] img, .hc-preview img";

function embeddedImage(img: HTMLImageElement): ViewerImage {
  return { path: img.getAttribute("src")!, name: img.alt || t("图片"), external: true };
}

/** 对话有虚拟列表，离屏消息和收起的相册没有完整 DOM，打开时才按消息顺序取快照。 */
export const conversations = new WeakMap<Element, readonly Item[]>();

export function conversationImages(items: readonly Item[], cards: Record<string, CardRecord>, itemId: string, selected: ViewerImage, occurrence = 0): ImageGroup {
  const images: ViewerImage[] = [];
  let index = -1;
  function cardText(value?: CardText | { content: CardText }): string {
    return typeof value === "string" ? value : value ? cardText(value.content) : "";
  }
  function visitCard(card?: Card) {
    if (!card) return;
    images.push(...markdownImages(cardText(card.header?.subtitle)));
    visit(card.body.elements);
  }
  function visit(elements: readonly CardElement[]) {
    for (const el of elements) {
      if (el.tag === "img" && el.src && SAFE_IMAGE_SRC.test(el.src.trim())) {
        images.push({ path: el.src.trim(), name: cardText(el.alt) || t("图片"), external: true });
      } else if (el.tag === "markdown" || el.tag === "callout") images.push(...markdownImages(cardText(el.content)));
      else if (el.tag === "carousel") {
        for (const slide of el.slides) if (SAFE_IMAGE_SRC.test(slide.cover)) {
          images.push({ path: slide.cover, name: cardText(slide.alt) || cardText(slide.title) || t("图片"), external: true });
        }
      } else visit(cardElementChildren(el));
    }
  }
  for (const item of items) {
    const start = images.length;
    if (item.kind === "user" && item.files) {
      // 照片排在气泡前，SVG 等文件在气泡里。
      for (const photo of [true, false]) for (const path of item.files) {
        if (!path.startsWith("pending/") && isImagePath(path) === photo && isPreviewImage(path)) images.push(fileImage(path, attachmentName(path)));
      }
    } else if (item.kind === "file" && item.path && isPreviewImage(item.path)) images.push(fileImage(item.path, item.name));
    else if (item.kind === "image" && item.status === "done" && item.path) images.push(fileImage(item.path));
    else if (item.kind === "card") visitCard(cards[item.cardId]?.card);
    else if (item.kind === "assistant") {
      if (!mayHaveInlineCards(item.text)) images.push(...markdownImages(item.text));
      else {
        let n = 0;
        for (const segment of parseReply(item.text, { streaming: Boolean(item.streaming) }).segments) {
          if (segment.type === "card") {
            const cardIndex = n++;
            const record = resolveInlineCardRecord((id) => cards[id], item.cards, segment.card, { itemId: item.id, cardIndex, digest: segment.digest });
            visitCard(record?.card ?? segment.card);
          } else images.push(...markdownImages(segment.text));
        }
      }
    }
    if (item.id === itemId) {
      for (let i = start; i < images.length; i++) {
        if (images[i]!.path === selected.path && occurrence-- === 0) { index = i; break; }
      }
    }
  }
  return index < 0 ? { images: [selected], index: 0 } : { images, index };
}

/** 文件列表按实际显示顺序取同一范围内的行。用节点定位，重复出现的同一路径也能点准。 */
export function collectImages(selected: ViewerImage, origin: HTMLElement | undefined, cards: Record<string, CardRecord>): ImageGroup {
  const scope = origin?.closest("[data-image-group]") ?? origin?.closest("[data-markdown]");
  if (origin && scope) {
    const items = conversations.get(scope);
    const row = origin.closest<HTMLElement>("[data-item-id]");
    if (items && row?.dataset.itemId) {
      const duplicates = selected.external ? [...row.querySelectorAll(embeddedImageSelector)].filter(img => img.getAttribute("src") === selected.path) : [];
      return conversationImages(items, cards, row.dataset.itemId, selected, Math.max(0, duplicates.indexOf(origin)));
    }
    const nodes = [...scope.querySelectorAll<HTMLElement>(`[data-image-path], ${embeddedImageSelector}`)].filter(el => (el.closest("[data-image-group]") ?? el.closest("[data-markdown]")) === scope);
    const index = nodes.indexOf(origin);
    if (index >= 0) return { index, images: nodes.map(el => el.dataset.imagePath ? fileImage(el.dataset.imagePath, el.dataset.imageName) : embeddedImage(el as HTMLImageElement)) };
  }
  return { images: [selected], index: 0 };
}
