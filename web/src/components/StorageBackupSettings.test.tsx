import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BACKUP_SETTINGS } from "../../../shared/backup.ts";
import { DEFAULT_CLEANUP } from "../../../shared/cleanup.ts";
import { setLocale } from "../../../shared/i18n.ts";
import type { BackupSaveBody, BackupView, CleanupSettings, SettingsPatch, StorageStats } from "../../../shared/types.ts";
import "../i18n/en/index.ts";

function makeBackupView(overrides: Partial<BackupView> = {}): BackupView {
  return {
    revision: 1,
    settings: structuredClone(DEFAULT_BACKUP_SETTINGS),
    envOverrides: { target: false, path: false, password: false },
    secretsConfigured: {
      password: false,
      sshPassword: false,
      sshKey: false,
      s3AccessKey: false,
      s3SecretKey: false,
      webdavPassword: false,
    },
    status: { running: false },
    workDirBytes: 0,
    ...overrides,
  };
}

function makeStats(): StorageStats {
  return {
    computedAt: new Date().toISOString(),
    diskTotalBytes: 100 * 1024 * 1024 * 1024,
    diskFreeBytes: 60 * 1024 * 1024 * 1024,
    categories: [
      { key: "conversations", bytes: 1024, autoClean: false },
      { key: "knowledge", bytes: 2048, autoClean: false },
      { key: "avatars", bytes: 512, autoClean: false },
      { key: "skills", bytes: 256, autoClean: false },
      { key: "apps", bytes: 4096, autoClean: false },
      { key: "settings", bytes: 128, autoClean: false },
      { key: "assistantWork", bytes: 8192, autoClean: false },
      { key: "jobWork", bytes: 16384, autoClean: true },
      { key: "cache", bytes: 32768, autoClean: true },
      { key: "backups", bytes: 65536, autoClean: true },
      { key: "other", bytes: 64, autoClean: false },
    ],
  };
}

const mockStore = vi.hoisted(() => {
  const state = {
    backupTick: 0,
    settings: {
      revision: 1,
      settings: {
        cleanup: {
          enabled: false,
          jobWorkDays: 7,
          jobWorkMaxGb: 20,
          diskFreeMinPercent: 10,
          jobWork: true,
          cache: true,
          migrationBackups: true,
        } as CleanupSettings,
      },
    },
    storage: {
      stats: null as StorageStats | null,
      refreshing: false,
      cleaning: false,
      lastResult: null,
      error: null as string | null,
    },
  };
  return {
    state,
    loadBackup: vi.fn<() => Promise<BackupView>>(),
    saveBackup: vi.fn<(body: BackupSaveBody) => Promise<BackupView>>(),
    saveSettings: vi.fn<(patch: SettingsPatch) => Promise<boolean>>(),
    loadStorage: vi.fn<() => Promise<void>>(),
    refreshStorage: vi.fn<() => Promise<boolean>>(),
    runStorageCleanup: vi.fn(),
    testBackup: vi.fn(),
    runBackup: vi.fn(),
    downloadBackupRecoveryKit: vi.fn(),
    loadBackupArchives: vi.fn(),
    inspectBackupArchive: vi.fn(),
    stageBackupRestore: vi.fn(),
    cancelBackupRestore: vi.fn(),
    setNotice: vi.fn(),
  };
});

vi.mock("../store.ts", () => ({
  useApp: () => mockStore.state,
  getState: () => ({ notice: null }),
  loadBackup: (...args: []) => mockStore.loadBackup(...args),
  saveBackup: (body: BackupSaveBody) => mockStore.saveBackup(body),
  saveSettings: (patch: SettingsPatch) => mockStore.saveSettings(patch),
  loadStorage: () => mockStore.loadStorage(),
  refreshStorage: () => mockStore.refreshStorage(),
  runStorageCleanup: () => mockStore.runStorageCleanup(),
  testBackup: () => mockStore.testBackup(),
  runBackup: () => mockStore.runBackup(),
  downloadBackupRecoveryKit: () => mockStore.downloadBackupRecoveryKit(),
  loadBackupArchives: () => mockStore.loadBackupArchives(),
  inspectBackupArchive: () => mockStore.inspectBackupArchive(),
  stageBackupRestore: () => mockStore.stageBackupRestore(),
  cancelBackupRestore: () => mockStore.cancelBackupRestore(),
  setNotice: (msg: string | null) => mockStore.setNotice(msg),
}));

import { StorageBackupSettingsSection } from "./StorageBackupSettings.tsx";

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
  get nextSibling(): FakeNode | null {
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
  scrollIntoView = vi.fn();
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
    requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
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
  vi.stubGlobal("HTMLIFrameElement", win.HTMLIFrameElement);
  vi.stubGlobal("Event", FakeEvent);
  vi.stubGlobal("requestAnimationFrame", win.requestAnimationFrame);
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
    async setInputValue(input: FakeElement, value: string) {
      await act(async () => {
        nativeInputValueSetter.call(input, value);
        input.dispatchEvent(new FakeEvent("input", { bubbles: true }));
      });
    },
    async click(el: FakeElement) {
      await act(async () => { el.click(); });
    },
    byAria(label: string): FakeElement {
      const found = container.find((el) => el.getAttribute("aria-label") === label);
      if (!found) throw new Error(`Element with aria-label="${label}" not found`);
      return found;
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("zh-CN");
  mockStore.state.settings.settings.cleanup = { ...DEFAULT_CLEANUP };
  mockStore.state.storage.stats = makeStats();
  mockStore.loadStorage.mockResolvedValue();
});

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale("zh-CN");
});

describe("StorageBackupSettingsSection", () => {
  it("默认状态下两列开关禁用但保留勾选态，打开定时备份缺少目标和口令时保持关闭并标红缺项，填好保存后开启", async () => {
    let currentView = makeBackupView();
    mockStore.loadBackup.mockImplementation(async () => currentView);
    mockStore.saveBackup.mockImplementation(async (body) => {
      currentView = {
        ...currentView,
        revision: currentView.revision + 1,
        settings: structuredClone(body.backup),
        secretsConfigured: {
          ...currentView.secretsConfigured,
          password: currentView.secretsConfigured.password || Boolean(body.secrets?.password),
        },
      };
      return currentView;
    });

    const dom = await installFakeDom();
    await dom.render(createElement(StorageBackupSettingsSection));

    // 默认两个总开关都是关闭的
    const backupMaster = dom.byAria("定时备份");
    const cleanupMaster = dom.byAria("自动清理");
    expect(backupMaster.getAttribute("aria-checked")).toBe("false");
    expect(cleanupMaster.getAttribute("aria-checked")).toBe("false");

    // 行开关在总开关关着时禁用，但显示各自勾选态
    const kbBackup = dom.byAria("知识库备份");
    const jobBackup = dom.byAria("任务工作目录备份");
    const jobClean = dom.byAria("任务工作目录自动清理");
    expect(kbBackup.disabled).toBe(true);
    expect(kbBackup.getAttribute("aria-checked")).toBe("true");
    expect(jobBackup.disabled).toBe(true);
    expect(jobBackup.getAttribute("aria-checked")).toBe("false");
    expect(jobClean.disabled).toBe(true);
    expect(jobClean.getAttribute("aria-checked")).toBe("true");
    expect(dom.container.textContent).not.toContain("清理后这些文件就找不回来了");

    // 尝试打开定时备份总开关：缺本地目录和备份口令，开关不变、展开设置、标红缺项并提示
    await dom.click(backupMaster);
    expect(dom.byAria("定时备份").getAttribute("aria-checked")).toBe("false");
    expect(mockStore.saveBackup).not.toHaveBeenCalled();
    expect(dom.container.textContent).toContain("填好备份目标和口令后才能开启");

    const pathInput = dom.byAria("目录路径");
    const passInput = dom.byAria("备份口令");
    expect(pathInput.getAttribute("aria-invalid")).toBe("true");
    expect(passInput.getAttribute("aria-invalid")).toBe("true");

    // 填好目标目录和口令，点保存后开关变成开
    await dom.setInputValue(pathInput, "/var/backups/hob");
    await dom.setInputValue(passInput, "my-secret");
    const saveBtn = dom.container.find((el) => el.tagName === "BUTTON" && el.textContent === "保存")!;
    await dom.click(saveBtn);

    expect(mockStore.saveBackup).toHaveBeenCalledTimes(1);
    expect(mockStore.saveBackup.mock.calls[0]![0].backup.enabled).toBe(true);
    expect(dom.byAria("定时备份").getAttribute("aria-checked")).toBe("true");
    expect(dom.byAria("知识库备份").disabled).toBe(false);

    await dom.unmount();
  });

  it("任务工作目录开清理不开备份时显示联动提示，勾选备份后提示消失", async () => {
    let currentView = makeBackupView({
      settings: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: true,
        local: { path: "/var/backups/hob" },
      },
      secretsConfigured: {
        password: true,
        sshPassword: false,
        sshKey: false,
        s3AccessKey: false,
        s3SecretKey: false,
        webdavPassword: false,
      },
    });
    mockStore.loadBackup.mockImplementation(async () => currentView);
    mockStore.saveBackup.mockImplementation(async (body) => {
      currentView = {
        ...currentView,
        revision: currentView.revision + 1,
        settings: structuredClone(body.backup),
      };
      return currentView;
    });
    mockStore.saveSettings.mockImplementation(async (patch) => {
      mockStore.state.settings.settings.cleanup = {
        ...mockStore.state.settings.settings.cleanup,
        ...(patch.cleanup ?? {}),
      };
      return true;
    });

    const dom = await installFakeDom();
    await dom.render(createElement(StorageBackupSettingsSection));

    // 打开自动清理总开关（任务工作目录自动清理默认开，备份默认关）-> 提示出现
    await dom.click(dom.byAria("自动清理"));
    await dom.render(createElement(StorageBackupSettingsSection));
    expect(dom.container.textContent).toContain("清理后这些文件就找不回来了。要留底，先打开定时备份，并勾选这一行的备份。");

    // 勾选「任务工作目录」的备份开关 -> 提示消失
    await dom.click(dom.byAria("任务工作目录备份"));
    expect(mockStore.saveBackup).toHaveBeenCalled();
    expect(currentView.settings.includeJobWork).toBe(true);
    expect(dom.container.textContent).not.toContain("清理后这些文件就找不回来了");

    await dom.unmount();
  });
});
