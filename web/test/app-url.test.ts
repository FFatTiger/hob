// 应用地址的显示和能不能嵌（票 328）：地址从 app.url 来，嵌不嵌看注册域。
import { describe, expect, it } from "vitest";
import type { AppSummary } from "../../shared/types.ts";
import { appAddress, canEmbed, sameSite } from "../src/app-url.ts";

const app = (url?: string): AppSummary => ({ id: "daka", name: "打卡", summary: "", assistantId: "hob", status: "running", since: "2026-01-01T00:00:00.000Z", web: { access: "private" }, ...(url ? { url } : {}) });

describe("应用地址", () => {
  it("去掉协议和结尾的斜杠，算不出来时没有", () => {
    expect(appAddress(app("https://hob.example.com:30149/daka/"))).toBe("hob.example.com:30149/daka");
    expect(appAddress(app())).toBeNull();
  });

  it("注册域取主机名最后两段；路径和端口不影响", () => {
    expect(sameSite("https://daka.apps.example.com/", "https://hob.example.com")).toBe(true);
    expect(sameSite("http://127.0.0.1:30149/daka/", "http://127.0.0.1:30148")).toBe(true);
    expect(sameSite("https://apps.example.com/daka/", "https://hob.other.net")).toBe(false);
  });

  it("不同站时不嵌（跨站 iframe 里的 cookie 会被拦），同一个站才嵌", () => {
    expect(canEmbed(app("https://apps.example.com/daka/"), "https://hob.example.com")).toBe(true);
    expect(canEmbed(app("https://far.other.net/"), "https://hob.example.com")).toBe(false);
    expect(canEmbed(app(), "https://hob.example.com")).toBe(false);
  });
});
