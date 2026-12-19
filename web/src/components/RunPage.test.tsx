import { act, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobStep } from "../../../shared/types.ts";
import { procRows } from "../run-steps.ts";

vi.mock("../icons.tsx", () => ({ Icon: () => null }));
vi.mock("../store.ts", () => ({ fileUrl: vi.fn(), loadModels: vi.fn(), openFilePreview: vi.fn() }));
vi.mock("./Markdown.tsx", () => ({ Markdown: () => null }));
vi.mock("../sprites.tsx", () => ({ Avatar: () => null }));
vi.mock("../image-group.ts", () => ({ isPreviewImage: () => false }));
vi.mock("./ContextMeter.tsx", () => ({ ContextMeter: () => null }));
vi.mock("./Skeleton.tsx", () => ({ DelayedSkeleton: () => null }));
vi.mock("./Disclosure.tsx", () => ({ Disclosure: () => null }));
vi.mock("../steps.ts", () => ({ diffLines: () => [] }));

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
    const index = this.parentNode.childNodes.indexOf(this);
    return index >= 0 ? (this.parentNode.childNodes[index + 1] ?? null) : null;
  }
  appendChild(child: MiniNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as MiniElement;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: MiniNode, reference: MiniNode | null) {
    if (!reference) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as MiniElement;
    const index = this.childNodes.indexOf(reference);
    if (index < 0) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }
  removeChild(child: MiniNode) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
}

class MiniText extends MiniNode {
  nodeValue: string;
  constructor(text: string, doc: MiniDocument) {
    super(3, doc);
    this.nodeValue = text;
  }
  set data(value: string) { this.nodeValue = value; }
}

class MiniElement extends MiniNode {
  tagName: string;
  nodeName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  clientWidth = 600;
  clientHeight = 44;
  scrollWidth = 600;
  scrollLeft = 0;
  constructor(tag: string, doc: MiniDocument) {
    super(1, doc);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
  }
  get className() { return this.attributes.get("class") ?? ""; }
  set className(value: string) { this.attributes.set("class", value); }
  setAttribute(key: string, value: string) { this.attributes.set(key, String(value)); }
  getAttribute(key: string) { return this.attributes.get(key) ?? null; }
  removeAttribute(key: string) { this.attributes.delete(key); }
  addEventListener() {}
  removeEventListener() {}
  findAll(predicate: (element: MiniElement) => boolean): MiniElement[] {
    const found: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      if (node instanceof MiniElement && predicate(node)) found.push(node);
      for (const child of node.childNodes) visit(child);
    };
    visit(this);
    return found;
  }
}

class MiniDocument extends MiniNode {
  defaultView: Record<string, unknown> = {};
  documentElement: MiniElement;
  body: MiniElement;
  constructor() {
    super(9, null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.documentElement = new MiniElement("html", this);
    this.body = new MiniElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) { return new MiniElement(tag, this); }
  createElementNS(_namespace: string, tag: string) { return new MiniElement(tag, this); }
  createTextNode(text: string) { return new MiniText(text, this); }
  createComment() { return new MiniNode(8, this); }
  addEventListener() {}
  removeEventListener() {}
}

const START = "2026-12-01T01:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(START) + seconds * 1000).toISOString();
const readStep = (id: string, seconds: number, extra: Partial<JobStep> = {}): JobStep => ({ id, kind: "tool", at: at(seconds), name: "read", title: "读取数据", args: { path: "data.csv" }, ...extra });

async function mount() {
  const document = new MiniDocument();
  const window = {
    document,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: class {},
    Node: MiniNode,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    addEventListener() {},
    removeEventListener() {},
  };
  document.defaultView = window;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("Node", MiniNode);
  vi.stubGlobal("Element", MiniElement);
  vi.stubGlobal("HTMLElement", MiniElement);
  vi.stubGlobal("HTMLIFrameElement", window.HTMLIFrameElement);
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  return { host, root };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("StageBars", () => {
  it("思考柱变成工具柱时复用同一个已挂载元素", async () => {
    const { host, root } = await mount();
    const { StageBars } = await import("./RunPage.tsx");
    const firstRows = procRows([
      readStep("read", 0, { durationMs: 5_000 }),
      { id: "think", kind: "thinking", at: at(5), text: "继续判断" },
    ], START, true);
    const secondRows = procRows([
      readStep("read", 0, { durationMs: 5_000 }),
      readStep("bash", 5, { name: "bash", title: "运行检查", args: { command: "check" }, running: true }),
    ], START, true);

    await act(async () => {
      root.render(createElement(StageBars, { rows: firstRows, elapsedMs: 10_000 }));
    });
    const before = host.findAll((element) => element.className.split(" ").includes("run-bar"));
    expect(before).toHaveLength(2);
    const pending = before[1]!;
    expect(pending.className).toContain("k-read");

    await act(async () => {
      root.render(createElement(StageBars, { rows: secondRows, elapsedMs: 10_000 }));
    });
    const after = host.findAll((element) => element.className.split(" ").includes("run-bar"));
    expect(after).toHaveLength(2);
    expect(after[1]).toBe(pending);
    expect(after[1]!.className).toContain("k-run");
    expect(after[1]!.className).toContain("cur");

    await act(async () => {
      root.unmount();
    });
  });
});
