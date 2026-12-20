import { afterEach, describe, expect, it, vi } from "vitest";
import { realApi } from "../src/api.ts";

afterEach(() => vi.unstubAllGlobals());

describe("上传文件", () => {
  it("读取服务端返回的文件路径，并带上当前助手", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      files: ["/tmp/hob/assistants/hob/files/uploads/u-test.txt"],
      file: { path: "/tmp/hob/assistants/hob/files/uploads/u-test.txt", name: "test.txt" },
    })));
    vi.stubGlobal("fetch", fetch);

    await expect(realApi.upload(new File(["test"], "test.txt"), { assistantId: "hob" })).resolves.toBe("/tmp/hob/assistants/hob/files/uploads/u-test.txt");
    expect(fetch).toHaveBeenCalledWith("/api/uploads?assistantId=hob", expect.objectContaining({ method: "POST" }));
  });

  it("群里的上传带上群 id", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ file: { path: "/tmp/hob/groups/g-home/files/uploads/u-test.txt" } })));
    vi.stubGlobal("fetch", fetch);

    await expect(realApi.upload(new File(["test"], "test.txt"), { groupId: "g-home" })).resolves.toBe("/tmp/hob/groups/g-home/files/uploads/u-test.txt");
    expect(fetch).toHaveBeenCalledWith("/api/uploads?groupId=g-home", expect.objectContaining({ method: "POST" }));
  });

  it("响应没有路径时报告错误", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
    await expect(realApi.upload(new File(["test"], "test.txt"), { assistantId: "hob" })).rejects.toThrow("上传响应缺少文件路径");
  });
});

describe("推送订阅", () => {
  it("订阅后取服务端回的 push 视图（曾经整包当视图用，设置页白屏）", async () => {
    const push = { publicKey: "k", email: "", devices: [{ endpoint: "e", label: "iPhone", createdAt: "2026-11-02T00:00:00Z" }] };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ device: push.devices[0], push }))));
    await expect(realApi.subscribePush({ endpoint: "e", keys: { p256dh: "p", auth: "a" } }, "iPhone")).resolves.toEqual(push);
  });
});

describe("单轮执行过程接口", () => {
  it("群聊请求走 /api/groups/:id/turns/:itemId 并按需带 assistantId", async () => {
    const turn = { assistantId: "server", groupId: "g-home", running: true, startedAt: "2026-11-27T09:00:00Z", toolCount: 2, steps: [] };
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(turn))));
    vi.stubGlobal("fetch", fetch);

    await expect(realApi.turnTranscript("server", "current", { groupId: "g-home" })).resolves.toEqual(turn);
    expect(fetch).toHaveBeenCalledWith("/api/groups/g-home/turns/current?assistantId=server", expect.objectContaining({ credentials: "same-origin" }));

    await expect(realApi.turnTranscript("house", "gh-16", { groupId: "g-home" })).resolves.toEqual(turn);
    expect(fetch).toHaveBeenCalledWith("/api/groups/g-home/turns/gh-16?assistantId=house", expect.objectContaining({ credentials: "same-origin" }));

    await expect(realApi.turnTranscript("hob", "a-3", { topicId: "tp-1" })).resolves.toEqual(turn);
    expect(fetch).toHaveBeenCalledWith("/api/assistants/hob/topics/tp-1/turns/a-3", expect.objectContaining({ credentials: "same-origin" }));

    await realApi.turnTranscript("server", "current", { groupId: "g-home" }, "2026-11-27T09:00:00.000Z");
    expect(fetch).toHaveBeenCalledWith("/api/groups/g-home/turns/current?assistantId=server&since=2026-11-27T09%3A00%3A00.000Z", expect.objectContaining({ credentials: "same-origin" }));
  });
});
