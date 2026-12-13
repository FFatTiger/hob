import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { MemoryConfig, SkillsView } from "../../shared/types.ts";
import "../src/i18n/en/index.ts";

const storeMocks = vi.hoisted(() => ({
  loadMemory: vi.fn(),
  saveMemoryProvider: vi.fn(),
  saveMemoryLore: vi.fn(),
  testMemoryLore: vi.fn(),
  loadLoreImport: vi.fn(),
  importLore: vi.fn(),
  putKioku: vi.fn(),
  kiokuTest: vi.fn(),
  startKiokuDeviceAuth: vi.fn(),
  pollKiokuDeviceAuth: vi.fn(),
  cancelKiokuDeviceAuth: vi.fn(),
  kiokuImport: vi.fn(),
  importKioku: vi.fn(),
  migrateLocalMemoryToKioku: vi.fn(),
  loadSkills: vi.fn(),
  saveSettings: vi.fn(),
  deleteSkill: vi.fn(),
  rollbackGeneralSkill: vi.fn(),
}));

const clipboardMocks = vi.hoisted(() => ({
  copyText: vi.fn(async () => true),
}));

vi.mock("../src/store.ts", () => ({
  MOCK: false,
  useApp: () => ({
    assistants: [],
    groups: [],
    jobs: {},
    steps: {},
    panelStack: [],
    sub: null,
    settings: { revision: 1, settings: {} },
    locale: "zh-CN",
  }),
  getState: () => ({ notice: null }),
  closeSub: () => {},
  openSub: () => {},
  ...storeMocks,
}));

vi.mock("../src/clipboard.ts", () => ({
  copyText: clipboardMocks.copyText,
}));

import { DeviceCodeLoginCard, safeHttpUrl } from "../src/components/DeviceCodeCard.tsx";
import { toolStepIcon } from "../src/components/JobDetail.tsx";
import { MemorySection, SkillsSection, shouldShowLoreSkills } from "../src/components/Settings.tsx";
import { KiokuPanel, kiokuTestReason, renderKiokuStatusExtra } from "../src/components/memory/KiokuPanel.tsx";
import { LocalMigrateCard } from "../src/components/memory/LocalMigrateCard.tsx";
import { LorePanel } from "../src/components/memory/LorePanel.tsx";
import { MEMORY_PROVIDER_PANELS, getMemoryProviderPanel } from "../src/components/memory/registry.ts";

function makeMemoryConfig(overrides: Partial<MemoryConfig> = {}): MemoryConfig {
  return {
    revision: 1,
    provider: "local",
    providerExplicit: false,
    lorePlugin: "1.12.5",
    lore: { configured: false, baseUrl: null, source: "none", tokenConfigured: false },
    kioku: { configured: false, baseUrl: null, source: "none", deployed: false, keyConfigured: false },
    localMemory: { hasEntries: false, entryCount: 0, migratedCount: 0, remainingCount: 0 },
    ...overrides,
  };
}

const noop = () => {};
const noopAsync = async () => {};

// ---- 轻量内存 DOM，供 Node/Vitest 下直接驱动 React 19 createRoot + act 交互测试 ----

class FakeNode {
  nodeType: number;
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  constructor(nodeType: number, doc: FakeDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  appendChild(child: FakeNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as FakeElement;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeNode, ref: FakeNode | null) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as FakeElement;
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: FakeNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(v, this.ownerDocument));
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(text: string, doc: FakeDocument) {
    super(3, doc);
    this.nodeValue = text;
  }
  get data() { return this.nodeValue; }
  set data(v: string) { this.nodeValue = v; }
  get textContent() { return this.nodeValue; }
  set textContent(v: string) { this.nodeValue = v; }
}

class FakeEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  target: FakeElement | null = null;
  currentTarget: FakeElement | null = null;
  defaultPrevented = false;
  cancelBubble = false;
  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean } = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.cancelBubble = true; }
}

class FakeElement extends FakeNode {
  tagName: string;
  nodeName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, unknown> = {
    setProperty(this: Record<string, unknown>, k: string, v: string) { this[k] = v; },
    removeProperty(this: Record<string, unknown>, k: string) { delete this[k]; },
  };
  listeners = new Map<string, Set<(e: FakeEvent) => void>>();
  disabled = false;
  checked = false;
  type = "";
  _value = "";
  defaultValue = "";
  defaultChecked = false;
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;
  constructor(tag: string, doc: FakeDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, doc);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.namespaceURI = ns;
    if (this.tagName === "INPUT") this.type = "text";
  }
  get value() { return this._value; }
  set value(v: string) { this._value = String(v); }
  get className() { return this.attributes.get("class") ?? ""; }
  set className(v: string) { this.attributes.set("class", v); }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v));
    if (k === "disabled") this.disabled = true;
    if (k === "value") this._value = String(v);
    if (k === "type") this.type = String(v);
  }
  getAttribute(k: string) { return this.attributes.has(k) ? this.attributes.get(k)! : null; }
  removeAttribute(k: string) {
    this.attributes.delete(k);
    if (k === "disabled") this.disabled = false;
  }
  hasAttribute(k: string) { return this.attributes.has(k); }
  addEventListener(type: string, fn: (e: FakeEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(evt: FakeEvent) {
    evt.target = this;
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement) {
        evt.currentTarget = cur;
        for (const fn of [...(cur.listeners.get(evt.type) ?? [])]) fn.call(cur, evt);
        if (evt.cancelBubble || !evt.bubbles) break;
      }
      cur = cur.parentNode;
    }
    return !evt.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new FakeEvent("click", { bubbles: true, cancelable: true }));
  }
  findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      if (node instanceof FakeElement) {
        if (pred(node)) out.push(node);
      }
      for (const child of node.childNodes) walk(child);
    };
    walk(this);
    return out;
  }
  find(pred: (el: FakeElement) => boolean): FakeElement | undefined {
    return this.findAll(pred)[0];
  }
}

class FakeDocument extends FakeNode {
  defaultView: Record<string, unknown> = {};
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;
  onchange: unknown = null;
  listeners = new Map<string, Set<(e: FakeEvent) => void>>();
  constructor() {
    super(9, null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) { return new FakeElement(tag, this); }
  createElementNS(ns: string, tag: string) { return new FakeElement(tag, this, ns); }
  createTextNode(text: string) { return new FakeText(text, this); }
  createComment(_text: string) { return new FakeNode(8, this); }
  addEventListener(type: string, fn: (e: FakeEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void) { this.listeners.get(type)?.delete(fn); }
}

const nativeInputValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, "value")!.set!;

let cachedCreateRoot: typeof import("react-dom/client").createRoot | null = null;

async function installFakeDom() {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const doc = new FakeDocument();
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: "node" },
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLIFrameElement: class {},
    Node: FakeNode,
    Event: FakeEvent,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("HTMLInputElement", FakeElement);
  vi.stubGlobal("Event", FakeEvent);
  if (!cachedCreateRoot) {
    cachedCreateRoot = (await import("react-dom/client")).createRoot;
  }
  const createRoot = cachedCreateRoot;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  let root: Root | null = null;
  return {
    container,
    async render(el: ReturnType<typeof createElement>) {
      if (!root) root = createRoot(container as unknown as Element);
      await act(async () => { root!.render(el); });
    },
    async unmount() {
      if (!root) return;
      const cur = root;
      root = null;
      await act(async () => { cur.unmount(); });
    },
    async setInputValue(input: FakeElement, value: string) {
      await act(async () => {
        nativeInputValueSetter.call(input, value);
        input.dispatchEvent(new FakeEvent("input", { bubbles: true }));
      });
    },
    async click(el: FakeElement) {
      await act(async () => { el.click(); });
    },
    button(text: string): FakeElement {
      const btn = container.find((el) => el.tagName === "BUTTON" && el.textContent.includes(text));
      if (!btn) throw new Error(`Button not found: ${text}. All buttons: ${container.findAll((el) => el.tagName === "BUTTON").map((b) => b.textContent).join(" | ")}`);
      return btn;
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("zh-CN");
  clipboardMocks.copyText.mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLocale("zh-CN");
});

describe("前端记忆模块化注册表与配置卡", () => {
  it("MEMORY_PROVIDER_PANELS 按 local / lore / kioku / off 顺序注册，且 off 英文标签为 Off", () => {
    expect(MEMORY_PROVIDER_PANELS.map((item) => item.key)).toEqual(["local", "lore", "kioku", "off"]);
    expect(getMemoryProviderPanel("local").Panel).toBeUndefined();
    expect(getMemoryProviderPanel("kioku").Panel).toBe(KiokuPanel);
    expect(getMemoryProviderPanel("lore").Panel).toBe(LorePanel);
    expect(getMemoryProviderPanel("off").Panel).toBeUndefined();
    expect(getMemoryProviderPanel("off").label()).toBe("关闭");

    setLocale("en");
    expect(getMemoryProviderPanel("off").label()).toBe("Off");
    setLocale("zh-CN");

    const base = makeMemoryConfig();
    expect(getMemoryProviderPanel("local").isReady(base)).toBe(true);
    expect(getMemoryProviderPanel("off").isReady(base)).toBe(true);
    expect(getMemoryProviderPanel("kioku").isReady(base)).toBe(false);
    expect(getMemoryProviderPanel("lore").isReady(base)).toBe(false);

    // 部署态未配置完成时状态文案与部署只读态一致（不引导浏览器授权）
    const deployedBroken = makeMemoryConfig({
      kioku: { configured: false, baseUrl: null, source: "env", deployed: true, keyConfigured: false },
    });
    const brokenStatus = getMemoryProviderPanel("kioku").statusText(deployedBroken);
    expect(brokenStatus).toContain("由部署配置");
    expect(brokenStatus).not.toContain("浏览器授权");

    const ready = makeMemoryConfig({
      provider: "kioku",
      kioku: {
        configured: true,
        baseUrl: "https://kioku.example.com",
        source: "env",
        deployed: true,
        keyConfigured: true,
        canWrite: false,
        serverVersion: "3.1.0",
      },
    });
    expect(getMemoryProviderPanel("kioku").isReady(ready)).toBe(true);
    const status = getMemoryProviderPanel("kioku").statusText(ready);
    expect(status).toContain("Kioku");
    expect(status).toContain("由部署配置");
    expect(status).toContain("只读");
    expect(status).toContain("v3.1.0");
  });

  it("renderKiokuStatusExtra 在常规态展示待整理链接，部署态固定返回 null 杜绝切草稿跳动", () => {
    const regular = makeMemoryConfig({
      provider: "kioku",
      kioku: {
        configured: true,
        baseUrl: "https://kioku.example.com",
        source: "config",
        deployed: false,
        keyConfigured: true,
        pendingDreamCount: 3,
      },
    });
    expect(renderToStaticMarkup(createElement("div", null, renderKiokuStatusExtra(regular, "kioku")))).toContain("https://kioku.example.com/organize");
    expect(renderToStaticMarkup(createElement("div", null, renderKiokuStatusExtra(regular, "lore")))).toContain("https://kioku.example.com/organize");

    const deployed = makeMemoryConfig({
      provider: "kioku",
      kioku: {
        configured: true,
        baseUrl: "https://kioku.example.com",
        source: "env",
        deployed: true,
        keyConfigured: true,
        pendingDreamCount: 4,
      },
    });
    expect(renderKiokuStatusExtra(deployed, "kioku")).toBeNull();
    expect(renderKiokuStatusExtra(deployed, "lore")).toBeNull();
  });

  it("kiokuTestReason 中英文覆盖 database_unavailable / database_failed / incompatible_api / redirect", () => {
    expect(kiokuTestReason("database_unavailable")).toContain("暂不可用");
    expect(kiokuTestReason("database_failed")).toContain("数据库配置");
    expect(kiokuTestReason("database_failed")).toContain("主密钥");

    setLocale("en");
    expect(kiokuTestReason("database_unavailable")).not.toMatch(/[\u4e00-\u9fff]/);
    expect(kiokuTestReason("database_failed")).not.toMatch(/[\u4e00-\u9fff]/);
    expect(kiokuTestReason("database_failed").toLowerCase()).toContain("master key");
    expect(kiokuTestReason("incompatible_api")).not.toMatch(/[\u4e00-\u9fff]/);
    expect(kiokuTestReason("redirect")).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("KiokuPanel 测试连接区分展示 database_unavailable 与 database_failed 诊断提示", async () => {
    const dom = await installFakeDom();
    const cfg = makeMemoryConfig({
      provider: "kioku",
      kioku: {
        configured: true,
        baseUrl: "http://127.0.0.1:18920",
        source: "env",
        deployed: true,
        keyConfigured: true,
        canWrite: true,
      },
    });
    storeMocks.kiokuTest
      .mockResolvedValueOnce({ ok: true, result: { ok: false, reason: "database_unavailable" } })
      .mockResolvedValueOnce({ ok: true, result: { ok: false, reason: "database_failed" } });

    await dom.render(
      createElement(KiokuPanel, {
        config: cfg,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig: noop,
        onReload: noopAsync,
        onError: noop,
      }),
    );

    await dom.click(dom.button("测试连接"));
    expect(dom.container.textContent).toContain("Kioku 数据库暂不可用。");

    await dom.click(dom.button("测试连接"));
    expect(dom.container.textContent).toContain("Kioku 数据库检查未通过，请检查数据库配置、扩展或主密钥。");

    await dom.unmount();
  });

  it("KiokuPanel 部署只读态展示部署摘要、管理外链与待整理提示链接，隐藏编辑表单", () => {
    const config = makeMemoryConfig({
      provider: "kioku",
      kioku: {
        configured: true,
        baseUrl: "https://kioku.example.com",
        source: "env",
        deployed: true,
        keyConfigured: true,
        keyName: "prod-hob",
        keyPrefix: "kk_prod",
        canWrite: true,
        canResolveCredentials: false,
        allowedRealms: ["work", "personal"],
        serverVersion: "3.2.0",
        pendingDreamCount: 4,
      },
      localMemory: { hasEntries: true, entryCount: 5, migratedCount: 2, remainingCount: 3 },
    });

    const html = renderToStaticMarkup(
      createElement(KiokuPanel, {
        config,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig: noop,
        onReload: noopAsync,
        onError: noop,
      }),
    );

    expect(html).toContain("由部署配置");
    expect(html).toContain("https://kioku.example.com");
    expect(html).toContain("已设置");
    expect(html).toContain("读写");
    expect(html).toContain("work、personal");
    expect(html).toContain("v3.2.0");
    expect(html).toContain("测试连接");
    expect(html).toContain('href="https://kioku.example.com/memories"');
    expect(html).toContain("在 Kioku 中管理记忆");
    expect(html).toContain('href="https://kioku.example.com/organize"');
    expect(html).toContain("有 4 条待整理记忆");
    expect(html).toContain("一键导入到 Kioku");
    expect(html).not.toContain("通过浏览器授权登录");
    expect(html).not.toContain("手动填写 API Key");
  });

  it("KiokuPanel 常规态默认展示浏览器授权主路径，手动 API Key 折叠在 Disclosure 中", () => {
    const config = makeMemoryConfig({
      provider: "kioku",
      kioku: {
        configured: true,
        baseUrl: "http://127.0.0.1:18920",
        source: "config",
        deployed: false,
        keyConfigured: true,
        canWrite: true,
      },
      localMemory: { hasEntries: true, entryCount: 2, migratedCount: 0, remainingCount: 2 },
    });

    const html = renderToStaticMarkup(
      createElement(KiokuPanel, {
        config,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig: noop,
        onReload: noopAsync,
        onError: noop,
      }),
    );

    expect(html).toContain('href="http://127.0.0.1:18920/memories"');
    expect(html).toContain("通过浏览器授权登录");
    expect(html).toContain("手动填写 API Key");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("从本机导入");
    expect(html).toContain("一键导入到 Kioku");
  });

  it("LocalMigrateCard 在只读 Key 时禁用导入按钮并说明原因，英文区分单复数", () => {
    const readOnlyHtml = renderToStaticMarkup(
      createElement(LocalMigrateCard, {
        localMemory: { hasEntries: true, entryCount: 4, migratedCount: 1, remainingCount: 3 },
        canWrite: false,
        result: null,
        onMigrated: noop,
      }),
    );
    expect(readOnlyHtml).toContain("4");
    expect(readOnlyHtml).toContain("3");
    expect(readOnlyHtml).toContain("永久只读保留");
    expect(readOnlyHtml).toContain("只读权限");
    expect(readOnlyHtml).toMatch(/<button[^>]*disabled=""[^>]*>一键导入到 Kioku<\/button>/);

    const doneHtml = renderToStaticMarkup(
      createElement(LocalMigrateCard, {
        localMemory: { hasEntries: true, entryCount: 4, migratedCount: 4, remainingCount: 0 },
        canWrite: true,
        result: {
          total: 4,
          imported: 3,
          skipped: 1,
          failed: 0,
          errors: [],
          localMemory: { hasEntries: true, entryCount: 4, migratedCount: 4, remainingCount: 0 },
        },
        onMigrated: noop,
      }),
    );
    expect(doneHtml).toContain("已导入 3 条，跳过 1 条，失败 0 条。");

    setLocale("en");
    const enOne = renderToStaticMarkup(
      createElement(LocalMigrateCard, {
        localMemory: { hasEntries: true, entryCount: 1, migratedCount: 0, remainingCount: 1 },
        canWrite: true,
        result: null,
        onMigrated: noop,
      }),
    );
    expect(enOne).toContain("1 entry");
    expect(enOne).not.toContain("1 entries");

    const enDoneOne = renderToStaticMarkup(
      createElement(LocalMigrateCard, {
        localMemory: { hasEntries: true, entryCount: 1, migratedCount: 1, remainingCount: 0 },
        canWrite: true,
        result: null,
        onMigrated: noop,
      }),
    );
    expect(enDoneOne).toContain("The 1 entry");
  });

  it("DeviceCodeLoginCard 拦截 javascript: / data: 协议注入，并在 expired/failed 态隐藏打开网页按钮", () => {
    expect(safeHttpUrl("http://127.0.0.1:18920/device")).toBe("http://127.0.0.1:18920/device");
    expect(safeHttpUrl("https://kioku.example.com/device")).toBe("https://kioku.example.com/device");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("JAVASCRIPT:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeHttpUrl("vbscript:msgbox(1)")).toBeNull();
    expect(safeHttpUrl("/relative/path")).toBeNull();

    const waitingHtml = renderToStaticMarkup(
      createElement(DeviceCodeLoginCard, {
        userCode: "HOB2-K9MX",
        url: "http://127.0.0.1:18920/device",
        status: "waiting",
        onCancel: noop,
      }),
    );
    expect(waitingHtml).toContain("HOB2-K9MX");
    expect(waitingHtml).toContain('href="http://127.0.0.1:18920/device"');
    expect(waitingHtml).toContain("打开网页");

    for (const badUrl of ["javascript:alert(1)", "data:text/html,<h1>xss</h1>"]) {
      const blocked = renderToStaticMarkup(
        createElement(DeviceCodeLoginCard, {
          userCode: "HOB2-K9MX",
          url: badUrl,
          status: "waiting",
          onCancel: noop,
        }),
      );
      expect(blocked).not.toContain("打开网页");
      expect(blocked).not.toContain("javascript:");
      expect(blocked).not.toContain("data:");
    }

    // expired / failed 态不渲染「打开网页」，避免与「重新发起」并列双主按钮
    for (const status of ["expired", "failed"] as const) {
      const terminal = renderToStaticMarkup(
        createElement(DeviceCodeLoginCard, {
          userCode: "HOB2-K9MX",
          url: "http://127.0.0.1:18920/device",
          status,
          error: "failed",
          onRestart: noop,
          onCancel: noop,
        }),
      );
      expect(terminal).not.toContain("打开网页");
      expect(terminal).toContain("重新发起");
    }
  });
});

describe("交互状态机回归测试（P0 / P1 / P2 闭环）", () => {
  it("P0-1：providerExplicit=true 时设备授权 approved 不被 setDeviceFlow(null) 中断，完整完成 saveMemoryProvider 切换", async () => {
    vi.useFakeTimers();
    const dom = await installFakeDom();
    const initial = makeMemoryConfig({
      revision: 4,
      provider: "local",
      providerExplicit: true,
    });
    const afterAuth = makeMemoryConfig({
      revision: 5,
      provider: "local",
      providerExplicit: true,
      kioku: { configured: true, baseUrl: "http://127.0.0.1:18920", source: "config", deployed: false, keyConfigured: true, canWrite: true },
    });
    const switched = makeMemoryConfig({
      revision: 6,
      provider: "kioku",
      providerExplicit: true,
      kioku: afterAuth.kioku,
    });

    const switchDeferred = deferred<{ ok: true; config: MemoryConfig }>();
    storeMocks.startKiokuDeviceAuth.mockResolvedValue({
      ok: true,
      flow: {
        id: "kd-1",
        baseUrl: "http://127.0.0.1:18920",
        userCode: "HOB2-K9MX",
        verificationUrl: "http://127.0.0.1:18920/device",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interval: 1,
      },
    });
    storeMocks.pollKiokuDeviceAuth
      .mockResolvedValueOnce({ ok: true, result: { status: "pending" } })
      .mockResolvedValueOnce({ ok: true, result: { status: "approved", memory: afterAuth } });
    storeMocks.saveMemoryProvider.mockReturnValue(switchDeferred.promise);

    const busyTransitions: boolean[] = [];
    const onConfig = vi.fn();
    const onError = vi.fn();

    await dom.render(
      createElement(KiokuPanel, {
        config: initial,
        selected: "kioku",
        busy: false,
        setBusy: (b: boolean) => { busyTransitions.push(b); },
        onConfig,
        onReload: noopAsync,
        onError,
      }),
    );

    const urlInput = dom.container.find((el) => el.tagName === "INPUT" && el.type !== "password")!;
    await dom.setInputValue(urlInput, "http://127.0.0.1:18920");
    await dom.click(dom.button("通过浏览器授权登录"));
    expect(dom.container.textContent).toContain("HOB2-K9MX");

    // 第一次轮询 pending
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(storeMocks.pollKiokuDeviceAuth).toHaveBeenCalledTimes(1);

    // 第二次轮询 approved，进入 saveMemoryProvider（期间 deviceFlow 仍在、busy 为 true）
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(storeMocks.saveMemoryProvider).toHaveBeenCalledWith(5, "kioku");
    expect(busyTransitions.at(-1)).toBe(true);
    expect(dom.container.textContent).toContain("HOB2-K9MX");

    // saveMemoryProvider 完成：必须完成 onConfig(switched, { saved: true }) 且关闭授权卡
    await act(async () => {
      switchDeferred.resolve({ ok: true, config: switched });
      await Promise.resolve();
    });
    expect(busyTransitions.at(-1)).toBe(false);
    expect(onError).not.toHaveBeenCalledWith(expect.any(String));
    expect(onConfig).toHaveBeenCalledWith(switched, { saved: true });
    expect(dom.container.textContent).not.toContain("HOB2-K9MX");

    await dom.unmount();
  });

  it("P2-12：首次用户 providerExplicit=false 设备授权 approved 后仍显式调用 saveMemoryProvider 落盘", async () => {
    vi.useFakeTimers();
    const dom = await installFakeDom();
    const initial = makeMemoryConfig({ revision: 1, provider: "local", providerExplicit: false });
    const implicitKioku = makeMemoryConfig({
      revision: 2,
      provider: "kioku",
      providerExplicit: false,
      kioku: { configured: true, baseUrl: "http://127.0.0.1:18920", source: "config", deployed: false, keyConfigured: true },
    });
    const explicitKioku = { ...implicitKioku, revision: 3, providerExplicit: true };

    storeMocks.startKiokuDeviceAuth.mockResolvedValue({
      ok: true,
      flow: {
        id: "kd-first",
        baseUrl: "http://127.0.0.1:18920",
        userCode: "FIRST-1111",
        verificationUrl: "http://127.0.0.1:18920/device",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interval: 1,
      },
    });
    storeMocks.pollKiokuDeviceAuth.mockResolvedValue({ ok: true, result: { status: "approved", memory: implicitKioku } });
    storeMocks.saveMemoryProvider.mockResolvedValue({ ok: true, config: explicitKioku });

    const onConfig = vi.fn();
    await dom.render(
      createElement(KiokuPanel, {
        config: initial,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig,
        onReload: noopAsync,
        onError: noop,
      }),
    );

    const urlInput = dom.container.find((el) => el.tagName === "INPUT" && el.type !== "password")!;
    await dom.setInputValue(urlInput, "http://127.0.0.1:18920");
    await dom.click(dom.button("通过浏览器授权登录"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });

    expect(storeMocks.saveMemoryProvider).toHaveBeenCalledWith(2, "kioku");
    expect(onConfig).toHaveBeenCalledWith(explicitKioku, { saved: true });
    await dom.unmount();
  });

  it("P1-3：未测通的已配置 Kioku 点击「启用 Kioku」严格执行 fail-closed 探测，且折叠态报错在折叠区外可见", async () => {
    const dom = await installFakeDom();
    const importedBroken = makeMemoryConfig({
      revision: 2,
      provider: "local",
      providerExplicit: true,
      kioku: { configured: true, baseUrl: "http://127.0.0.1:18920", source: "config", deployed: false, keyConfigured: true },
    });
    storeMocks.kiokuTest.mockResolvedValue({ ok: true, result: { ok: false, reason: "unauthorized" } });

    await dom.render(
      createElement(KiokuPanel, {
        config: importedBroken,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig: noop,
        onReload: noopAsync,
        onError: noop,
      }),
    );

    // 确认手动 API Key 折叠区处于收起态
    const toggle = dom.container.find((el) => el.tagName === "BUTTON" && el.getAttribute("aria-expanded") === "false");
    expect(toggle).toBeDefined();

    await dom.click(dom.button("启用 Kioku"));
    expect(storeMocks.kiokuTest).toHaveBeenCalledWith({ baseUrl: "http://127.0.0.1:18920" });
    expect(storeMocks.saveMemoryProvider).not.toHaveBeenCalled();

    // 报错必须在折叠区（.memory-manual）之外可见展示
    const alertOutside = dom.container.find((el) => {
      if (el.getAttribute("role") !== "alert" || !el.textContent.includes("API Key 被拒绝")) return false;
      let cur: FakeElement | null = el.parentNode;
      while (cur) {
        if ((cur.className ?? "").includes("memory-manual")) return false;
        cur = cur.parentNode;
      }
      return true;
    });
    expect(alertOutside).toBeDefined();
    await dom.unmount();
  });

  it("P1-4 & P2-13：修改服务地址不清空用户已输入的 API Key，且折叠态改地址在折叠区外可见未保存提示与取消/保存按钮", async () => {
    const dom = await installFakeDom();
    const initial = makeMemoryConfig({
      provider: "kioku",
      providerExplicit: true,
      kioku: { configured: true, baseUrl: "http://127.0.0.1:18920", source: "config", deployed: false, keyConfigured: true },
    });

    await dom.render(
      createElement(KiokuPanel, {
        config: initial,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig: noop,
        onReload: noopAsync,
        onError: noop,
      }),
    );

    // 折叠态改地址：折叠区外立即可见「未保存的修改」「取消」「保存」
    const urlInput = dom.container.find((el) => el.tagName === "INPUT" && el.type !== "password")!;
    await dom.setInputValue(urlInput, "http://127.0.0.1:18921");
    const outsideButtons = dom.container.findAll((el) => {
      if (el.tagName !== "BUTTON") return false;
      let cur: FakeElement | null = el.parentNode;
      while (cur) {
        if ((cur.className ?? "").includes("memory-manual")) return false;
        cur = cur.parentNode;
      }
      return true;
    });
    expect(outsideButtons.some((b) => b.textContent === "取消")).toBe(true);
    expect(outsideButtons.some((b) => b.textContent === "保存")).toBe(true);

    // 展开手动填写，先输入 API Key 再修正地址：API Key 不被清空
    await dom.click(dom.button("手动填写 API Key"));
    const keyInput = dom.container.find((el) => el.tagName === "INPUT" && el.type === "password")!;
    await dom.setInputValue(keyInput, "kk_user_typed_secret");
    expect(keyInput.value).toBe("kk_user_typed_secret");

    await dom.setInputValue(urlInput, "http://127.0.0.1:18922");
    expect(keyInput.value).toBe("kk_user_typed_secret");
    await dom.unmount();
  });

  it("P1-6：MemorySection 与 KiokuPanel / LorePanel 遇 409 revision 冲突刷新后仍保留错误提示", async () => {
    const dom = await installFakeDom();
    const initial = makeMemoryConfig({ revision: 1, provider: "local", providerExplicit: true });
    const refreshed = makeMemoryConfig({ revision: 2, provider: "local", providerExplicit: true });

    storeMocks.loadMemory
      .mockResolvedValueOnce({ ok: true, config: initial })
      .mockResolvedValueOnce({ ok: true, config: refreshed })
      .mockResolvedValueOnce({ ok: true, config: refreshed });
    storeMocks.saveMemoryProvider.mockResolvedValue({
      ok: false,
      error: "设置已在别处修改，已刷新",
      conflict: true,
    });

    await dom.render(createElement(MemorySection));
    expect(dom.container.textContent).toContain("本地记忆 · 已启用");

    // 1. MemorySection 直接切提供者撞 409：reload 完成后错误仍保留
    await dom.click(dom.button("关闭"));
    expect(storeMocks.loadMemory).toHaveBeenCalledTimes(2);
    expect(dom.container.textContent).toContain("设置已在别处修改，已刷新");

    // 2. 草稿态 Kioku 手动保存撞 409：reload 清草稿并卸载 KiokuPanel，但 MemorySection 错误依然可见
    storeMocks.kiokuTest.mockResolvedValue({ ok: true, result: { ok: true, baseUrl: "http://127.0.0.1:18920", canWrite: true } });
    storeMocks.putKioku.mockResolvedValue({
      ok: true,
      config: { ...refreshed, kioku: { configured: true, baseUrl: "http://127.0.0.1:18920", source: "config", deployed: false, keyConfigured: true } },
    });
    await dom.click(dom.button("Kioku"));
    const urlInput = dom.container.find((el) => el.tagName === "INPUT" && el.type !== "password")!;
    await dom.setInputValue(urlInput, "http://127.0.0.1:18920");
    await dom.click(dom.button("保存"));
    expect(storeMocks.loadMemory).toHaveBeenCalledTimes(3);
    expect(dom.container.textContent).toContain("设置已在别处修改，已刷新");

    await dom.unmount();

    // 3. LorePanel 撞 409 上抛 onError 并带 preserveError 刷新
    const onError = vi.fn();
    const onReload = vi.fn(async () => {});
    storeMocks.testMemoryLore.mockResolvedValue({ ok: true, result: { ok: true, baseUrl: "https://api.loremem.com" } });
    storeMocks.saveMemoryLore.mockResolvedValue({
      ok: true,
      config: makeMemoryConfig({ revision: 3, lore: { configured: true, baseUrl: "https://api.loremem.com", source: "config", tokenConfigured: true } }),
    });
    await dom.render(
      createElement(LorePanel, {
        config: makeMemoryConfig({ revision: 3, provider: "local" }),
        selected: "lore",
        busy: false,
        setBusy: noop,
        onConfig: noop,
        onReload,
        onError,
      }),
    );
    const tokenInput = dom.container.find((el) => el.tagName === "INPUT" && el.type === "password")!;
    await dom.setInputValue(tokenInput, "lm_test_token");
    await dom.click(dom.button("保存"));
    expect(onError).toHaveBeenCalledWith("设置已在别处修改，已刷新");
    expect(onReload).toHaveBeenCalledWith({ preserveError: true });
    await dom.unmount();
  });

  it("P1-7：设备授权在途卸载不泄漏服务端 flow；到期按剩余时间立即切 expired；重发错误进卡片且改地址清旧卡", async () => {
    vi.useFakeTimers();
    const dom = await installFakeDom();
    const initial = makeMemoryConfig({ provider: "local", providerExplicit: true });

    // (a) startKiokuDeviceAuth 在途卸载：返回后立即 cancelKiokuDeviceAuth
    const pendingStart = deferred<{
      ok: true;
      flow: { id: string; baseUrl: string; userCode: string; verificationUrl: string; expiresAt: string; interval: number };
    }>();
    storeMocks.startKiokuDeviceAuth.mockReturnValueOnce(pendingStart.promise);
    storeMocks.cancelKiokuDeviceAuth.mockResolvedValue(undefined);

    await dom.render(
      createElement(KiokuPanel, {
        config: initial,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig: noop,
        onReload: noopAsync,
        onError: noop,
      }),
    );
    const urlInput1 = dom.container.find((el) => el.tagName === "INPUT" && el.type !== "password")!;
    await dom.setInputValue(urlInput1, "http://127.0.0.1:18920");
    await dom.click(dom.button("通过浏览器授权登录"));
    await dom.unmount();

    await act(async () => {
      pendingStart.resolve({
        ok: true,
        flow: {
          id: "kd-leaked",
          baseUrl: "http://127.0.0.1:18920",
          userCode: "LEAK-0001",
          verificationUrl: "http://127.0.0.1:18920/device",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          interval: 5,
        },
      });
      await Promise.resolve();
    });
    expect(storeMocks.cancelKiokuDeviceAuth).toHaveBeenCalledWith("kd-leaked");

    // (b) interval=60s 但剩余 1s 过期 -> 1s 立刻切 expired；重新发起失败走卡片内 actionError；改地址清旧卡
    storeMocks.startKiokuDeviceAuth
      .mockResolvedValueOnce({
        ok: true,
        flow: {
          id: "kd-exp",
          baseUrl: "http://127.0.0.1:18920",
          userCode: "EXPI-0001",
          verificationUrl: "http://127.0.0.1:18920/device",
          expiresAt: new Date(Date.now() + 1000).toISOString(),
          interval: 60,
        },
      })
      .mockResolvedValueOnce({ ok: false, error: "无法连接 Kioku 服务" });

    await dom.render(
      createElement(KiokuPanel, {
        config: initial,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig: noop,
        onReload: noopAsync,
        onError: noop,
      }),
    );
    const urlInput2 = dom.container.find((el) => el.tagName === "INPUT" && el.type !== "password")!;
    await dom.setInputValue(urlInput2, "http://127.0.0.1:18920");
    await dom.click(dom.button("通过浏览器授权登录"));
    expect(dom.container.textContent).toContain("EXPI-0001");

    // 仅推进 1.1s（远小于 interval=60s）即应切 expired，不调 poll
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(storeMocks.pollKiokuDeviceAuth).not.toHaveBeenCalled();
    expect(dom.container.textContent).toContain("授权已过期");
    expect(dom.container.textContent).not.toContain("打开网页");

    // 点卡片内「重新发起」失败，错误显示在 .plugin-login-card 内
    await dom.click(dom.button("重新发起"));
    const card = dom.container.find((el) => el.className.includes("plugin-login-card"))!;
    expect(card.textContent).toContain("无法连接 Kioku 服务");

    // 修改服务地址后清理终态旧卡片
    await dom.setInputValue(urlInput2, "http://127.0.0.1:18921");
    expect(dom.container.find((el) => el.className.includes("plugin-login-card"))).toBeUndefined();
    await dom.unmount();
  });

  it("P1-8：LocalMigrateCard 同步父级 busy、用函数式更新避免旧闭包覆写，换地址及出错时清旧迁移结果", async () => {
    const dom = await installFakeDom();
    const migrateDeferred = deferred<{
      ok: true;
      result: { total: 2; imported: 2; skipped: 0; failed: 0; errors: string[]; localMemory: { hasEntries: true; entryCount: 2; migratedCount: 2; remainingCount: 0 } };
    }>();
    storeMocks.migrateLocalMemoryToKioku.mockReturnValueOnce(migrateDeferred.promise);

    const busyCalls: boolean[] = [];
    const onConfig = vi.fn();
    const cfg1 = makeMemoryConfig({
      provider: "kioku",
      providerExplicit: true,
      kioku: { configured: true, baseUrl: "http://127.0.0.1:18920", source: "config", deployed: false, keyConfigured: true, canWrite: true },
      localMemory: { hasEntries: true, entryCount: 2, migratedCount: 0, remainingCount: 2 },
    });

    await dom.render(
      createElement(KiokuPanel, {
        config: cfg1,
        selected: "kioku",
        busy: false,
        setBusy: (b: boolean) => { busyCalls.push(b); },
        onConfig,
        onReload: noopAsync,
        onError: noop,
      }),
    );

    await dom.click(dom.button("一键导入到 Kioku"));
    expect(busyCalls).toEqual([true]);

    await act(async () => {
      migrateDeferred.resolve({
        ok: true,
        result: {
          total: 2,
          imported: 2,
          skipped: 0,
          failed: 0,
          errors: [],
          localMemory: { hasEntries: true, entryCount: 2, migratedCount: 2, remainingCount: 0 },
        },
      });
      await Promise.resolve();
    });
    expect(busyCalls).toEqual([true, false]);
    expect(dom.container.textContent).toContain("已导入 2 条");
    // 函数式更新：合并到最新 config 而不是用旧闭包覆写
    const updater = onConfig.mock.calls[0]![0];
    expect(typeof updater).toBe("function");
    const newer = { ...cfg1, revision: 99 };
    expect(updater(newer)).toMatchObject({ revision: 99, localMemory: { remainingCount: 0 } });

    // 切换到新的 Kioku 地址时清空旧 migrateResult
    const cfg2 = {
      ...cfg1,
      kioku: { ...cfg1.kioku, baseUrl: "https://kioku-2.example.com" },
      localMemory: { hasEntries: true, entryCount: 2, migratedCount: 0, remainingCount: 2 },
    };
    await dom.render(
      createElement(KiokuPanel, {
        config: cfg2,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig,
        onReload: noopAsync,
        onError: noop,
      }),
    );
    expect(dom.container.textContent).not.toContain("已导入 2 条");

    // 迁移成功后再次迁移出错：清空旧 migrateResult 展示新报错
    storeMocks.migrateLocalMemoryToKioku
      .mockResolvedValueOnce({
        ok: true,
        result: {
          total: 2,
          imported: 1,
          skipped: 0,
          failed: 1,
          errors: ["partial"],
          localMemory: { hasEntries: true, entryCount: 2, migratedCount: 1, remainingCount: 1 },
        },
      })
      .mockResolvedValueOnce({ ok: false, error: "迁移接口超时" });
    await dom.click(dom.button("一键导入到 Kioku"));
    expect(dom.container.textContent).toContain("已导入 1 条");
    await dom.click(dom.button("一键导入到 Kioku"));
    expect(dom.container.textContent).not.toContain("已导入 1 条");
    expect(dom.container.textContent).toContain("迁移接口超时");

    // 多 profile 导入与 LocalMigrateCard 在 deviceWaiting 期间均被禁用
    storeMocks.kiokuImport.mockResolvedValueOnce({
      ok: true,
      view: {
        source: "/mock/.config/kioku",
        found: true,
        items: [
          { profile: "local", baseUrl: "http://127.0.0.1:18920", keyPresent: true },
          { profile: "cloud", baseUrl: "https://kioku.example.com", keyPresent: true },
        ],
      },
    });
    await dom.click(dom.button("从本机导入"));
    expect(dom.button("导入所选").disabled).toBe(false);

    storeMocks.startKiokuDeviceAuth.mockResolvedValueOnce({
      ok: true,
      flow: {
        id: "kd-lock",
        baseUrl: "https://kioku-2.example.com",
        userCode: "LOCK-9999",
        verificationUrl: "https://kioku-2.example.com/device",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interval: 60,
      },
    });
    await dom.click(dom.button("通过浏览器授权登录"));
    expect(dom.button("导入所选").disabled).toBe(true);
    expect(dom.button("一键导入到 Kioku").disabled).toBe(true);
    await dom.unmount();
  });

  it("P1-6 & P2-12：设备授权 approved 与本机导入遇 409 均上抛 onError 并带 preserveError 刷新；首次本机导入显式落盘", async () => {
    vi.useFakeTimers();
    const dom = await installFakeDom();
    const initial = makeMemoryConfig({ revision: 1, provider: "local", providerExplicit: false });

    // (a) 首次用户本机导入（服务端隐式返回 provider=kioku, providerExplicit=false）-> 测通后显式调 saveMemoryProvider
    const implicitImported = makeMemoryConfig({
      revision: 2,
      provider: "kioku",
      providerExplicit: false,
      kioku: { configured: true, baseUrl: "https://kioku.example.com", source: "config", deployed: false, keyConfigured: true },
    });
    const explicitImported = { ...implicitImported, revision: 3, providerExplicit: true };
    storeMocks.kiokuImport.mockResolvedValueOnce({
      ok: true,
      view: { source: "/mock", found: true, items: [{ profile: "cloud", baseUrl: "https://kioku.example.com", keyPresent: true }] },
    });
    storeMocks.importKioku.mockResolvedValueOnce({ ok: true, config: implicitImported });
    storeMocks.kiokuTest.mockResolvedValueOnce({ ok: true, result: { ok: true, baseUrl: "https://kioku.example.com", canWrite: true } });
    storeMocks.saveMemoryProvider.mockResolvedValueOnce({ ok: true, config: explicitImported });

    const onConfig = vi.fn();
    const onError = vi.fn();
    const onReload = vi.fn(async () => {});
    await dom.render(
      createElement(KiokuPanel, {
        config: initial,
        selected: "kioku",
        busy: false,
        setBusy: noop,
        onConfig,
        onReload,
        onError,
      }),
    );
    await dom.click(dom.button("从本机导入"));
    expect(storeMocks.saveMemoryProvider).toHaveBeenCalledWith(2, "kioku");
    expect(onConfig).toHaveBeenCalledWith(explicitImported, { saved: true });

    // (b) 本机导入后切换撞 409 -> onError + onReload({ preserveError: true })
    storeMocks.kiokuImport.mockResolvedValueOnce({
      ok: true,
      view: { source: "/mock", found: true, items: [{ profile: "cloud", baseUrl: "https://kioku.example.com", keyPresent: true }] },
    });
    storeMocks.importKioku.mockResolvedValueOnce({ ok: true, config: { ...implicitImported, revision: 4 } });
    storeMocks.kiokuTest.mockResolvedValueOnce({ ok: true, result: { ok: true, baseUrl: "https://kioku.example.com", canWrite: true } });
    storeMocks.saveMemoryProvider.mockResolvedValueOnce({ ok: false, error: "设置已在别处修改，已刷新", conflict: true });
    await dom.click(dom.button("从本机导入"));
    expect(onError).toHaveBeenCalledWith("设置已在别处修改，已刷新");
    expect(onReload).toHaveBeenCalledWith({ preserveError: true });

    // (c) 设备授权 approved 后切换撞 409 -> onError + onReload({ preserveError: true })
    onError.mockClear();
    onReload.mockClear();
    storeMocks.startKiokuDeviceAuth.mockResolvedValueOnce({
      ok: true,
      flow: {
        id: "kd-409",
        baseUrl: "https://kioku.example.com",
        userCode: "C409-0001",
        verificationUrl: "https://kioku.example.com/device",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interval: 1,
      },
    });
    storeMocks.pollKiokuDeviceAuth.mockResolvedValueOnce({
      ok: true,
      result: { status: "approved", memory: { ...implicitImported, revision: 5, provider: "local", providerExplicit: true } },
    });
    storeMocks.saveMemoryProvider.mockResolvedValueOnce({ ok: false, error: "设置已在别处修改，已刷新", conflict: true });
    await dom.click(dom.button("通过浏览器授权登录"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onError).toHaveBeenCalledWith("设置已在别处修改，已刷新");
    expect(onReload).toHaveBeenCalledWith({ preserveError: true });

    await dom.unmount();
  });

  it("P2-14：DeviceCodeLoginCard 在 userCode/url 变更时清空旧 copyError", async () => {
    const dom = await installFakeDom();
    clipboardMocks.copyText.mockResolvedValueOnce(false);

    await dom.render(
      createElement(DeviceCodeLoginCard, {
        userCode: "CODE-1111",
        url: "http://127.0.0.1:18920/device",
        status: "waiting",
        onCancel: noop,
      }),
    );
    const copyBtn = dom.container.find((el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "复制设备码")!;
    await dom.click(copyBtn);
    expect(dom.container.textContent).toContain("复制失败");

    // 换新的 userCode 后 copyError 清除
    await dom.render(
      createElement(DeviceCodeLoginCard, {
        userCode: "CODE-2222",
        url: "http://127.0.0.1:18920/device",
        status: "waiting",
        onCancel: noop,
      }),
    );
    expect(dom.container.textContent).not.toContain("复制失败");
    await dom.unmount();
  });

  it("P2-11：SkillsSection 不再冗余调用 loadMemory()，且非 Lore 时页头不提及 Lore", async () => {
    const dom = await installFakeDom();
    const view: SkillsView = { skills: [], loreActive: false };
    storeMocks.loadSkills.mockResolvedValue(view);

    await dom.render(createElement(SkillsSection));
    expect(storeMocks.loadSkills).toHaveBeenCalledTimes(1);
    expect(storeMocks.loadMemory).not.toHaveBeenCalled();
    expect(dom.container.textContent).not.toContain("Lore");
    await dom.unmount();
  });
});

describe("SkillsSection 隐藏非 Lore 引导 & JobDetail 识别记忆工具", () => {
  it("仅 loreActive 或 loreError 时展示 Lore 技能区", () => {
    expect(shouldShowLoreSkills({ loreActive: false })).toBe(false);
    expect(shouldShowLoreSkills({ loreActive: true })).toBe(true);
    expect(shouldShowLoreSkills({ loreActive: false, loreError: "timeout" })).toBe(true);
  });

  it("JobDetail 以 step.toolCategory === 'memory' 为主，无该字段的历史步骤按记忆工具名前缀兜底", () => {
    expect(toolStepIcon({ name: "kioku_search", toolCategory: "memory" })).toBe("mem");
    expect(toolStepIcon({ name: "lore_search", toolCategory: "memory" })).toBe("mem");
    expect(toolStepIcon({ name: "memory_search", toolCategory: "memory" })).toBe("mem");
    expect(toolStepIcon({ name: "custom_provider_recall", toolCategory: "memory" })).toBe("mem");
    // 本次改动前落盘的步骤没有 toolCategory，靠 memory_/lore_/kioku_ 前缀仍然显示记忆图标
    expect(toolStepIcon({ name: "memory_get" })).toBe("mem");
    expect(toolStepIcon({ name: "lore_search" })).toBe("mem");
    expect(toolStepIcon({ name: "kioku_get" })).toBe("mem");
    expect(toolStepIcon({ name: "custom_provider_recall" })).toBe("more");
    expect(toolStepIcon({ name: "bash" })).toBe("term");
    expect(toolStepIcon({ name: "read" })).toBe("doc");
  });
});
