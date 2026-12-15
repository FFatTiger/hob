import { describe, expect, it } from "vitest";
import type { Assistant, AssistantTopic, Group } from "../../shared/types.ts";
import {
  chainOf,
  groupNodeOf,
  lockedBy,
  lockedByParent,
  nodeKey,
  nodeOf,
  parentOf,
  parseNodeKey,
  placeOfNode,
  resolveChain,
  resolveCwd,
  resolveReplyMode,
  sameNode,
  type OwnerNode,
  type OwnershipStore,
} from "../src/ownership.ts";

function makeStore(data: {
  assistants?: Assistant[];
  topics?: AssistantTopic[];
  groups?: Group[];
}): OwnershipStore {
  const assistants = new Map((data.assistants ?? []).map((a) => [a.id, a]));
  const topics = new Map((data.topics ?? []).map((t) => [`${t.assistantId}:${t.id}`, t]));
  const groups = new Map((data.groups ?? []).map((g) => [g.id, g]));
  return {
    assistant: (id) => assistants.get(id),
    assistantTopic: (aid, tid) => topics.get(`${aid}:${tid}`),
    group: (id) => groups.get(id),
  };
}

function makeAssistant(id: string, extra?: Partial<Assistant>): Assistant {
  return {
    id,
    name: id,
    duty: "",
    primary: id === "hob",
    pinned: false,
    sprite: "page",
    createdAt: "2026-01-01T00:00:00Z",
    ...extra,
  };
}

function makeAssistantTopic(assistantId: string, id: string, extra?: Partial<AssistantTopic>): AssistantTopic {
  return {
    id,
    assistantId,
    name: id,
    createdAt: "2026-01-01T00:00:00Z",
    createdBy: "user",
    ...extra,
  };
}

function makeGroup(id: string, extra?: Partial<Group>): Group {
  return {
    id,
    name: id,
    purpose: "",
    ownerId: "hob",
    members: ["hob"],
    createdAt: "2026-01-01T00:00:00Z",
    ...extra,
  };
}

describe("ownership: 归属树节点、键、互转与链", () => {
  it("四种节点的稳定键序列化与反序列化可往返，非法键返回 undefined", () => {
    const nodes: Array<[OwnerNode, string]> = [
      [{ kind: "assistant", assistantId: "hob" }, "a:hob"],
      [{ kind: "assistantTopic", assistantId: "dev", topicId: "tp-100" }, "at:dev:tp-100"],
      [{ kind: "group", groupId: "g-1" }, "g:g-1"],
      [{ kind: "groupTopic", topicId: "g-2" }, "gt:g-2"],
    ];

    for (const [node, expectedKey] of nodes) {
      expect(nodeKey(node)).toBe(expectedKey);
      const parsed = parseNodeKey(expectedKey);
      expect(parsed).toEqual(node);
      expect(sameNode(node, parsed)).toBe(true);
      // 可直接 JSON 序列化
      expect(JSON.parse(JSON.stringify(node))).toEqual(node);
    }

    expect(sameNode(nodes[0]![0], nodes[1]![0])).toBe(false);
    expect(sameNode(nodes[0]![0], undefined)).toBe(false);

    for (const bad of ["", "a:", "a:hob:x", "at:dev", "at:dev:", "at::tp-1", "at:a:b:c", "g:", "gt:", "x:1"]) {
      expect(parseNodeKey(bad)).toBeUndefined();
    }
  });

  it("nodeOf 和 placeOfNode 在四种节点间正确互转（群节点不依赖助手）", () => {
    const store = makeStore({
      groups: [makeGroup("g-1"), makeGroup("g-2", { parentId: "g-1" })],
    });

    const aNode = nodeOf("hob", {}, store);
    expect(aNode).toEqual({ kind: "assistant", assistantId: "hob" });
    expect(placeOfNode(aNode)).toEqual({});
    expect(nodeOf("hob", undefined, store)).toEqual(aNode);

    const atNode = nodeOf("dev", { topicId: "tp-1" }, store);
    expect(atNode).toEqual({ kind: "assistantTopic", assistantId: "dev", topicId: "tp-1" });
    expect(placeOfNode(atNode)).toEqual({ topicId: "tp-1" });

    const gNode = nodeOf("dev", { groupId: "g-1" }, store);
    expect(gNode).toEqual({ kind: "group", groupId: "g-1" });
    expect(placeOfNode(gNode)).toEqual({ groupId: "g-1" });
    expect(nodeOf(undefined, { groupId: "g-1" }, store)).toEqual(gNode);
    expect(groupNodeOf(store.group("g-1")!)).toEqual(gNode);

    const gtNode = nodeOf("dev", { groupId: "g-2" }, store);
    expect(gtNode).toEqual({ kind: "groupTopic", topicId: "g-2" });
    expect(placeOfNode(gtNode)).toEqual({ groupId: "g-2" });
    expect(nodeOf(undefined, { groupId: "g-2" }, store)).toEqual(gtNode);
    expect(groupNodeOf(store.group("g-2")!)).toEqual(gtNode);

    expect(() => nodeOf(undefined, {})).toThrow();
  });

  it("parentOf 和 chainOf 正确遍历四种节点的归属链到 global", () => {
    const store = makeStore({
      groups: [
        makeGroup("g-1"),
        makeGroup("g-2", { parentId: "g-1" }),
        makeGroup("g-self", { parentId: "g-self" }),
      ],
    });

    const a: OwnerNode = { kind: "assistant", assistantId: "dev" };
    expect(parentOf(a, store)).toBe("global");
    expect(chainOf(a, store)).toEqual([a, "global"]);

    const at: OwnerNode = { kind: "assistantTopic", assistantId: "dev", topicId: "tp-1" };
    expect(parentOf(at, store)).toEqual(a);
    expect(chainOf(at, store)).toEqual([at, a, "global"]);

    const g: OwnerNode = { kind: "group", groupId: "g-1" };
    expect(parentOf(g, store)).toBe("global");
    expect(chainOf(g, store)).toEqual([g, "global"]);

    const gt: OwnerNode = { kind: "groupTopic", topicId: "g-2" };
    expect(parentOf(gt, store)).toEqual(g);
    expect(chainOf(gt, store)).toEqual([gt, g, "global"]);

    // 缺失或异常自引用时防御性收敛到 global
    const missing: OwnerNode = { kind: "groupTopic", topicId: "g-missing" };
    expect(parentOf(missing, store)).toBe("global");
    expect(chainOf(missing, store)).toEqual([missing, "global"]);

    const selfRef: OwnerNode = { kind: "groupTopic", topicId: "g-self" };
    expect(parentOf(selfRef, store)).toBe("global");
    expect(chainOf(selfRef, store)).toEqual([selfRef, "global"]);
  });

  it("resolveChain 统一返回 value、source 与 inherited", () => {
    const entries = ["topic", "parent", "global"] as const;
    const map: Record<string, string | undefined> = { topic: "t", parent: "p", global: "g" };

    expect(
      resolveChain(entries, (e) => map[e], { fallback: { value: "g", source: "global" } }),
    ).toEqual({
      value: "t",
      source: "topic",
      inherited: { value: "p", source: "parent" },
    });

    map.topic = undefined;
    expect(
      resolveChain(entries, (e) => map[e], { fallback: { value: "g", source: "global" } }),
    ).toEqual({
      value: "p",
      source: "parent",
      inherited: { value: "p", source: "parent" },
    });

    map.parent = undefined;
    map.global = undefined;
    expect(
      resolveChain(entries, (e) => map[e], {
        fallback: { value: "fallback", source: "global" },
        transform: (v) => v.toUpperCase(),
      }),
    ).toEqual({
      value: "FALLBACK",
      source: "global",
      inherited: { value: "FALLBACK", source: "global" },
    });
  });
});

describe("ownership: 锁住类属性（cwd）与回应方式（replyMode）", () => {
  it("lockedBy / lockedByParent 与 resolveCwd：上级绑定时锁定下级，未绑定时下级可自定，主助手忽略 cwd", () => {
    const store = makeStore({
      assistants: [
        makeAssistant("hob", { primary: true, cwd: "/should-be-ignored" }),
        makeAssistant("bound-a", { cwd: "/repo/a" }),
        makeAssistant("free-a"),
      ],
      topics: [
        makeAssistantTopic("bound-a", "tp-locked", { cwd: "/repo/topic-should-not-win" }),
        makeAssistantTopic("free-a", "tp-own", { cwd: "/repo/topic-a" }),
        makeAssistantTopic("free-a", "tp-none"),
      ],
      groups: [
        makeGroup("g-bound", { cwd: "/repo/g" }),
        makeGroup("g-bound-topic", { parentId: "g-bound", cwd: "/repo/gt-should-not-win" }),
        makeGroup("g-free"),
        makeGroup("g-free-topic", { parentId: "g-free", cwd: "/repo/gt" }),
        makeGroup("g-free-empty", { parentId: "g-free" }),
      ],
    });

    // 主助手忽略 cwd
    expect(resolveCwd({ kind: "assistant", assistantId: "hob" }, store)).toEqual({
      value: undefined,
      source: "default",
      inherited: { value: undefined, source: "default" },
    });
    expect(lockedByParent({ kind: "assistant", assistantId: "hob" }, "cwd", store)).toBeUndefined();

    // 非主助手绑定目录：助手话题被助手锁住，上级优先于话题自身
    const boundA: OwnerNode = { kind: "assistant", assistantId: "bound-a" };
    const lockedAT: OwnerNode = { kind: "assistantTopic", assistantId: "bound-a", topicId: "tp-locked" };
    expect(lockedBy(boundA, "cwd", store)).toBeUndefined();
    expect(lockedBy(lockedAT, "cwd", store)).toEqual(boundA);
    expect(lockedByParent(boundA, "cwd", store)).toEqual(boundA);
    expect(resolveCwd(lockedAT, store)).toEqual({
      value: "/repo/a",
      source: boundA,
      inherited: { value: "/repo/a", source: boundA },
    });

    // 助手未绑定目录：话题不被锁住，话题自己的目录生效
    const freeA: OwnerNode = { kind: "assistant", assistantId: "free-a" };
    const ownAT: OwnerNode = { kind: "assistantTopic", assistantId: "free-a", topicId: "tp-own" };
    const noneAT: OwnerNode = { kind: "assistantTopic", assistantId: "free-a", topicId: "tp-none" };
    expect(lockedBy(ownAT, "cwd", store)).toBeUndefined();
    expect(lockedByParent(freeA, "cwd", store)).toBeUndefined();
    expect(resolveCwd(ownAT, store)).toEqual({
      value: "/repo/topic-a",
      source: ownAT,
      inherited: { value: undefined, source: "default" },
    });
    expect(resolveCwd(noneAT, store)).toEqual({
      value: undefined,
      source: "default",
      inherited: { value: undefined, source: "default" },
    });

    // 群绑定目录：群话题被群锁住
    const gBound: OwnerNode = { kind: "group", groupId: "g-bound" };
    const gtLocked: OwnerNode = { kind: "groupTopic", topicId: "g-bound-topic" };
    expect(lockedBy(gBound, "cwd", store)).toBeUndefined();
    expect(lockedBy(gtLocked, "cwd", store)).toEqual(gBound);
    expect(lockedByParent(gBound, "cwd", store)).toEqual(gBound);
    expect(resolveCwd(gtLocked, store)).toEqual({
      value: "/repo/g",
      source: gBound,
      inherited: { value: "/repo/g", source: gBound },
    });

    // 群未绑定目录：群话题可自定
    const gFree: OwnerNode = { kind: "group", groupId: "g-free" };
    const gtOwn: OwnerNode = { kind: "groupTopic", topicId: "g-free-topic" };
    const gtEmpty: OwnerNode = { kind: "groupTopic", topicId: "g-free-empty" };
    expect(lockedBy(gtOwn, "cwd", store)).toBeUndefined();
    expect(lockedByParent(gFree, "cwd", store)).toBeUndefined();
    expect(resolveCwd(gtOwn, store)).toEqual({
      value: "/repo/gt",
      source: gtOwn,
      inherited: { value: undefined, source: "default" },
    });
    expect(resolveCwd(gtEmpty, store)).toEqual({
      value: undefined,
      source: "default",
      inherited: { value: undefined, source: "default" },
    });
  });

  it("resolveReplyMode：群话题覆盖 > 群设置 > 默认 owner，兼容未迁移的老话题", () => {
    const store = makeStore({
      groups: [
        makeGroup("g-default"),
        makeGroup("g-all", { replyMode: "all" }),
        makeGroup("gt-follow-default", { parentId: "g-default", overrides: {} }),
        makeGroup("gt-follow-all", { parentId: "g-all", replyMode: "all", overrides: {} }),
        makeGroup("gt-override-all", { parentId: "g-default", replyMode: "all", overrides: { replyMode: "all" } }),
        makeGroup("gt-override-owner", { parentId: "g-all", replyMode: "owner", overrides: { replyMode: "owner" } }),
        // 未迁移的老数据（无 overrides 字段）
        makeGroup("gt-legacy-override", { parentId: "g-default", replyMode: "all" }),
        makeGroup("gt-legacy-same", { parentId: "g-default", replyMode: "owner" }),
      ],
    });

    expect(resolveReplyMode({ kind: "group", groupId: "g-default" }, store)).toEqual({
      value: "owner",
      source: "default",
      inherited: { value: "owner", source: "default" },
    });
    expect(resolveReplyMode({ kind: "group", groupId: "g-all" }, store)).toEqual({
      value: "all",
      source: { kind: "group", groupId: "g-all" },
      inherited: { value: "owner", source: "default" },
    });
    expect(resolveReplyMode({ kind: "groupTopic", topicId: "gt-follow-default" }, store)).toEqual({
      value: "owner",
      source: "default",
      inherited: { value: "owner", source: "default" },
    });
    expect(resolveReplyMode({ kind: "groupTopic", topicId: "gt-follow-all" }, store)).toEqual({
      value: "all",
      source: { kind: "group", groupId: "g-all" },
      inherited: { value: "all", source: { kind: "group", groupId: "g-all" } },
    });
    expect(resolveReplyMode({ kind: "groupTopic", topicId: "gt-override-all" }, store)).toEqual({
      value: "all",
      source: { kind: "groupTopic", topicId: "gt-override-all" },
      inherited: { value: "owner", source: "default" },
    });
    expect(resolveReplyMode({ kind: "groupTopic", topicId: "gt-override-owner" }, store)).toEqual({
      value: "owner",
      source: { kind: "groupTopic", topicId: "gt-override-owner" },
      inherited: { value: "all", source: { kind: "group", groupId: "g-all" } },
    });
    expect(resolveReplyMode({ kind: "groupTopic", topicId: "gt-legacy-override" }, store)).toEqual({
      value: "all",
      source: { kind: "groupTopic", topicId: "gt-legacy-override" },
      inherited: { value: "owner", source: "default" },
    });
    expect(resolveReplyMode({ kind: "groupTopic", topicId: "gt-legacy-same" }, store)).toEqual({
      value: "owner",
      source: "default",
      inherited: { value: "owner", source: "default" },
    });
  });
});
