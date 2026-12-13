// 复制进剪贴板。原文一字不改：模型回复里的 Markdown 标记、下划线路径都要留着，
// 只有回复引用的摘要才走 plain()。先走标准 Clipboard API；在非安全上下文（如局域网 http）
// 或浏览器拒绝异步写入时，降级用只读 textarea + document.execCommand("copy")。
// 两种方式都写不进去返回 false，由调用方提示，不假装成功。

function findFallbackContainer(active: Element | null): Element | null {
  const modal =
    active?.closest?.("dialog[open], [role='dialog'], [aria-modal='true']") ??
    Array.from(document.querySelectorAll?.("dialog[open]") ?? []).at(-1) ??
    null;
  if (modal && !modal.hasAttribute?.("inert") && typeof modal.appendChild === "function") {
    return modal;
  }
  return document.body ?? null;
}

function copyViaExecCommand(text: string): boolean {
  if (typeof document === "undefined" || typeof document.createElement !== "function" || typeof document.execCommand !== "function") {
    return false;
  }
  const active = document.activeElement ?? null;
  const container = findFallbackContainer(active);
  if (!container) return false;

  const selection = document.getSelection?.() ?? null;
  const savedRanges: Range[] = [];
  if (selection && selection.rangeCount > 0) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      try {
        savedRanges.push(selection.getRangeAt(i).cloneRange());
      } catch {
        // 忽略无法克隆的选区
      }
    }
  }

  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.setAttribute("readonly", "");
  area.setAttribute("aria-hidden", "true");
  area.tabIndex = -1;
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.left = "0";
  area.style.width = "1px";
  area.style.height = "1px";
  area.style.padding = "0";
  area.style.border = "0";
  area.style.outline = "0";
  area.style.background = "transparent";
  area.style.opacity = "0";
  area.style.pointerEvents = "none";
  // iOS Safari：16px 避免聚焦时自动缩放；显式允许选中，防止祖先元素 user-select: none 导致选不中
  area.style.fontSize = "16px";
  area.style.userSelect = "text";
  (area.style as CSSStyleDeclaration & { webkitUserSelect?: string }).webkitUserSelect = "text";

  try {
    container.appendChild(area);
    area.focus?.({ preventScroll: true });
    area.select?.();
    area.setSelectionRange?.(0, area.value.length);
    return Boolean(document.execCommand("copy"));
  } catch {
    return false;
  } finally {
    area.remove?.();
    if (selection) {
      try {
        selection.removeAllRanges();
        for (const range of savedRanges) selection.addRange(range);
      } catch {
        // 选区节点已卸载时跳过恢复
      }
    }
    if (active && "focus" in active && typeof (active as HTMLElement).focus === "function") {
      try {
        (active as HTMLElement).focus({ preventScroll: true });
      } catch {
        // 忽略不可聚焦的原元素
      }
    }
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clipboard?.writeText) {
      await clipboard.writeText(text);
      return true;
    }
  } catch {
    // 降级到 execCommand（例如局域网 http、权限被拒或弹窗限制）
  }
  return copyViaExecCommand(text);
}
