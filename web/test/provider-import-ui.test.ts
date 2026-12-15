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
    expect(
      providerStatusBadge({ keyConfigured: false, oauth: { loggedIn: true, source: "shared", expired: false } }),
    ).toEqual({
      cls: "provider-status-ok",
      text: "引用本机登录",
    });
    expect(
      providerStatusBadge({ keyConfigured: false, oauth: { loggedIn: false, source: "shared", missing: true, expired: true } }),
    ).toEqual({
      cls: "badline",
      text: "本机未登录",
    });

    setLocale("en");
    expect(importKeyLabel("none")).toBe("No key (key:none)");
    expect(importKeyLabel("env")).toBe("Env var reference");
    expect(importKeyLabel("oauth")).toBe("OAuth sign-in");
    expect(
      providerStatusBadge({ keyConfigured: false, oauth: { loggedIn: true, source: "shared", expired: false } }),
    ).toEqual({
      cls: "provider-status-ok",
      text: "Local pi login",
    });
    expect(
      providerStatusBadge({ keyConfigured: false, oauth: { loggedIn: false, source: "shared", missing: true, expired: true } }),
    ).toEqual({
      cls: "badline",
      text: "Not signed in locally",
    });
    expect(
      localizedImportNote({ id: "google-ai-ultra", noteCode: "oauth_blocked_subscription", note: "中文回退" }),
    ).toContain("blocked");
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

    const rows = dom.container.findAll((el) => el.tagName === "LABEL");
    expect(rows).toHaveLength(4);

    // 1. OpenAI + literal key -> no bad key tag, no non-OpenAI protocol tag
    const row0Key = rows[0]!.findAll((el) => el.getAttribute("data-import-key") === "literal")[0];
    expect(row0Key?.className).toBe("hob-tag");
    expect(rows[0]!.findAll((el) => el.getAttribute("data-import-protocol") === "non-openai")).toHaveLength(0);

    // 2. OpenAI Responses + key:none -> bad tag with key:none, no non-OpenAI protocol tag
    const row1Key = rows[1]!.findAll((el) => el.getAttribute("data-import-key") === "none")[0];
    expect(row1Key?.className).toBe("hob-tag bad");
    expect(row1Key?.textContent).toBe("无 Key（key:none）");
    expect(rows[1]!.findAll((el) => el.getAttribute("data-import-protocol") === "non-openai")).toHaveLength(0);

    // 3. Anthropic + key:none WITH note -> BOTH key:none bad tag AND non-OpenAI protocol bad tag
    const row2Key = rows[2]!.findAll((el) => el.getAttribute("data-import-key") === "none")[0];
    expect(row2Key?.className).toBe("hob-tag bad");
    expect(row2Key?.textContent).toBe("无 Key（key:none）");
    const row2Proto = rows[2]!.findAll((el) => el.getAttribute("data-import-protocol") === "non-openai")[0];
    expect(row2Proto?.className).toBe("hob-tag bad");
    expect(row2Proto?.textContent).toBe("非 OpenAI 协议：anthropic-messages");

    // 4. Custom passthrough protocol + env key -> normal key tag + non-OpenAI protocol bad tag
    const row3Key = rows[3]!.findAll((el) => el.getAttribute("data-import-key") === "env")[0];
    expect(row3Key?.className).toBe("hob-tag");
    const row3Proto = rows[3]!.findAll((el) => el.getAttribute("data-import-protocol") === "non-openai")[0];
    expect(row3Proto?.className).toBe("hob-tag bad");
    expect(row3Proto?.textContent).toBe("非 OpenAI 协议：google-gemini-cli");

    // 通用导入弹窗默认不自动全选任何新项（非阻塞改进）
    for (const row of rows) {
      const cb = row.findAll((el) => el.tagName === "INPUT")[0];
      expect(cb?.checked).toBe(false);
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

    const rows = dom.container.findAll((el) => el.tagName === "LABEL");
    expect(rows).toHaveLength(2);

    const row0Key = rows[0]!.findAll((el) => el.getAttribute("data-import-key") === "oauth")[0];
    expect(row0Key?.className).toBe("hob-tag");
    expect(row0Key?.textContent).toBe("OAuth 登录");
    const row0OAuth = rows[0]!.findAll((el) => el.getAttribute("data-import-oauth-status") === "logged-in")[0];
    expect(row0OAuth?.className).toBe("hob-tag");
    expect(row0OAuth?.textContent).toContain("已登录");
    expect(rows[0]!.textContent).toContain("刷新令牌");
    const row0Check = rows[0]!.findAll((el) => el.tagName === "INPUT")[0];
    expect(row0Check?.disabled).toBe(false);

    const row1OAuth = rows[1]!.findAll((el) => el.getAttribute("data-import-oauth-status") === "expired")[0];
    expect(row1OAuth?.className).toBe("hob-tag bad");
    expect(row1OAuth?.textContent).toContain("已过期");

    // 通用导入弹窗默认不自动全选任何新项（非阻塞改进）
    for (const row of rows) {
      const cb = row.findAll((el) => el.tagName === "INPUT")[0];
      expect(cb?.checked).toBe(false);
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
    const row = importDom.container.findAll((el) => el.tagName === "LABEL")[0]!;
    expect(row.findAll((el) => el.getAttribute("data-import-key") === "oauth")[0]?.textContent).toBe("OAuth 登录");
    expect(row.findAll((el) => el.getAttribute("data-import-oauth-status") === "logged-in")[0]?.textContent).toContain("已登录");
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
    expect(detailDom.container.textContent).toContain("无法在 Hob 内自动刷新");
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
    expect(nearEnEl?.textContent).toContain("cannot auto-refresh in Hob");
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
    expect(enDom.container.textContent).toContain("Target origin: https://a.example.com");
    expect(enDom.container.textContent).toContain("Host environment variables are not read by default");
    expect(enDom.container.textContent).not.toContain("中文原文不应在英文界面出现");
    await enDom.unmount();
  });

  it("共享引用本机 pi 登录（不复制）：导入弹窗提供切换与状态展示，详情页展示来源文件及缺失提示（中/英）", async () => {
    const expiresAt = "2027-08-01T10:00:00.000Z";
    const sourcePath = "/home/user/.pi/agent/auth.json";
    const sharedImportView: ProviderImportView = {
      source: "/home/user/.pi/agent",
      items: [
        {
          id: "google-ai-ultra",
          kind: "builtin",
          models: 4,
          key: "oauth",
          oauthMode: "shared",
          oauth: {
            loggedIn: true,
            source: "shared",
            sourcePath,
            expired: false,
            canRefresh: false,
            expiresAt,
          },
          exists: false,
          selectable: true,
          noteCode: "oauth_shared",
          note: "引用本机 pi 登录（不复制凭据），令牌刷新由本机 pi 统一完成并自动同步。",
        },
        {
          id: "anthropic",
          kind: "builtin",
          models: 6,
          key: "oauth",
          oauthMode: "shared",
          oauth: {
            loggedIn: true,
            source: "shared",
            sourcePath,
            expired: false,
            canRefresh: false,
            expiresAt,
          },
          exists: false,
          selectable: true,
          noteCode: "oauth_shared",
        },
      ],
    };
    storeMocks.loadProviderImports.mockResolvedValue({ ok: true, view: sharedImportView });

    // 1. 中文导入界面：默认选中「引用本机 pi 登录（不复制凭据）」，展示服务商、已登录与过期时间
    const zhDom = await installFakeDom();
    await zhDom.render(createElement(ImportProviders, { onSaved: () => {} }));
    const picker = zhDom.container.findAll((el) => el.getAttribute("data-import-oauth-mode-picker") === "shared")[0];
    expect(picker?.textContent).toContain("引用本机 pi 登录（不复制凭据）");
    expect(picker?.textContent).toContain("复制到 Hob 独立目录");
    expect(zhDom.container.textContent).toContain("google-ai-ultra");
    expect(zhDom.container.textContent).toContain("anthropic");
    expect(zhDom.container.findAll((el) => el.getAttribute("data-import-oauth-mode") === "shared").length).toBe(2);
    expect(zhDom.container.findAll((el) => el.getAttribute("data-import-oauth-status") === "logged-in").length).toBe(2);
    await zhDom.unmount();

    // 2. 英文导入界面：明确英文文案「Reference local pi login (no copy)」
    setLocale("en");
    const enDom = await installFakeDom();
    await enDom.render(createElement(ImportProviders, { onSaved: () => {} }));
    expect(enDom.container.textContent).toContain("Reference local pi login (no copy)");
    expect(enDom.container.textContent).toContain("Reference local pi (no copy)");
    expect(enDom.container.textContent).toContain("Signed in");
    await enDom.unmount();

    // 3. 服务商详情页：已登录共享引用 + 缺失本机 auth.json 提示（中/英）
    const makeSharedView = (missing: boolean): ProvidersView => ({
      providers: [
        {
          kind: "builtin",
          id: "google-ai-ultra",
          authSource: "local-pi",
          keyConfigured: false,
          oauth: missing
            ? {
                loggedIn: false,
                source: "shared",
                sourcePath,
                missing: true,
                expired: true,
                canRefresh: false,
                errorCode: "shared_missing",
                error: "未找到本机 pi 的 auth.json，请先在本机 pi 登录。",
              }
            : {
                loggedIn: true,
                source: "shared",
                sourcePath,
                expired: false,
                canRefresh: false,
                expiresAt,
              },
        },
      ],
      builtin: [{ id: "google-ai-ultra", name: "Google AI Ultra", supportsApiKey: false, supportsOAuth: true }],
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
      models: { "google-ai-ultra": [] },
    });

    setLocale("zh-CN");
    const okDetail = await installFakeDom();
    await okDetail.render(
      createElement(ProviderDetail, {
        id: "google-ai-ultra",
        view: makeSharedView(false),
        onView: () => {},
        onSaved: () => {},
        onThinking: () => {},
        onConnection: () => {},
      }),
    );
    expect(okDetail.container.findAll((el) => el.getAttribute("data-provider-oauth-status") === "logged-in")[0]?.textContent).toContain("引用本机 pi 登录（不复制凭据）");
    expect(okDetail.container.findAll((el) => el.getAttribute("data-provider-oauth-expires") === expiresAt)[0]?.textContent).toContain("过期时间");
    expect(okDetail.container.findAll((el) => el.getAttribute("data-provider-oauth-source-path") === sourcePath)[0]?.textContent).toContain(sourcePath);
    await okDetail.unmount();

    const missingDetail = await installFakeDom();
    await missingDetail.render(
      createElement(ProviderDetail, {
        id: "google-ai-ultra",
        view: makeSharedView(true),
        onView: () => {},
        onSaved: () => {},
        onThinking: () => {},
        onConnection: () => {},
      }),
    );
    const missingStatus = missingDetail.container.findAll((el) => el.getAttribute("data-provider-oauth-status") === "missing")[0];
    expect(missingStatus?.textContent).toContain("本机 pi");
    expect(missingDetail.container.textContent).toContain("本机未登录");
    await missingDetail.unmount();

    setLocale("en");
    const missingEnDetail = await installFakeDom();
    await missingEnDetail.render(
      createElement(ProviderDetail, {
        id: "google-ai-ultra",
        view: makeSharedView(true),
        onView: () => {},
        onSaved: () => {},
        onThinking: () => {},
        onConnection: () => {},
      }),
    );
    const missingEnStatus = missingEnDetail.container.findAll((el) => el.getAttribute("data-provider-oauth-status") === "missing")[0];
    expect(missingEnStatus?.textContent).toContain("local pi");
    expect(missingEnDetail.container.textContent).toContain("Not signed in locally");
    await missingEnDetail.unmount();
  });
});
