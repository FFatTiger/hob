// 助手行的右键 / 长按 / 键盘菜单：放在顶部、收起、助手设置。桌面右键或 Shift+F10，手机长按约 400ms。
import { t } from "../../../shared/i18n.ts";
import { useEffect, useRef } from "react";
import type { AssistantSummary } from "../../../shared/types.ts";
import { closeAssistantMenu, openAssistantMenu, openAssistantPanel, patchAssistant, select, useApp } from "../store.ts";
import { useHoldMenu, type HoldMenuHandlers } from "./hold-menu.ts";
import { menuItemsIn, moveMenuFocus } from "./use-menu.ts";

export type AssistantMenuHandlers = HoldMenuHandlers;

/**
 * 挂在助手头像 / 助手行上：右键、长按或键盘菜单键弹菜单。
 * 长按弹出后还会跟一次 click，takeHeld 让那个 click 不算数（不然会顺手把对话打开）。
 */
export function useAssistantMenu(a: AssistantSummary): {
  handlers: AssistantMenuHandlers;
  takeHeld: () => boolean;
} {
  return useHoldMenu((x, y) => openAssistantMenu(a.id, x, y));
}

/** 菜单本体（挂在 App 上，两种布局共用）。 */
export function AssistantMenu() {
  const s = useApp();
  const menu = s.menu;
  const box = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    if (document.activeElement instanceof HTMLElement && !box.current?.contains(document.activeElement)) {
      openerRef.current = document.activeElement;
    }
    const raf = requestAnimationFrame(() => {
      if (box.current && !box.current.contains(document.activeElement)) {
        menuItemsIn(box.current)[0]?.focus();
      }
    });
    const restoreFocus = () => {
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && opener.isConnected && !opener.closest("[inert]")) {
        opener.focus();
      }
    };
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) closeAssistantMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeAssistantMenu();
        restoreFocus();
        return;
      }
      if (e.key === "Tab") {
        const opener = openerRef.current;
        openerRef.current = null;
        closeAssistantMenu();
        if (opener && opener.isConnected && !opener.closest("[inert]")) opener.focus();
        return;
      }
      if (moveMenuFocus(box.current, e.key)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget;
      if (next instanceof Node && !box.current?.contains(next)) {
        closeAssistantMenu();
      }
    };
    const el = box.current;
    el?.addEventListener("focusout", onFocusOut);
    // 捕获阶段：点在其他控件上也先关菜单
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(raf);
      el?.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  if (!menu) return null;
  const a = s.assistants.find((x) => x.id === menu.id);
  if (!a) return null;

  const run = (fn: () => void) => {
    closeAssistantMenu();
    fn();
  };
  // 贴着窗口边弹的时候往里收，菜单不出界
  const items = a.primary ? 1 : 3;
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - 172));
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - (items * 34 + 16)));

  return (
    <div
      className="amenu"
      role="menu"
      aria-label={a.name}
      ref={box}
      style={{ left, top, transformOrigin: `${menu.x - left}px ${menu.y - top}px` }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {a.primary ? null : (
        <button role="menuitem" onClick={() => run(() => void patchAssistant(a.id, { pinned: !a.pinned }))}>
          {a.pinned ? t("取消置顶") : t("放在顶部")}
        </button>
      )}
      {a.primary ? null : (
        <button role="menuitem" onClick={() => run(() => void patchAssistant(a.id, { hidden: !a.hidden }))}>
          {a.hidden ? t("放回列表") : t("收起这个助手")}
        </button>
      )}
      <button
        role="menuitem"
        onClick={() =>
          run(() => {
            void select(a.id, false);
            openAssistantPanel();
          })
        }
      >
        {t("助手设置")}
      </button>
    </div>
  );
}
