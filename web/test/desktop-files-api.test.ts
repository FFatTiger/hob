import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, realApi } from "../src/api.ts";
import { createMock } from "../src/mock.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("云桌面屏幕文件前端 API（realApi）", () => {
  it("desktopScreenFiles 正确拼接路径与查询参数并透传 AbortSignal", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        root: "/data/files/sc-demo01",
        dir: "downloads",
        entries: [],
        truncated: false,
        totalBytes: 0,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const res = await realApi.desktopScreenFiles("sc-demo01", {
      dir: "downloads",
      prefix: "release",
      recursive: true,
      limit: 50,
      signal: controller.signal,
    });
    expect(res.root).toBe("/data/files/sc-demo01");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/desktop/screens/sc-demo01/files?dir=downloads&prefix=release&recursive=1&limit=50");
    expect(init.signal).toBe(controller.signal);
    expect(init.credentials).toBe("same-origin");
  });

  it("uploadDesktopScreenFile 以单文件 raw 字节流上传，避免 FormData 整批缓冲，并透传 413/507 错误", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        text: async () => JSON.stringify({
          path: "inbox/contract-draft.docx",
          desktopPath: "/data/files/hob/inbox/contract-draft.docx",
          name: "contract-draft.docx",
          size: 12,
          sha256: "abc",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        text: async () => JSON.stringify({
          path: "inbox/季度 汇报.bin",
          desktopPath: "/data/files/hob/inbox/季度 汇报.bin",
          name: "季度 汇报.bin",
          size: 4,
          sha256: "def",
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 413,
        statusText: "Payload Too Large",
        json: async () => ({ error: "文件过大，超过单文件上限。", code: "file_too_large" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const file = new File(["hello world!"], "contract-draft.docx", { type: "application/pdf" });
    const uploaded = await realApi.uploadDesktopScreenFile("hob", file, { dir: "inbox", conflict: "rename" });
    expect(uploaded.desktopPath).toBe("/data/files/hob/inbox/contract-draft.docx");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/desktop/screens/hob/files/upload?filename=contract-draft.docx&dir=inbox&conflict=rename");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(file);
    expect(init.body).not.toBeInstanceOf(FormData);
    expect(init.headers["content-type"]).toBe("application/pdf");

    // 即使文件 MIME 声称 multipart/form-data 或为空，也强制走 octet-stream raw 流路径
    const weirdMimeFile = new File(["data"], "季度 汇报.bin", { type: "multipart/form-data; boundary=x" });
    await realApi.uploadDesktopScreenFile("hob", weirdMimeFile);
    const [url2, init2] = fetchMock.mock.calls[1]!;
    expect(url2).toBe("/api/desktop/screens/hob/files/upload?filename=%E5%AD%A3%E5%BA%A6+%E6%B1%87%E6%8A%A5.bin");
    expect(init2.body).toBe(weirdMimeFile);
    expect(init2.headers["content-type"]).toBe("application/octet-stream");

    await expect(realApi.uploadDesktopScreenFile("hob", file)).rejects.toMatchObject({
      name: "Error",
      status: 413,
      message: "文件过大，超过单文件上限。",
    });
  });

  it("desktopScreenFileDownloadUrl 与 deleteDesktopScreenFile 正确编码屏幕 ID 与中文/空格路径", async () => {
    expect(realApi.desktopScreenFileDownloadUrl("sc-demo01", "downloads/季度 报告.pdf")).toBe(
      "/api/desktop/screens/sc-demo01/files/download?path=downloads%2F%E5%AD%A3%E5%BA%A6%20%E6%8A%A5%E5%91%8A.pdf",
    );

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ deleted: true }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await realApi.deleteDesktopScreenFile("sc-demo01", "inbox/季度 报告.pdf");
    expect(result).toEqual({ deleted: true });
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "/api/desktop/screens/sc-demo01/files?path=inbox%2F%E5%AD%A3%E5%BA%A6%20%E6%8A%A5%E5%91%8A.pdf",
    );
    expect(fetchMock.mock.calls[0]![1].method).toBe("DELETE");
  });
});

describe("云桌面屏幕文件演示后端（mockApi）", () => {
  it("支持按目录列出、冲突重命名上传、下载链接生成与删除保护", async () => {
    vi.stubGlobal("location", new URL("http://127.0.0.1/?mock=1&mock_desktop=multi"));
    const api = createMock();

    const screens = await api.desktopScreens();
    expect(screens.capabilities).toContain("screen-files");

    const all = await api.desktopScreenFiles("sc-demo01");
    expect(all.root).toBe("/data/files/sc-demo01");
    expect(all.entries.some((e) => e.path === "downloads/release-notes.pdf")).toBe(true);
    expect(all.entries.some((e) => e.path === "inbox/contract-draft.docx")).toBe(true);
    expect(all.entries.some((e) => e.incomplete === true)).toBe(true);

    const onlyInbox = await api.desktopScreenFiles("sc-demo01", { dir: "inbox" });
    expect(onlyInbox.entries.every((e) => e.path.startsWith("inbox/"))).toBe(true);

    // 同名冲突自动改名 contract-draft-2.docx
    const dup = new File(["draft v2"], "contract-draft.docx", { type: "application/octet-stream" });
    const up = await api.uploadDesktopScreenFile("sc-demo01", dup);
    expect(up.name).toBe("contract-draft-2.docx");
    expect(up.desktopPath).toBe("/data/files/sc-demo01/inbox/contract-draft-2.docx");

    // fail 冲突模式拒绝覆盖
    await expect(api.uploadDesktopScreenFile("sc-demo01", dup, { conflict: "fail" })).rejects.toBeInstanceOf(ApiError);

    // 下载链接可用
    const dlUrl = api.desktopScreenFileDownloadUrl("sc-demo01", "downloads/release-notes.pdf");
    expect(dlUrl.length).toBeGreaterThan(0);

    // 禁止删除顶层目录
    await expect(api.deleteDesktopScreenFile("sc-demo01", "inbox")).rejects.toMatchObject({ status: 400 });
    await expect(api.deleteDesktopScreenFile("sc-demo01", "downloads")).rejects.toMatchObject({ status: 400 });

    // 删除新上传文件
    const del = await api.deleteDesktopScreenFile("sc-demo01", up.path);
    expect(del).toEqual({ deleted: true });
    const afterDel = await api.desktopScreenFiles("sc-demo01", { dir: "inbox" });
    expect(afterDel.entries.some((e) => e.path === up.path)).toBe(false);
  });

  it("默认单屏场景不注入 screen-files 能力，保持旧行为零变动", async () => {
    vi.stubGlobal("location", new URL("http://127.0.0.1/?mock=1&desktop=ready"));
    const api = createMock();
    const screens = await api.desktopScreens();
    expect(screens.capabilities).not.toContain("screen-files");
  });
});
