import { Profiler } from "react";
import { createRoot } from "react-dom/client";
import type { GroupItem, GroupSummary, Item, Job } from "../../shared/types.ts";
import { Chat } from "../src/components/Chat.tsx";
import { GroupItemList, ItemList } from "../src/components/Items.tsx";
import { applyEvent, getState, start, tick } from "../src/store.ts";

const renders = { items: 0, staticItems: 0, groupItems: 0 };
const now = Date.now();
const startedAt = new Date(now - 61_000).toISOString();

const jobs: Job[] = [
  {
    id: "job-done",
    assistantId: "hob",
    title: "已完成任务",
    instruction: "test",
    status: "done",
    createdAt: startedAt,
    startedAt,
    endedAt: new Date(now - 1_000).toISOString(),
    durationMs: 60_000,
    stats: { reads: 0, commands: 0, edits: 0 },
  },
  {
    id: "job-running",
    assistantId: "hob",
    title: "进行中任务",
    instruction: "test",
    status: "running",
    createdAt: startedAt,
    startedAt,
    stats: { reads: 0, commands: 0, edits: 0 },
  },
];

const staticItems: Item[] = [
  { kind: "user", id: "u-1", at: new Date(now - 120_000).toISOString(), text: "帮我查一下" },
  { kind: "assistant", id: "a-1", at: new Date(now - 110_000).toISOString(), text: "好的，正在处理 **markdown**。" },
  { kind: "job", id: "j-1", at: new Date(now - 100_000).toISOString(), jobId: "job-done" },
];

const sampleItems: Item[] = [
  ...staticItems,
  { kind: "job", id: "j-2", at: new Date(now - 60_000).toISOString(), jobId: "job-running" },
];

const sampleGroup: GroupSummary = {
  id: "g-1",
  name: "测试群",
  purpose: "test",
  ownerId: "hob",
  members: ["hob"],
  createdAt: startedAt,
  unread: 0,
  busy: [],
};

const sampleGroupItems: GroupItem[] = [
  { kind: "user", id: "gu-1", speaker: "user", at: new Date(now - 120_000).toISOString(), text: "群里问一下" },
  { kind: "assistant", id: "ga-1", speaker: "hob", at: new Date(now - 110_000).toISOString(), text: "群里回复 **markdown**。" },
];

await start();
for (const job of jobs) applyEvent({ type: "job", job });
Object.assign(getState(), {
  sel: "hob",
  gsel: null,
  tsel: null,
  newTopic: null,
  items: { ...getState().items, hob: sampleItems },
  itemPages: { ...getState().itemPages, hob: { hasMore: false, loading: false, error: null } },
});
applyEvent({ type: "job", job: jobs[1]! });

const api = window as Window & {
  __renders?: typeof renders;
  __tick?: () => void;
  __updateJobDone?: () => void;
};
api.__renders = renders;
api.__tick = () => tick();
api.__updateJobDone = () => applyEvent({ type: "job", job: { ...jobs[0]!, title: "已完成任务-改" } });

createRoot(document.getElementById("root")!).render(
  <>
    <Chat />
    <Profiler id="items" onRender={() => { renders.items++; }}>
      <div id="isolated-list">
        <ItemList items={sampleItems} />
      </div>
    </Profiler>
    <Profiler id="staticItems" onRender={() => { renders.staticItems++; }}>
      <div id="static-list">
        <ItemList items={staticItems} />
      </div>
    </Profiler>
    <Profiler id="groupItems" onRender={() => { renders.groupItems++; }}>
      <div id="isolated-group-list">
        <GroupItemList g={sampleGroup} items={sampleGroupItems} />
      </div>
    </Profiler>
  </>,
);
