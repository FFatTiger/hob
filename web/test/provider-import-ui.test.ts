import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { ProviderImportView, ProvidersView } from "../../shared/types.ts";
import "../src/i18n/en/index.ts";

const storeMocks = vi.hoisted(() => ({
  loadProviderImports: vi.fn(),
  importProviders: vi.fn(),
}));

vi.mock("../src/store.ts", () => ({
  MOCK: false,
  useApp: () => ({
    assistants: [],
    groups: [],
    jobs: {},
    steps: {},
    panelStack: [],
    sub: { kind: "importProviders", title: "从本机导入" },
    settings: {
      revision: 1,
      settings: {
        models: {
          roster: [],
          conversation: { ref: "", thinking: "off" },
          work: { ref: "", thinking: "off" },
        },
      },
    },
    locale: "zh-CN",
  }),
  getState: () => ({ notice: null }),
  closeSub: () => {},
  openSub: () => {},
  ...storeMocks,
}));

import {
  ImportProviders,
  ProviderDetail,
  importKeyLabel,
  isListableProviderApi,
  isNonOpenAiImportItem,
  isOpenAiProviderApi,
  localizedImportNote,
  localizedOAuthError,
  providerStatusBadge,
} from "../src/components/Settings.tsx";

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
  triggerChange(nextChecked: boolean) {
    this.checked = nextChecked;
    const propsKey = Object.keys(this).find((k) => k.startsWith("__reactProps$"));
    const props = propsKey ? (this as unknown as Record<string, { onChange?: (e: { target: FakeElement }) => void }>)[propsKey] : undefined;
    props?.onChange?.({ target: this });
  }
  triggerClick() {
    if (this.disabled) return;
    const propsKey = Object.keys(this).find((k) => k.startsWith("__reactProps$"));
    const props = propsKey ? (this as unknown as Record<string, { onClick?: (e: { target: FakeElement }) => void }>)[propsKey] : undefined;
    props?.onClick?.({ target: this });
  }
  findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      if (node instanceof FakeElement && pred(node)) out.push(node);
      for (const child of node.childNodes) walk(child);
    };
    walk(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  defaultView: Record<string, unknown> = {};
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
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
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  let root: Root | null = null;
  return {
    container,
    async render(el: ReturnType<typeof createElement>) {
      if (!root) root = cachedCreateRoot!(container as unknown as Element);
      await act(async () => { root!.render(el); });
    },
    async unmount() {
      if (!root) return;
      const cur = root;
      root = null;
      await act(async () => { cur.unmount(); });
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("zh-CN");
});

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale("zh-CN");
});

describe("设置页导入列表：key:none 与非 OpenAI 协议标注", () => {
  it("区分 OpenAI 协议与非 OpenAI 协议，并中英文格式化 key:none 文案", () => {
    expect(isOpenAiProviderApi("openai-completions")).toBe(true);
    expect(isOpenAiProviderApi("openai-responses")).toBe(true);
    expect(isOpenAiProviderApi("anthropic-messages")).toBe(false);
    expect(isOpenAiProviderApi("google-generative-ai")).toBe(false);
    expect(isOpenAiProviderApi("bedrock-converse-stream")).toBe(false);
    expect(isOpenAiProviderApi(undefined)).toBe(false);

    expect(isNonOpenAiImportItem({ kind: "custom", api: "openai-completions" })).toBe(false);
    expect(isNonOpenAiImportItem({ kind: "custom", api: "openai-responses" })).toBe(false);
    expect(isNonOpenAiImportItem({ kind: "builtin", api: "anthropic-messages" })).toBe(false);
    expect(isNonOpenAiImportItem({ kind: "custom", api: "anthropic-messages" })).toBe(true);
    expect(isNonOpenAiImportItem({ kind: "custom", api: "google-gemini-cli" })).toBe(true);

    expect(importKeyLabel("none")).toBe("无 Key（key:none）");
    expect(importKeyLabel("literal")).toBe("包含 Key");
    expect(importKeyLabel("env")).toBe("环境变量引用");
    expect(importKeyLabel("command")).toBe("需手动填写");
    expect(importKeyLabel("oauth")).toBe("OAuth 登录");

    expect(isListableProviderApi("openai-completions")).toBe(true);
    expect(isListableProviderApi("anthropic-messages")).toBe(true);
    expect(isListableProviderApi("bedrock-converse-stream")).toBe(false);
    expect(isListableProviderApi("mistral-conversations")).toBe(false);

    expect(providerStatusBadge({ keyConfigured: false, oauth: { loggedIn: true, expired: false } })).toEqual({
      cls: "provider-status-ok",
      text: "已登录",
    });
    expect(providerStatusBadge({ keyConfigured: false, oauth: { loggedIn: true, expired: true } })).toEqual({
      cls: "provider-status-warn",
      text: "已过期",
    });
    expect(
      providerStatusBadge({ keyConfigured: false, oauth: { loggedIn: true, expired: true, refreshFailed: true } }),
    ).toEqual({
      cls: "badline",
      text: "需要重新登录",
    });

    setLocale("en");
    expect(importKeyLabel("none")).toBe("No key (key:none)");
    expect(importKeyLabel("env")).toBe("Env var reference");
    expect(importKeyLabel("oauth")).toBe("OAuth sign-in");
    expect(
      localizedImportNote({ id: "google-ai-ultra", noteCode: "oauth_blocked_subscription", note: "中文回退" }),
    ).toMatch(/blocked/i);
    expect(
      localizedOAuthError({ loggedIn: true, expired: true, refreshFailed: true, errorCode: "refresh_failed", error: "中文错误" }),
    ).toContain("Sign-in expired");
  });

  it("ImportProviders 对 key:none（含带 note 的缺失环境变量）和非 OpenAI 协议展示警示标签", async () => {
    const view: ProviderImportView = {
      source: "/home/user/.pi/agent",
      items: [
        {
          id: "openai-ok",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          models: 2,
          key: "literal",
          exists: false,
          selectable: true,
        },
        {
          id: "local-nokey",
          kind: "custom",
          api: "openai-responses",
          baseUrl: "http://127.0.0.1:8000/v1",
          models: 1,
          key: "none",
          exists: false,
          selectable: true,
        },
        {
          id: "claude-missing-env",
          kind: "custom",
          api: "anthropic-messages",
          baseUrl: "https://anthropic.example.com",
          models: 3,
          key: "none",
          exists: false,
          selectable: true,
          note: "Key 引用的环境变量 ANTHROPIC_KEY 未设置，请导入后手动填写。",
        },
        {
          id: "custom-proto",
          kind: "custom",
          api: "google-gemini-cli",
          baseUrl: "https://gemini.example.com",
          models: 1,
          key: "env",
          exists: false,
          selectable: true,
        },
      ],
    };
    storeMocks.loadProviderImports.mockResolvedValue({ ok: true, view });

    const dom = await installFakeDom();
    await dom.render(createElement(ImportProviders, { onSaved: () => {} }));

    const rows = dom.container.findAll((el) => el.getAttribute("data-import-row") !== null);
    expect(rows).toHaveLength(4);
    // 确认不存在嵌套 <label>
    for (const label of dom.container.findAll((el) => el.tagName === "LABEL")) {
      expect(label.findAll((el) => el.tagName === "LABEL" && el !== label)).toHaveLength(0);
    }

    // 1. OpenAI + literal key -> no bad key tag, no non-OpenAI protocol tag
    const row0Key = rows[0]!.findAll((el) => el.getAttribute("data-import-key") === "literal")[0];
    expect(row0Key?.className).toBe("provider-status-ok");
    expect(rows[0]!.findAll((el) => el.getAttribute("data-import-protocol") === "non-openai")).toHaveLength(0);

    // 2. OpenAI Responses + key:none -> warn status with key:none, no non-OpenAI protocol tag
    const row1Key = rows[1]!.findAll((el) => el.getAttribute("data-import-key") === "none")[0];
    expect(row1Key?.className).toBe("provider-status-warn");
    expect(row1Key?.textContent).toBe("无 Key（key:none）");
    expect(rows[1]!.findAll((el) => el.getAttribute("data-import-protocol") === "non-openai")).toHaveLength(0);

    // 3. Anthropic + key:none WITH note -> BOTH key:none warn status AND non-OpenAI protocol bad tag
    const row2Key = rows[2]!.findAll((el) => el.getAttribute("data-import-key") === "none")[0];
    expect(row2Key?.className).toBe("provider-status-warn");
    expect(row2Key?.textContent).toBe("无 Key（key:none）");
    const row2Proto = rows[2]!.findAll((el) => el.getAttribute("data-import-protocol") === "non-openai")[0];
    expect(row2Proto?.className).toBe("hob-tag bad");
    expect(row2Proto?.textContent).toBe("非 OpenAI 协议：anthropic-messages");

    // 4. Custom passthrough protocol + env key -> muted env status + non-OpenAI protocol bad tag
    const row3Key = rows[3]!.findAll((el) => el.getAttribute("data-import-key") === "env")[0];
    expect(row3Key?.className).toBe("provider-import-status");
    const row3Proto = rows[3]!.findAll((el) => el.getAttribute("data-import-protocol") === "non-openai")[0];
    expect(row3Proto?.className).toBe("hob-tag bad");
    expect(row3Proto?.textContent).toBe("非 OpenAI 协议：google-gemini-cli");

    // 通用导入弹窗默认不自动全选任何新项（非阻塞改进）
    for (const row of rows) {
      const cb = row.findAll((el) => el.getAttribute("role") === "checkbox")[0];
      expect(cb?.getAttribute("aria-checked")).toBe("false");
    }

    await dom.unmount();

    // Verify English locale rendering too
    setLocale("en");
    const enDom = await installFakeDom();
    await enDom.render(createElement(ImportProviders, { onSaved: () => {} }));
    expect(enDom.container.textContent).toContain("No key (key:none)");
    expect(enDom.container.textContent).toContain("Non-OpenAI protocol: anthropic-messages");
    expect(enDom.container.textContent).toContain("Non-OpenAI protocol: google-gemini-cli");
    await enDom.unmount();
  });

  it("ImportProviders 渲染 OAuth 条目：可选、展示已登录/过期时间与刷新轮换提示，不显示令牌明文", async () => {
    const view: ProviderImportView = {
      source: "/home/user/.pi/agent",
      items: [
        {
          id: "openai-codex",
          kind: "builtin",
          models: 10,
          key: "oauth",
          oauth: {
            loggedIn: true,
            expired: false,
            expiresAt: "2027-01-15T08:30:00.000Z",
          },
          exists: false,
          selectable: true,
          note: "凭据将复制到 Hob 独立目录（0600）。与本机 pi 同时使用同一登录时，一方刷新令牌可能导致另一方失效。",
        },
        {
          id: "openai",
          kind: "builtin",
          models: 20,
          key: "oauth",
          oauth: {
            loggedIn: true,
            expired: true,
            expiresAt: "2025-01-01T00:00:00.000Z",
          },
          exists: true,
          selectable: true,
          note: "访问令牌已过期，使用时将自动刷新。",
        },
      ],
    };
    storeMocks.loadProviderImports.mockResolvedValue({ ok: true, view });

    const dom = await installFakeDom();
    await dom.render(createElement(ImportProviders, { onSaved: () => {} }));

    const rows = dom.container.findAll((el) => el.getAttribute("data-import-row") !== null);
    expect(rows).toHaveLength(2);

    const row0OAuth = rows[0]!.findAll((el) => el.getAttribute("data-import-oauth-status") === "logged-in")[0];
    expect(row0OAuth?.className).toBe("provider-status-ok");
    expect(row0OAuth?.getAttribute("data-import-key")).toBe("oauth");
    expect(row0OAuth?.textContent).toContain("有效期至");
    expect(rows[0]!.textContent).toContain("OAuth 登录");
    expect(rows[0]!.textContent).toContain("刷新令牌");
    const row0Check = rows[0]!.findAll((el) => el.getAttribute("role") === "checkbox")[0];
    expect(row0Check?.disabled).toBe(false);

    const row1OAuth = rows[1]!.findAll((el) => el.getAttribute("data-import-oauth-status") === "expired")[0];
    expect(row1OAuth?.className).toBe("provider-status-warn");
    expect(row1OAuth?.textContent).toContain("已过期");

    // 通用导入弹窗默认不自动全选任何新项（非阻塞改进）
    for (const row of rows) {
      const cb = row.findAll((el) => el.getAttribute("role") === "checkbox")[0];
      expect(cb?.getAttribute("aria-checked")).toBe("false");
    }

    await dom.unmount();
  });

  it("自定义 OAuth provider 在导入列表与详情页均显示已登录/有效期及无法自动刷新提示，而非未填 Key", async () => {
    const expiresAt = "2027-06-01T12:00:00.000Z";
    const importView: ProviderImportView = {
      source: "/home/user/.pi/agent",
      items: [
        {
          id: "wizard-local",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9000/v1",
          models: 1,
          key: "oauth",
          oauth: {
            loggedIn: true,
            expired: false,
            expiresAt,
          },
          exists: false,
          selectable: true,
          note: "凭据将复制到 Hob 独立目录（0600）。",
        },
      ],
    };
    storeMocks.loadProviderImports.mockResolvedValue({ ok: true, view: importView });

    const importDom = await installFakeDom();
    await importDom.render(createElement(ImportProviders, { onSaved: () => {} }));
    const row = importDom.container.findAll((el) => el.getAttribute("data-import-row") === "wizard-local")[0]!;
    expect(row.textContent).toContain("OAuth 登录");
    expect(row.findAll((el) => el.getAttribute("data-import-oauth-status") === "logged-in")[0]?.textContent).toContain("有效期至");
    expect(row.textContent).not.toContain("无 Key（key:none）");
    await importDom.unmount();

    const makeProvidersView = (oauthExpiresAt: string): ProvidersView => ({
      providers: [
        {
          kind: "custom",
          id: "wizard-local",
          name: "wizard-local",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9000/v1",
          models: [{ id: "wizard-gpt", name: "Wizard GPT" }],
          keyConfigured: false,
          oauth: {
            loggedIn: true,
            expired: false,
            expiresAt: oauthExpiresAt,
          },
        },
      ],
      builtin: [],
      settings: {
        revision: 1,
        settings: {
          models: {
            roster: [],
            conversation: { ref: "", thinking: "off" },
            work: { ref: "", thinking: "off" },
          },
          providers: [],
        },
      } as unknown as ProvidersView["settings"],
      models: {
        "wizard-local": [
          {
            ref: "wizard-local/wizard-gpt",
            id: "wizard-gpt",
            name: "Wizard GPT",
            reasoning: false,
            levels: [{ level: "off", text: "" }],
            custom: false,
          },
        ],
      },
    });

    const detailDom = await installFakeDom();
    await detailDom.render(
      createElement(ProviderDetail, {
        id: "wizard-local",
        view: makeProvidersView(expiresAt),
        onView: () => {},
        onSaved: () => {},
        onThinking: () => {},
        onConnection: () => {},
      }),
    );

    const statusEl = detailDom.container.findAll((el) => el.getAttribute("data-provider-oauth-status") === "logged-in")[0];
    expect(statusEl?.textContent).toBe("已登录（OAuth）");
    const expiresEl = detailDom.container.findAll((el) => el.getAttribute("data-provider-oauth-expires") === expiresAt)[0];
    expect(expiresEl?.textContent).toContain("过期时间");
    expect(detailDom.container.textContent).toContain("自定义 OAuth 无法在 Hob 自动刷新");
    expect(detailDom.container.textContent).toContain("距到期 5 分钟起不可用");
    expect(detailDom.container.textContent).toContain("从本机重新导入");
    expect(detailDom.container.textContent).toContain("改用 API Key");
    expect(detailDom.container.textContent).not.toContain("未填 Key");
    await detailDom.unmount();

    // 临近过期（1 小时内）的纯自定义 OAuth 弹出醒目重登重导入提示（中/英）
    const soonExpiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const soonDom = await installFakeDom();
    await soonDom.render(
      createElement(ProviderDetail, {
        id: "wizard-local",
        view: makeProvidersView(soonExpiresAt),
        onView: () => {},
        onSaved: () => {},
        onThinking: () => {},
        onConnection: () => {},
      }),
    );
    const nearEl = soonDom.container.findAll((el) => el.getAttribute("data-provider-oauth-near-expiry") === "true")[0];
    expect(nearEl?.textContent).toContain("即将过期");
    expect(nearEl?.textContent).toContain("重新登录");
    await soonDom.unmount();

    setLocale("en");
    const soonEnDom = await installFakeDom();
    await soonEnDom.render(
      createElement(ProviderDetail, {
        id: "wizard-local",
        view: makeProvidersView(soonExpiresAt),
        onView: () => {},
        onSaved: () => {},
        onThinking: () => {},
        onConnection: () => {},
      }),
    );
    const nearEnEl = soonEnDom.container.findAll((el) => el.getAttribute("data-provider-oauth-near-expiry") === "true")[0];
    expect(nearEnEl?.textContent).toContain("Expiring soon");
    expect(nearEnEl?.textContent).toContain("Hob cannot refresh custom OAuth credentials");
    await soonEnDom.unmount();
  });

  it("非阻塞改进：重新导入限定目标服务商并展示目标域名，英文界面按结构化 noteCode/errorCode 本地化渲染", async () => {
    const view: ProviderImportView = {
      source: "/home/user/.pi/agent",
      items: [
        {
          id: "proxy-a",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "https://a.example.com/v1",
          targetOrigin: "https://a.example.com",
          models: 2,
          key: "env",
          envVars: ["OPENAI_API_KEY"],
          allowedEnvVars: ["OPENAI_API_KEY"],
          exists: true,
          selectable: true,
          noteCode: "env_consent_required",
          note: "中文原文不应在英文界面出现",
        },
        {
          id: "proxy-b",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "https://b.example.com/v1",
          targetOrigin: "https://b.example.com",
          models: 1,
          key: "literal",
          exists: false,
          selectable: true,
        },
      ],
    };
    storeMocks.loadProviderImports.mockResolvedValue({ ok: true, view });

    // 限定 targetId="proxy-a" 时只渲染目标项，自动预选该项，并展示安全目标域名与环境变量授权复选框
    const dom = await installFakeDom();
    await dom.render(createElement(ImportProviders, { targetId: "proxy-a", onSaved: () => {} }));
    const originEl = dom.container.findAll((el) => el.getAttribute("data-import-target-origin") === "https://a.example.com")[0];
    expect(originEl?.textContent).toContain("https://a.example.com");
    expect(dom.container.textContent).not.toContain("proxy-b");
    expect(dom.container.textContent).toContain("OPENAI_API_KEY");
    expect(dom.container.textContent).toContain("授权读取宿主环境变量 OPENAI_API_KEY");
    await dom.unmount();

    // 英文界面：按 noteCode 渲染英文，不混排中文原文
    setLocale("en");
    const enDom = await installFakeDom();
    await enDom.render(createElement(ImportProviders, { targetId: "proxy-a", onSaved: () => {} }));
    expect(enDom.container.textContent).toContain("https://a.example.com/v1");
    expect(enDom.container.textContent).toContain("Allow reading host env var OPENAI_API_KEY");
    expect(enDom.container.textContent).not.toContain("中文原文不应在英文界面出现");
    await enDom.unmount();
  });

  it("P1-2 & P1-3：四条中英提醒、多条头部跳过告警、无嵌套 label 与独立勾选不误切、取消勾选重置同意、假时钟跨 5 分钟阈值实时变过期、目标变更提示与 mock 预览分支", async () => {
    const now = Date.UTC(2027, 0, 1, 12, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const view: ProviderImportView = {
        previewId: "pv-p1-test",
        expiresAt: new Date(now + 600_000).toISOString(),
        source: "/home/user/.pi/agent",
        items: [
          {
            id: "very-long-gateway-provider-name.internal.corp",
            kind: "custom",
            api: "openai-completions",
            baseUrl: "http://very-long-tenant-subdomain.gateway.internal.example.com:18443/org-a/v1",
            targetOrigin: "http://very-long-tenant-subdomain.gateway.internal.example.com:18443",
            existingBaseUrl: "https://old-gateway.example.com/v1",
            existingTargetOrigin: "https://old-gateway.example.com",
            insecureHttpWarning: true,
            configOnlyOverwrite: true,
            models: 3,
            key: "env",
            envVars: ["OPENAI_API_KEY"],
            allowedEnvVars: ["OPENAI_API_KEY"],
            exists: true,
            selectable: true,
            noteCode: "env_consent_required",
            warnings: [
              { code: "header_command_skipped", name: "x-cmd" },
              { code: "header_env_not_allowed", name: "x-secret", vars: ["GITHUB_TOKEN"] },
              { code: "model_api_key_ignored", name: "gpt-4o" },
            ],
          },
          {
            id: "openai-codex",
            kind: "builtin",
            models: 4,
            key: "oauth",
            oauth: { loggedIn: true, expired: true, canRefresh: true, expiresAt: new Date(now - 60_000).toISOString() },
            exists: false,
            selectable: true,
            noteCode: "oauth_expired_rotation",
          },
          {
            id: "google-ai-ultra",
            kind: "builtin",
            models: 4,
            key: "oauth",
            exists: false,
            selectable: false,
            noteCode: "oauth_blocked_subscription",
          },
        ],
      };
      storeMocks.loadProviderImports.mockResolvedValue({ ok: true, view });
      storeMocks.importProviders.mockResolvedValue({ ok: true, view: { builtin: [], providers: [], models: {} } });

      // 1. 中文：精简提醒常驻/按类型出现、不可导入项收进 Hob 现成 Disclosure 折叠栏、完整目标地址与覆盖变更、多条头部跳过告警并存
      const dom = await installFakeDom();
      await dom.render(createElement(ImportProviders, { onSaved: () => {} }));
      const zhText = dom.container.textContent;
      expect(zhText).toContain("复制到 Hob 为独立副本，不同步也不写回本机 pi");
      expect(zhText).toContain("使用时将尝试刷新");
      expect(zhText).toContain("与 pi 并用可能互顶");
      expect(zhText).toContain("不可导入");
      expect(zhText).toContain("1 项");
      const blockedWrap = dom.container.findAll((el) => el.getAttribute("data-import-blocked-group") === "true")[0]!;
      expect(blockedWrap).toBeTruthy();
      // 展开 Disclosure 后可看到被阻断的服务商及简短原因
      const disclosureBtn = blockedWrap.findAll((el) => el.tagName === "BUTTON")[0]!;
      await act(async () => {
        disclosureBtn.triggerClick();
      });
      expect(blockedWrap.textContent).toContain("受服务商条款与授权限制，已禁用订阅 OAuth。");
      expect(zhText).toContain("http://very-long-tenant-subdomain.gateway.internal.example.com:18443/org-a/v1");
      expect(zhText).toContain("目标将变更：https://old-gateway.example.com/v1 → http://very-long-tenant-subdomain.gateway.internal.example.com:18443/org-a/v1");
      // 多条告警完整展示不互相覆盖
      const warningsList = dom.container.findAll((el) => el.getAttribute("data-import-warnings-count") === "3");
      expect(warningsList).toHaveLength(1);
      expect(zhText).toContain("请求头 x-cmd");
      expect(zhText).toContain("请求头 x-secret");
      expect(zhText).toContain("模型 gpt-4o");

      // 无嵌套 <label>
      for (const lb of dom.container.findAll((el) => el.tagName === "LABEL")) {
        expect(lb.findAll((el) => el.tagName === "LABEL" && el !== lb)).toHaveLength(0);
      }

      // 独立圆形勾选 + Hob 开关：选中服务商后展开环境变量/HTTP/仅配置确认开关，切换开关绝不误切服务商选择；取消服务商选中后重置全部同意开关
      const row0 = dom.container.findAll((el) => el.getAttribute("data-import-row") === "very-long-gateway-provider-name.internal.corp")[0]!;
      const selectBtn = row0.findAll((el) => el.getAttribute("role") === "checkbox" && el.getAttribute("id")?.startsWith("import-provider-"))[0]!;
      expect(selectBtn.getAttribute("aria-checked")).toBe("false");

      await act(async () => {
        selectBtn.triggerClick();
      });
      expect(selectBtn.getAttribute("aria-checked")).toBe("true");

      const envSw = row0.findAll((el) => el.getAttribute("role") === "switch" && el.getAttribute("id")?.startsWith("import-env-"))[0]!;
      const httpSw = row0.findAll((el) => el.getAttribute("role") === "switch" && el.getAttribute("id")?.startsWith("import-http-"))[0]!;
      const cfgSw = row0.findAll((el) => el.getAttribute("role") === "switch" && el.getAttribute("id")?.startsWith("import-config-only-"))[0]!;
      expect(envSw.getAttribute("aria-checked")).toBe("false");
      expect(httpSw.getAttribute("aria-checked")).toBe("false");
      expect(cfgSw.getAttribute("aria-checked")).toBe("false");

      // 切换子开关不应误切服务商选择 selectBtn
      await act(async () => {
        envSw.triggerClick();
        httpSw.triggerClick();
        cfgSw.triggerClick();
      });
      expect(selectBtn.getAttribute("aria-checked")).toBe("true");
      expect(envSw.getAttribute("aria-checked")).toBe("true");
      expect(httpSw.getAttribute("aria-checked")).toBe("true");
      expect(cfgSw.getAttribute("aria-checked")).toBe("true");

      // 取消服务商勾选后再重新勾选 → 所有旧同意开关已被重置为关闭
      await act(async () => {
        selectBtn.triggerClick();
      });
      await act(async () => {
        selectBtn.triggerClick();
      });
      const envSwAfter = row0.findAll((el) => el.getAttribute("role") === "switch" && el.getAttribute("id")?.startsWith("import-env-"))[0]!;
      const httpSwAfter = row0.findAll((el) => el.getAttribute("role") === "switch" && el.getAttribute("id")?.startsWith("import-http-"))[0]!;
      const cfgSwAfter = row0.findAll((el) => el.getAttribute("role") === "switch" && el.getAttribute("id")?.startsWith("import-config-only-"))[0]!;
      expect(envSwAfter.getAttribute("aria-checked")).toBe("false");
      expect(httpSwAfter.getAttribute("aria-checked")).toBe("false");
      expect(cfgSwAfter.getAttribute("aria-checked")).toBe("false");
      await dom.unmount();

      // 2. 英文界面验证核心文案及 Disclosure 展开
      setLocale("en");
      const enDom = await installFakeDom();
      await enDom.render(createElement(ImportProviders, { onSaved: () => {} }));
      const enBlockedWrap = enDom.container.findAll((el) => el.getAttribute("data-import-blocked-group") === "true")[0]!;
      await act(async () => {
        enBlockedWrap.findAll((el) => el.tagName === "BUTTON")[0]!.triggerClick();
      });
      const enText = enDom.container.textContent;
      expect(enText).toContain("Saves an independent copy in Hob without syncing or writing back to local pi.");
      expect(enText).toContain("Unavailable");
      expect(enText).toContain("1 item");
      expect(enText).toContain("Blocked by provider terms and client authorization boundaries.");
      expect(enText).toContain("will attempt refresh");
      expect(enText).toContain("Destination changes:");
      await enDom.unmount();

      // 3. 已打开的 ProviderDetail 页面跨过距到期 5 分钟阈值时，按时钟自动切换为已过期
      setLocale("zh-CN");
      const expiresAt = new Date(now + 5 * 60 * 1000 + 20_000).toISOString();
      const usableUntil = new Date(now + 20_000).toISOString();
      const detailView: ProvidersView = {
        builtin: [],
        providers: [
          {
            kind: "custom",
            id: "clock-oauth",
            name: "Clock OAuth",
            api: "openai-completions",
            baseUrl: "https://clock.example/v1",
            keyConfigured: false,
            oauth: { loggedIn: true, expired: false, canRefresh: false, expiresAt, usableUntil },
            models: [{ id: "m1" }],
          },
        ],
        models: {},
        settings: {
          revision: 1,
          settings: {
            models: {
              roster: [],
              conversation: { ref: "", thinking: "off" },
              work: { ref: "", thinking: "off" },
            },
          },
        },
      } as unknown as ProvidersView;
      const clockDom = await installFakeDom();
      await clockDom.render(
        createElement(ProviderDetail, {
          id: "clock-oauth",
          view: detailView,
          onView: () => {},
          onSaved: () => {},
          onThinking: () => {},
          onConnection: () => {},
        }),
      );
      expect(clockDom.container.findAll((el) => el.getAttribute("data-provider-oauth-status") === "logged-in")).toHaveLength(1);
      // 推进假时钟 35 秒，跨过 usableUntil（距到期 5 分钟阈值）
      await act(async () => {
        vi.advanceTimersByTime(35_000);
      });
      expect(clockDom.container.findAll((el) => el.getAttribute("data-provider-oauth-status") === "expired")).toHaveLength(1);
      expect(clockDom.container.textContent).toContain("距到期 5 分钟起不可用");
      await clockDom.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("B5 & QA 4：任意提交失败无条件作废预览并清同意、乱序重扫丢弃旧响应、env_stripped_on_boot 无授权复选框、mock.ts 真实校验 HTTP 与仅配置确认", async () => {
    // 1. 任意提交失败（含无中文关键字的错误）必须作废旧预览、清空选择与同意并禁用提交直到重新扫描
    const preview1: ProviderImportView = {
      previewId: "p-first",
      expiresAt: "2027-01-01T00:00:00.000Z",
      source: "/home/u/.pi/agent",
      items: [
        {
          id: "env-gw",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "https://gw.example/v1",
          models: 1,
          key: "env",
          envVars: ["ZAI_API_KEY"],
          allowedEnvVars: ["ZAI_API_KEY"],
          exists: false,
          selectable: true,
          noteCode: "env_consent_required",
        },
        {
          id: "stripped-gw",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "https://stripped.example/v1",
          models: 1,
          key: "env",
          envVars: ["OPENAI_API_KEY"],
          exists: false,
          selectable: true,
          noteCode: "env_stripped_on_boot",
        },
      ],
    };
    storeMocks.loadProviderImports.mockResolvedValueOnce({ ok: true, view: preview1 });
    storeMocks.importProviders.mockResolvedValueOnce({ ok: false, error: "HTTP 500 internal error" });

    const dom = await installFakeDom();
    await dom.render(createElement(ImportProviders, { onSaved: () => {} }));

    // QA 4：env_stripped_on_boot 展示说明且不渲染授权开关
    const strippedRow = dom.container.findAll((el) => el.getAttribute("data-import-row") === "stripped-gw")[0]!;
    expect(strippedRow.textContent).toContain("启动已隔离 OPENAI_API_KEY");
    expect(strippedRow.findAll((el) => el.getAttribute("role") === "switch")).toHaveLength(0);

    // 选中 env-gw 及其环境变量授权开关，再提交（服务端返回任意非中文错误）
    const envRow = dom.container.findAll((el) => el.getAttribute("data-import-row") === "env-gw")[0]!;
    const mainBtn = envRow.findAll((el) => el.getAttribute("role") === "checkbox")[0]!;
    await act(async () => {
      mainBtn.triggerClick();
    });
    const envSw = envRow.findAll((el) => el.getAttribute("role") === "switch")[0]!;
    await act(async () => {
      envSw.triggerClick();
    });
    const submitBtn = dom.container.findAll((el) => el.tagName === "BUTTON" && el.textContent === "导入 1 个")[0]!;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.triggerClick();
      await Promise.resolve();
    });

    // 失败后旧预览作废、提示需重新扫描、提交按钮禁用且勾选全部清空
    expect(dom.container.findAll((el) => el.getAttribute("data-import-preview-invalidated") === "true")).toHaveLength(1);
    expect(submitBtn.disabled).toBe(true);
    expect(mainBtn.getAttribute("aria-checked")).toBe("false");
    expect(mainBtn.disabled).toBe(true);

    // 2. 乱序重扫：先发起慢请求，扫描中按钮与勾选禁用；释放后恢复，再测并发乱序（旧慢响应迟到绝不覆盖新快响应）
    let resolveSlow!: (v: unknown) => void;
    let resolveFast!: (v: unknown) => void;
    storeMocks.loadProviderImports
      .mockImplementationOnce(() => new Promise((r) => { resolveSlow = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveFast = r; }));

    const rescanBtn = dom.container.findAll((el) => el.tagName === "BUTTON" && (el.textContent === "重新扫描" || el.textContent === "正在扫描…"))[0]!;
    await act(async () => {
      rescanBtn.triggerClick();
    });
    // 扫描中列表与按钮禁用
    expect(rescanBtn.disabled).toBe(true);
    // 模拟切换 targetId 触发新一次扫描（发出第 2 个请求），第 2 个先返回，第 1 个迟到不得覆盖第 2 个
    await dom.render(createElement(ImportProviders, { targetId: "fresh-id", onSaved: () => {} }));
    await act(async () => {
      resolveFast({
        ok: true,
        view: {
          previewId: "p-fast",
          expiresAt: "2027-01-01T00:00:00.000Z",
          source: "/fast",
          items: [
            { id: "fresh-id", kind: "custom", api: "openai-completions", baseUrl: "https://fresh.example/v1", models: 1, key: "literal", exists: false, selectable: true },
          ],
        },
      });
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain("fresh-id");
    await act(async () => {
      resolveSlow({
        ok: true,
        view: {
          previewId: "p-stale",
          expiresAt: "2027-01-01T00:00:00.000Z",
          source: "/stale",
          items: [
            { id: "stale-ghost", kind: "custom", api: "openai-completions", baseUrl: "https://stale.example/v1", models: 1, key: "literal", exists: false, selectable: true },
          ],
        },
      });
      await Promise.resolve();
    });
    // 迟到的旧响应被序号丢弃，不覆盖新预览
    expect(dom.container.textContent).toContain("fresh-id");
    expect(dom.container.textContent).not.toContain("stale-ghost");
    await dom.unmount();

    // 3. mock.ts importProviders 真实执行 confirmInsecureHttpIds 与 confirmConfigOnlyIds 校验
    const { createMock } = await import("../src/mock.ts");
    const client = createMock();
    const mockPreview = await client.providersImport();
    const httpItem = mockPreview.items.find((i) => i.insecureHttpWarning && i.selectable);
    if (httpItem) {
      await expect(
        client.importProviders([httpItem.id], { previewId: mockPreview.previewId! }),
      ).rejects.toThrow(/非本地 HTTP/);
    }
    const mockPreview2 = await client.providersImport();
    const configOnlyItem = mockPreview2.items.find((i) => i.configOnlyOverwrite && i.selectable);
    if (configOnlyItem) {
      await expect(
        client.importProviders([configOnlyItem.id], { previewId: mockPreview2.previewId! }),
      ).rejects.toThrow(/仅配置覆盖/);
    }
  });
});
