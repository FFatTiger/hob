import { useEffect, useLayoutEffect, useRef, useState } from "react";

const MENU_ITEM_SELECTOR = "button:not([disabled]), [role='menuitem']:not([disabled]), [role='menuitemradio']:not([disabled])";

export function menuItemsIn(box: HTMLElement | null): HTMLElement[] {
  if (!box) return [];
  return Array.from(box.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)).filter(
    (el) => !el.hidden && el.getClientRects().length > 0,
  );
}

/** 在菜单项之间用方向键 / Home / End 移动焦点；返回是否已处理。 */
export function moveMenuFocus(box: HTMLElement | null, key: string): boolean {
  const items = menuItemsIn(box);
  if (!items.length) return false;
  const active = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
  if (key === "ArrowDown") {
    items[(active + 1 + items.length) % items.length]!.focus();
    return true;
  }
  if (key === "ArrowUp") {
    items[(active - 1 + items.length) % items.length]!.focus();
    return true;
  }
  if (key === "Home") {
    items[0]!.focus();
    return true;
  }
  if (key === "End") {
    items[items.length - 1]!.focus();
    return true;
  }
  return false;
}

/** 行尾的菜单向左展开（right）；行首的按钮向右展开（left）。 */
export function useMenu(align: "left" | "right" = "right", options?: { onEscape?: () => boolean }) {
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const onEscapeRef = useRef(options?.onEscape);
  onEscapeRef.current = options?.onEscape;

  const close = (restoreFocus = false) => {
    const anchor = menu?.anchor;
    setMenu(null);
    if (restoreFocus && anchor && anchor.isConnected && !anchor.closest("[inert]")) {
      requestAnimationFrame(() => anchor.focus());
    }
  };

  useLayoutEffect(() => {
    if (!menu || !box.current) return;
    const anchor = menu.anchor.getBoundingClientRect();
    const rect = box.current.getBoundingClientRect();
    const x = align === "left" ? anchor.left : anchor.right - rect.width;
    box.current.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    // 下面放不下就开在按钮上面（比如输入框里的加号），不压住按钮
    const below = anchor.bottom + 4 + rect.height <= window.innerHeight - 8;
    box.current.style.top = `${below ? anchor.bottom + 4 : Math.max(8, anchor.top - rect.height - 4)}px`;
  });

  useEffect(() => {
    if (!menu) return;
    const raf = requestAnimationFrame(() => {
      if (box.current && !box.current.contains(document.activeElement)) {
        menuItemsIn(box.current)[0]?.focus();
      }
    });
    const outside = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node) && !menu.anchor.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (onEscapeRef.current?.()) return;
        const anchor = menu.anchor;
        setMenu(null);
        if (anchor.isConnected && !anchor.closest("[inert]")) anchor.focus();
        return;
      }
      if (e.key === "Tab") {
        const anchor = menu.anchor;
        setMenu(null);
        if (anchor.isConnected && !anchor.closest("[inert]")) anchor.focus();
        return;
      }
      if (moveMenuFocus(box.current, e.key)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget;
      if (next instanceof Node && !box.current?.contains(next) && !menu.anchor.contains(next)) {
        setMenu(null);
      }
    };
    // 菜单自己能滚（知识库多时）；外面滚动时，只有按钮跟着动了才关。
    // 回复边出边自动滚到底，滚的是对话列表，输入框上的按钮不动，菜单照常开着
    const at = menu.anchor.getBoundingClientRect();
    const scroll = (e: Event) => {
      if (box.current?.contains(e.target as Node)) return;
      const now = menu.anchor.getBoundingClientRect();
      if (now.top !== at.top || now.left !== at.left) setMenu(null);
    };
    const el = box.current;
    el?.addEventListener("focusout", onFocusOut);
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", scroll, true);
    return () => {
      cancelAnimationFrame(raf);
      el?.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [menu]);

  return {
    menu, box, close,
    toggle: (id: string, anchor: HTMLElement) => setMenu((current) => current?.id === id ? null : { id, anchor }),
  };
}
