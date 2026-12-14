import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Anchored floating menu hook for card dropdowns. */
export function useMenu(align: "left" | "right" = "right") {
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!menu || !box.current) return;
    const anchor = menu.anchor.getBoundingClientRect();
    const rect = box.current.getBoundingClientRect();
    const x = align === "left" ? anchor.left : anchor.right - rect.width;
    box.current.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    const below = anchor.bottom + 4 + rect.height <= window.innerHeight - 8;
    box.current.style.top = `${below ? anchor.bottom + 4 : Math.max(8, anchor.top - rect.height - 4)}px`;
  });
  useEffect(() => {
    if (!menu) return;
    const outside = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node) && !menu.anchor.contains(e.target as Node)) setMenu(null);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setMenu(null); }
    };
    const at = menu.anchor.getBoundingClientRect();
    const scroll = (e: Event) => {
      if (box.current?.contains(e.target as Node)) return;
      const now = menu.anchor.getBoundingClientRect();
      if (now.top !== at.top || now.left !== at.left) setMenu(null);
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape, true);
    document.addEventListener("scroll", scroll, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape, true);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [menu]);
  return {
    menu,
    box,
    close: () => setMenu(null),
    toggle: (id: string, anchor: HTMLElement) => setMenu((current) => (current?.id === id ? null : { id, anchor })),
  };
}
