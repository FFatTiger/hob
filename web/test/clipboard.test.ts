import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "../src/clipboard.ts";

// 带下划线的路径、代码、加粗、引用：复制时一个字符都不能删
const RAW = "**结论**\n\n- 看 `client/src/runtime/store.ts`\n- 路径 a_b_c 和 __init__.py\n- 提到 [文档](https://example.com/x_y)\n\n> 引用 #1";

type StubTextarea = {
  value: string;
  readOnly: boolean;
  tabIndex: number;
  attrs: Record<string, string>;
  style: Record<string, string>;
  setAttribute: (name: string, value: string) => void;
  focus: ReturnType<typeof vi.fn>;
  select: ReturnType<typeof vi.fn>;
  setSelectionRange: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
};

function stubDom(options: {
  execResult?: boolean | (() => boolean);
  activeDialog?: { inert?: boolean; role?: string };
  topOpenDialog?: { inert?: boolean };
  hasSavedSelection?: boolean;
} = {}) {
  const appended: Array<{ parent: string; node: StubTextarea }> = [];
  const created: StubTextarea[] = [];
  const activeFocus = vi.fn();

  const makeContainer = (name: string, inert = false) => ({
    name,
    hasAttribute: (attr: string) => attr === "inert" && inert,
    appendChild: vi.fn((node: StubTextarea) => {
      appended.push({ parent: name, node });
      return node;
    }),
  });

  const body = makeContainer("body");
  const activeModal = options.activeDialog ? makeContainer(options.activeDialog.role ?? "dialog", Boolean(options.activeDialog.inert)) : null;
  const topDialog = options.topOpenDialog ? makeContainer("top-dialog", Boolean(options.topOpenDialog.inert)) : null;

  const activeElement = {
    focus: activeFocus,
    closest: vi.fn((selector: string) => (activeModal && selector.includes("dialog") ? activeModal : null)),
  };

  const clonedRange = { id: "saved-range" };
  const selection = options.hasSavedSelection
    ? {
        rangeCount: 1,
        getRangeAt: vi.fn(() => ({ cloneRange: () => clonedRange })),
        removeAllRanges: vi.fn(),
        addRange: vi.fn(),
      }
    : {
        rangeCount: 0,
        getRangeAt: vi.fn(),
        removeAllRanges: vi.fn(),
        addRange: vi.fn(),
      };

  const execCommand = vi.fn((cmd: string) => {
    if (cmd !== "copy") return false;
    if (typeof options.execResult === "function") return options.execResult();
    return options.execResult ?? true;
  });

  const doc = {
    body,
    activeElement,
    createElement: vi.fn((tag: string) => {
      expect(tag).toBe("textarea");
      const area: StubTextarea = {
        value: "",
        readOnly: false,
        tabIndex: 0,
        attrs: {},
        style: {},
        setAttribute(name: string, value: string) {
          this.attrs[name] = value;
        },
        focus: vi.fn(),
        select: vi.fn(),
        setSelectionRange: vi.fn(),
        remove: vi.fn(),
      };
      created.push(area);
      return area;
    }),
    querySelectorAll: vi.fn(() => (topDialog ? [topDialog] : [])),
    getSelection: vi.fn(() => selection),
    execCommand,
  };

  vi.stubGlobal("document", doc);
  return { doc, body, activeModal, topDialog, activeFocus, selection, clonedRange, execCommand, appended, created };
}

afterEach(() => vi.unstubAllGlobals());

describe("复制", () => {
  it("优先走标准 Clipboard API，原文 Markdown 标记和下划线一个字符不少", async () => {
    const writeText = vi.fn(async () => {});
    const dom = stubDom();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    expect(await copyText(RAW)).toBe(true);
    expect(writeText).toHaveBeenCalledWith(RAW);
    expect(dom.execCommand).not.toHaveBeenCalled();
  });

  it("非安全上下文（无 navigator.clipboard）时降级走 textarea + execCommand，并兼容 iOS Safari 与焦点/选区恢复", async () => {
    const dom = stubDom({ execResult: true, hasSavedSelection: true });
    vi.stubGlobal("navigator", {});

    expect(await copyText(RAW)).toBe(true);
    expect(dom.execCommand).toHaveBeenCalledWith("copy");
    expect(dom.appended).toHaveLength(1);
    expect(dom.appended[0]?.parent).toBe("body");

    const area = dom.created[0]!;
    expect(area.value).toBe(RAW);
    expect(area.readOnly).toBe(true);
    expect(area.attrs.readonly).toBe("");
    expect(area.attrs["aria-hidden"]).toBe("true");
    expect(area.style.fontSize).toBe("16px");
    expect(area.style.userSelect).toBe("text");
    expect(area.style.webkitUserSelect).toBe("text");
    expect(area.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(area.select).toHaveBeenCalledTimes(1);
    expect(area.setSelectionRange).toHaveBeenCalledWith(0, RAW.length);
    expect(area.remove).toHaveBeenCalledTimes(1);
    expect(dom.selection.removeAllRanges).toHaveBeenCalledTimes(1);
    expect(dom.selection.addRange).toHaveBeenCalledWith(dom.clonedRange);
    expect(dom.activeFocus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("Clipboard API 拒绝写入时自动降级到 execCommand", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    const dom = stubDom({ execResult: true });
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    expect(await copyText(RAW)).toBe(true);
    expect(writeText).toHaveBeenCalledWith(RAW);
    expect(dom.execCommand).toHaveBeenCalledWith("copy");
  });

  it("当前焦点位于弹窗 dialog 内时，将临时 textarea 挂进弹窗容器避免被焦点陷阱/top-layer 拦截", async () => {
    const dom = stubDom({ activeDialog: { role: "dialog" } });
    vi.stubGlobal("navigator", {});

    expect(await copyText(RAW)).toBe(true);
    expect(dom.appended[0]?.parent).toBe("dialog");
    expect(dom.body.appendChild).not.toHaveBeenCalled();
  });

  it("activeElement 不在弹窗内但页面存在打开的原生 <dialog open> 时，挂载到顶层 <dialog open>", async () => {
    const dom = stubDom({ topOpenDialog: { inert: false } });
    vi.stubGlobal("navigator", {});

    expect(await copyText(RAW)).toBe(true);
    expect(dom.appended[0]?.parent).toBe("top-dialog");
  });

  it("弹窗处于 inert 状态时回退挂载到 document.body", async () => {
    const dom = stubDom({ activeDialog: { role: "dialog", inert: true } });
    vi.stubGlobal("navigator", {});

    expect(await copyText(RAW)).toBe(true);
    expect(dom.appended[0]?.parent).toBe("body");
  });

  it("没有剪贴板且无 DOM 环境时返回 false", async () => {
    vi.stubGlobal("navigator", {});
    expect(await copyText(RAW)).toBe(false);
  });

  it("Clipboard API 拒绝且 execCommand 返回 false 或抛错时返回 false 并清理 DOM", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const domFalse = stubDom({ execResult: false });
    expect(await copyText(RAW)).toBe(false);
    expect(domFalse.created[0]?.remove).toHaveBeenCalledTimes(1);

    const domThrow = stubDom({
      execResult: () => {
        throw new Error("blocked");
      },
    });
    expect(await copyText(RAW)).toBe(false);
    expect(domThrow.created[0]?.remove).toHaveBeenCalledTimes(1);
  });
});
