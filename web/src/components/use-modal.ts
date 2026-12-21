// 统一模态层行为：背景 inert、进入聚焦、双向 Tab 循环、顶层 Esc 关闭、退出还焦。
// 支持嵌套（例如文字阅读页上再开大图、云桌面全屏上再开删除确认），退出顶层后自动恢复下一层交互。
import { useEffect, useRef, type RefObject } from "react";

interface ModalEntry {
  id: symbol;
  ref: RefObject<HTMLElement | null>;
  onClose: () => void;
  prevFocus: HTMLElement | null;
}

const modalStack: ModalEntry[] = [];
const managedInert = new Set<HTMLElement>();

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** 浮层菜单/下拉框/轻提示可能 portal 到 body 下，隔离背景时保留其交互。 */
const KEEP_INTERACTIVE_SELECTOR = "[role='menu'], [role='listbox'], .amenu, .plus-menu, .mention-pop, .select-popup, .toast-stack, [data-modal-keep]";
const NON_RENDERED_TAGS = new Set(["SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "TEMPLATE"]);

function isVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  if (el.closest("[inert], [hidden]")) return false;
  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  if (el.getClientRects().length === 0) return false;
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isVisible);
}

function clearManagedInert(): void {
  for (const el of managedInert) {
    if (el.getAttribute("data-modal-inert") === "1") {
      el.inert = false;
      el.removeAttribute("data-modal-inert");
    }
  }
  managedInert.clear();
}

function syncModalInert(): void {
  clearManagedInert();
  const top = modalStack.at(-1);
  const topEl = top?.ref.current;
  if (!topEl || !document.body.contains(topEl)) return;
  let node: HTMLElement | null = topEl;
  while (node && node !== document.body && node.parentElement) {
    for (const sibling of Array.from(node.parentElement.children)) {
      if (sibling === node || !(sibling instanceof HTMLElement)) continue;
      if (NON_RENDERED_TAGS.has(sibling.tagName)) continue;
      if (sibling.matches(KEEP_INTERACTIVE_SELECTOR)) continue;
      if (sibling.inert) continue;
      sibling.inert = true;
      sibling.setAttribute("data-modal-inert", "1");
      managedInert.add(sibling);
    }
    node = node.parentElement;
  }
}

export function isTopModal(id: symbol): boolean {
  return modalStack.at(-1)?.id === id;
}

export function useModal({
  ref,
  active,
  onClose,
  initialFocus,
}: {
  ref: RefObject<HTMLElement | null>;
  active: boolean;
  onClose: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
}): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialFocusRef = useRef(initialFocus);
  initialFocusRef.current = initialFocus;
  const wasActiveRef = useRef(false);
  const openerRef = useRef<HTMLElement | null>(null);
  // 在 render 阶段记下 opener：避免子元素 autoFocus 在 commit 阶段提前夺走焦点导致 useEffect 记错 prevFocus
  if (active && !wasActiveRef.current && typeof document !== "undefined" && typeof HTMLElement !== "undefined") {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasActiveRef.current = active;

  useEffect(() => {
    if (!active) return;
    const id = Symbol("modal");
    const captured = openerRef.current;
    const fallback = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevFocus = captured && !ref.current?.contains(captured) ? captured : (fallback && !ref.current?.contains(fallback) ? fallback : null);
    openerRef.current = null;
    const entry: ModalEntry = {
      id,
      ref,
      onClose: () => onCloseRef.current(),
      prevFocus,
    };
    modalStack.push(entry);
    syncModalInert();

    const raf = requestAnimationFrame(() => {
      syncModalInert();
      if (modalStack.at(-1)?.id !== id) return;
      const el = ref.current;
      if (!el) return;
      const target = initialFocusRef.current?.current;
      if (target && el.contains(target) && isVisible(target)) {
        target.focus({ preventScroll: true });
        return;
      }
      if (el.contains(document.activeElement)) return;
      const first = getFocusableElements(el)[0];
      if (first) {
        first.focus({ preventScroll: true });
      } else {
        if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
        el.focus({ preventScroll: true });
      }
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (modalStack.at(-1)?.id !== id) return;
      if (event.isComposing || event.defaultPrevented) return;
      const el = ref.current;
      if (!el) return;

      if (event.key === "Escape") {
        // 如果当前焦点在弹出的菜单、外置下拉列表或已展开的 listbox 触发器上，先让它自己收起
        const popup = event.target instanceof Element ? event.target.closest("[role='menu'], .select-popup, [role='listbox'], [aria-haspopup='listbox'][aria-expanded='true']") : null;
        if (popup && (!el.contains(popup) || popup.matches("[role='menu'], .select-popup, [aria-haspopup='listbox'][aria-expanded='true']"))) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === "Tab") {
        const activeEl = document.activeElement;
        const popup = activeEl instanceof Element ? activeEl.closest("[role='menu'], .select-popup, [role='listbox']") : null;
        if (popup && (!el.contains(popup) || popup.matches("[role='menu'], .select-popup"))) return;
        const focusables = getFocusableElements(el);
        if (!focusables.length) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (!(activeEl instanceof HTMLElement) || !el.contains(activeEl)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && activeEl === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && activeEl === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKeyDown, true);
      const idx = modalStack.findIndex((item) => item.id === id);
      const wasTop = idx === modalStack.length - 1;
      if (idx >= 0) modalStack.splice(idx, 1);
      syncModalInert();
      if (wasTop && prevFocus && prevFocus.isConnected && !prevFocus.closest("[inert]")) {
        prevFocus.focus({ preventScroll: true });
      }
    };
  }, [active, ref]);
}
