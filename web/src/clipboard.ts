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
  if (!text || typeof document === "undefined" || typeof document.createElement !== "function" || typeof document.execCommand !== "function") {
    return false;
  }
  const view = document.defaultView;
  const scroll = view && { left: view.scrollX, top: view.scrollY };
  const active = document.activeElement ?? null;
  const container = findFallbackContainer(active);
  if (!container) return false;

  // 输入框的选择独立于文档 Range。弹窗夺回焦点时，浏览器可能折叠它。
  const field = active?.tagName === "INPUT" || active?.tagName === "TEXTAREA" ? active as HTMLInputElement | HTMLTextAreaElement : null;
  const fieldRange = field && field.selectionStart !== null && field.selectionEnd !== null
    ? { start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection ?? undefined }
    : null;
  const selection = document.getSelection?.() ?? null;
  // Range 不记录拖选方向，单选区额外保存起点和终点。
  const endpoints = selection?.rangeCount === 1 && selection.anchorNode && selection.focusNode
    ? { anchor: selection.anchorNode, start: selection.anchorOffset, focus: selection.focusNode, end: selection.focusOffset }
    : null;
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
    // 弹窗可能抢回焦点；此时 copy 仍可能返回 true，实际复制的是旧选区。
    if (document.activeElement !== area) return false;
    area.select?.();
    area.setSelectionRange?.(0, area.value.length);
    if (document.activeElement !== area || area.selectionStart !== 0 || area.selectionEnd !== area.value.length) return false;
    return Boolean(document.execCommand("copy"));
  } catch {
    return false;
  } finally {
    area.remove?.();
    if (selection) {
      try {
        if (endpoints && selection.setBaseAndExtent) {
          selection.setBaseAndExtent(endpoints.anchor, endpoints.start, endpoints.focus, endpoints.end);
        } else {
          selection.removeAllRanges();
          for (const range of savedRanges) selection.addRange(range);
        }
      } catch {
        // 选区节点已卸载时跳过恢复
      }
    }
    if (active && "focus" in active && typeof (active as HTMLElement).focus === "function") {
      try {
        (active as HTMLElement).focus({ preventScroll: true });
        if (field && fieldRange) field.setSelectionRange(fieldRange.start, fieldRange.end, fieldRange.direction);
      } catch {
        // 忽略不可聚焦的原元素
      }
    }
    // 弹窗可能自行 focus()，导致 preventScroll 失效。
    if (view && scroll && (view.scrollX !== scroll.left || view.scrollY !== scroll.top)) {
      view.scrollTo({ ...scroll, behavior: "instant" });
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
