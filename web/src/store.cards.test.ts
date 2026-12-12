import { describe, expect, it } from "vitest";
import type { CardRecord } from "../../shared/types.ts";
import { mergeCardList, mergeCardRecord } from "./card-merge.ts";

const makeCard = (patch: Partial<CardRecord> = {}): CardRecord => ({
  id: "c-1",
  owner: { type: "assistant", assistantId: "hob" },
  card: { schema: "2.0", header: { title: "测试卡" }, body: { elements: [] } },
  status: "open",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...patch,
});

describe("425 卡片版本号统一合并", () => {
  it("丢弃旧版本号，保留新版本号", () => {
    const v3 = makeCard({ version: 3, values: { a: "新" }, updatedAt: "2026-01-01T00:00:03.000Z" });
    const v2 = makeCard({ version: 2, values: { a: "旧" }, updatedAt: "2026-01-01T00:00:02.000Z" });
    expect(mergeCardRecord(v3, v2)).toBe(v3);
    expect(mergeCardRecord(v2, v3)).toBe(v3);
  });

  it("助手卡的 done 单向生效，即使收到版本号更高的 open 也绝不退回可编辑", () => {
    const doneV2 = makeCard({ version: 2, status: "done", result: { action: { tag: "button" }, buttonText: "确认" } });
    const openV5 = makeCard({ version: 5, status: "open", values: { a: "旧" } });
    expect(mergeCardRecord(doneV2, openV5)).toBe(doneV2);
  });

  it("分页列表合并同样拒绝旧版本和旧状态回退", () => {
    const base = { "c-1": makeCard({ version: 4, status: "done" }) };
    const stalePage = [makeCard({ version: 1, status: "open" }), makeCard({ id: "c-2", version: 1 })];
    const merged = mergeCardList(base, stalePage);
    expect(merged["c-1"]?.status).toBe("done");
    expect(merged["c-1"]?.version).toBe(4);
    expect(merged["c-2"]?.id).toBe("c-2");
  });
});
