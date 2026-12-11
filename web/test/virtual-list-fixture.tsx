import { createRoot, type Root } from "react-dom/client";
import type { GroupItem, GroupSummary, Item } from "../../shared/types.ts";
import "../src/styles.css";
import { Chat, ChatPage } from "../src/components/Chat.tsx";
import { applyEvent, composerDraft, getState, jumpToCurrentItem, loadOlderGroupItems, loadOlderItems } from "../src/store.ts";

let root: Root | null = null;
const fullArchive = makeDataset(400, 0);
const groupArchive: GroupItem[] = fullArchive.map((item, i) => ({
  ...item,
  speaker: item.kind === "user" ? "user" : i % 3 === 0 ? "hob" : "coder",
})) as GroupItem[];

function makeDataset(count: number, offset = 0): Item[] {
  const base = Date.parse("2026-06-01T00:00:00Z");
  const out: Item[] = [];
  for (let i = 0; i < count; i++) {
    const n = offset + i;
    const at = new Date(base + n * 60_000).toISOString();
    if (n % 9 === 0) {
      out.push({ kind: "note", id: `m-${n}`, at, icon: "info", text: `阶段提示 ${n}` });
    } else if (n % 5 === 0) {
      out.push({
        kind: "assistant",
        id: `m-${n}`,
        at,
        text: `第 ${n} 条带表格与代码块：\n\n| 字段 | 数值 |\n|---|---|\n| 序号 | ${n} |\n| 状态 | 正常 |\n\n\`\`\`ts\nconst v = ${n};\nconsole.log(v);\n\`\`\``,
      });
    } else if (n % 2 === 0) {
      out.push({ kind: "user", id: `m-${n}`, at, text: `用户问题 ${n}：确认当前列表滚动稳定性。` });
    } else {
      out.push({ kind: "assistant", id: `m-${n}`, at, text: `助手回复 ${n}：${"内容片段 ".repeat((n % 4) + 2)}` });
    }
  }
  return out;
}

declare global {
  interface Window {
    __virt?: {
      mount: (mode: "desktop" | "mobile") => Promise<void>;
      mountGroup: () => Promise<void>;
      prependOlder: (count: number) => void;
      streamChunk: (itemId: string, delta: string, done?: boolean) => void;
      startStream: (itemId: string, text: string) => void;
      jumpTo: (itemId: string) => Promise<void>;
      triggerOlder: () => Promise<void>;
      triggerOlderGroup: () => Promise<void>;
      getQuoteText: () => string;
      getItemsCount: () => number;
      getGroupItemsCount: () => number;
    };
  }
}

window.__virt = {
  async mount(mode) {
    const s = getState();
    Object.assign(s, {
      phase: "ready",
      assistants: [
        {
          id: "hob",
          name: "Hob",
          duty: "",
          sprite: "hob",
          primary: true,
          hidden: false,
          unread: 0,
          createdAt: "2026-01-01T00:00:00Z",
          busy: false,
        },
      ],
      assistantTopics: [],
      groups: [],
      jobs: {},
      approvals: {},
      drafts: {},
      cards: {},
      delegations: {},
      livePages: {},
      stars: [],
      conversationStars: {},
      composerDrafts: new Map(),
      sel: "hob",
      gsel: null,
      tsel: null,
      newTopic: null,
      page: "main",
      mobile: mode === "mobile" ? "chat" : "list",
      scrollTarget: null,
      hasAssistantReply: true,
    });

    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input), location.origin);
      if (url.pathname === "/api/assistants/hob/items") {
        const before = url.searchParams.get("before");
        const around = url.searchParams.get("around");
        if (before) {
          const idx = fullArchive.findIndex((x) => x.id === before);
          const start = Math.max(0, idx - 50);
          const items = idx > 0 ? fullArchive.slice(start, idx) : [];
          return new Response(JSON.stringify({ items, hasMore: start > 0, jobs: [], approvals: [], drafts: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (around) {
          const idx = fullArchive.findIndex((x) => x.id === around);
          const start = Math.max(0, idx - 25);
          const end = Math.min(fullArchive.length, idx + 25);
          return new Response(
            JSON.stringify({ items: fullArchive.slice(start, end), hasMore: start > 0, hasMoreAfter: end < fullArchive.length, jobs: [], approvals: [], drafts: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ items: fullArchive.slice(340), hasMore: true, hasMoreAfter: false, jobs: [], approvals: [], drafts: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/groups/g-1/items") {
        const before = url.searchParams.get("before");
        const around = url.searchParams.get("around");
        if (before) {
          const idx = groupArchive.findIndex((x) => x.id === before);
          const start = Math.max(0, idx - 50);
          const items = idx > 0 ? groupArchive.slice(start, idx) : [];
          return new Response(JSON.stringify({ items, hasMore: start > 0, jobs: [], approvals: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (around) {
          const idx = groupArchive.findIndex((x) => x.id === around);
          const start = Math.max(0, idx - 25);
          const end = Math.min(groupArchive.length, idx + 25);
          return new Response(
            JSON.stringify({ items: groupArchive.slice(start, end), hasMore: start > 0, hasMoreAfter: end < groupArchive.length, jobs: [], approvals: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ items: groupArchive.slice(340), hasMore: true, hasMoreAfter: false, jobs: [], approvals: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname.startsWith("/api/")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    };

    const initial = fullArchive.slice(160);
    s.items = { hob: initial };
    s.itemGen = { hob: 1 };
    s.itemPages = { hob: { hasMore: true, hasMoreAfter: false, loading: false, loadingAfter: false, error: null, afterError: null, initLoading: false, initError: null } };

    const container = document.getElementById("root")!;
    if (root) root.unmount();
    root = createRoot(container);
    root.render(
      mode === "mobile" ? (
        <div className="mpane chat" style={{ position: "relative", height: "100vh", minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column" }}>
          <ChatPage />
        </div>
      ) : (
        <div style={{ height: "100vh", minHeight: 0, overflow: "hidden", display: "flex" }}>
          <Chat />
        </div>
      ),
    );
    await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  },
  prependOlder(count) {
    const cur = getState().items.hob ?? [];
    const firstIdx = fullArchive.findIndex((x) => x.id === cur[0]?.id);
    const start = Math.max(0, firstIdx - count);
    const older = firstIdx > 0 ? fullArchive.slice(start, firstIdx) : [];
    const s = getState();
    s.items = { ...s.items, hob: [...older, ...cur] };
    applyEvent({ type: "assistant", assistant: { ...s.assistants[0]!, unread: s.assistants[0]!.unread } });
  },
  startStream(itemId, text) {
    applyEvent({
      type: "item",
      assistantId: "hob",
      item: { kind: "assistant", id: itemId, at: "2026-06-01T10:00:00Z", text, streaming: true },
    });
  },
  streamChunk(itemId, delta, done = false) {
    applyEvent({ type: "delta", assistantId: "hob", itemId, text: delta });
    if (done) {
      const cur = getState().items.hob ?? [];
      const idx = cur.findIndex((x) => x.id === itemId);
      if (idx !== -1 && cur[idx]!.kind === "assistant") {
        applyEvent({
          type: "item",
          assistantId: "hob",
          item: { ...cur[idx]!, streaming: false },
        });
      }
    }
  },
  async jumpTo(itemId) {
    await jumpToCurrentItem(itemId);
  },
  async mountGroup() {
    await window.__virt!.mount("desktop");
    const s = getState();
    const g: GroupSummary = { id: "g-1", name: "研究群", purpose: "协作", ownerId: "hob", members: ["hob", "coder"], createdAt: "2026-01-01T00:00:00Z", unread: 0, busy: [] };
    Object.assign(s, {
      assistants: [
        ...s.assistants,
        { id: "coder", name: "Coder", duty: "", sprite: "coder", primary: false, hidden: false, unread: 0, createdAt: "2026-01-01T00:00:00Z", busy: false },
      ],
      groups: [g],
      gsel: "g-1",
      sel: null,
      groupItems: { "g-1": groupArchive.slice(160) },
      groupGen: { "g-1": 1 },
      groupPages: { "g-1": { hasMore: true, hasMoreAfter: false, loading: false, loadingAfter: false, error: null, afterError: null, initLoading: false, initError: null } },
    });
    applyEvent({ type: "group-activity", groupId: "g-1", speaking: [] });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  },
  async triggerOlder() {
    await loadOlderItems("hob");
  },
  async triggerOlderGroup() {
    await loadOlderGroupItems("g-1");
  },
  getQuoteText() {
    return composerDraft(getState()).quote?.text ?? "";
  },
  getItemsCount() {
    return getState().items.hob?.length ?? 0;
  },
  getGroupItemsCount() {
    return getState().groupItems["g-1"]?.length ?? 0;
  },
};
