import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DelayedSkeleton } from "./Skeleton.tsx";

class MiniNode {
  nodeType: number;
  parentNode: MiniElement | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;
  constructor(nodeType: number, doc: MiniDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  appendChild(child: MiniNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as MiniElement;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: MiniNode, ref: MiniNode | null) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as MiniElement;
    const i = this.childNodes.indexOf(ref);
    if (i < 0) this.childNodes.push(child);
    else this.childNodes.splice(i, 0, child);
    return child;
  }
  removeChild(child: MiniNode) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
}

class MiniText extends MiniNode {
  nodeValue: string;
  constructor(text: string, doc: MiniDocument) { super(3, doc); this.nodeValue = text; }
  set data(v: string) { this.nodeValue = v; }
}

class MiniElement extends MiniNode {
  tagName: string;
  nodeName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  constructor(tag: string, doc: MiniDocument) {
    super(1, doc);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
  }
  get className() { return this.attributes.get("class") ?? ""; }
  set className(v: string) { this.attributes.set("class", v); }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  findAll(pred: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (n: MiniNode) => {
      if (n instanceof MiniElement && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class MiniDocument extends MiniNode {
  defaultView: Record<string, unknown> = {};
  documentElement: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null = null;
  constructor() {
    super(9, null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.documentElement = new MiniElement("html", this);
    this.body = new MiniElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) { return new MiniElement(tag, this); }
  createElementNS(_ns: string, tag: string) { return new MiniElement(tag, this); }
  createTextNode(text: string) { return new MiniText(text, this); }
  createComment() { return new MiniNode(8, this); }
  addEventListener() {}
  removeEventListener() {}
}

describe("DelayedSkeleton", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mountDom() {
    const doc = new MiniDocument();
    const win = {
      document: doc,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: class {},
      Node: MiniNode,
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
      addEventListener() {},
      removeEventListener() {},
    };
    doc.defaultView = win;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("Element", MiniElement);
    vi.stubGlobal("HTMLElement", MiniElement);
    vi.stubGlobal("HTMLIFrameElement", win.HTMLIFrameElement);
    vi.stubGlobal("Node", MiniNode);
    const { createRoot } = await import("react-dom/client");
    const host = doc.createElement("div");
    doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    return { host, root };
  }

  it("300ms 内不显示骨架，超过 300ms 才渲染对应形状", async () => {
    const { host, root } = await mountDom();

    await act(async () => {
      root.render(createElement(DelayedSkeleton, { kind: "cards", count: 3 }));
    });
    expect(host.childNodes).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(host.childNodes).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(host.findAll((el) => el.className.split(" ").includes("hob-sk-card"))).toHaveLength(3);
    expect(host.findAll((el) => el.getAttribute("role") === "status")).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
  });

  it("支持对话气泡、列表和详情骨架形状", async () => {
    const { host, root } = await mountDom();

    await act(async () => {
      root.render(createElement(DelayedSkeleton, { kind: "chat", count: 4, delay: 0 }));
    });
    expect(host.findAll((el) => el.className.split(" ").includes("hob-sk-msg"))).toHaveLength(4);
    expect(host.findAll((el) => el.className.split(" ").includes("mine"))).toHaveLength(2);

    await act(async () => {
      root.render(createElement(DelayedSkeleton, { kind: "list", count: 5, delay: 0 }));
    });
    expect(host.findAll((el) => el.className.split(" ").includes("hob-sk-lrow"))).toHaveLength(5);

    await act(async () => {
      root.render(createElement(DelayedSkeleton, { kind: "detail", count: 2, delay: 0 }));
    });
    expect(host.findAll((el) => el.className.split(" ").includes("hob-sk-group"))).toHaveLength(2);

    await act(async () => {
      root.unmount();
    });
  });
});
