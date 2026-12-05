// 应用图标（票 359）：从哪来（设过的 > 应用自带 > 首字）、应用自带的怎么找（index.html、manifest、根目录的 favicon）、
// 路径不许跑出应用目录、首字取法、start_app 的 icon 参数、用户设的不被助手覆盖、图片由 Hob 自己发。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appIconLetter, appFile, findAppIcon, iconEmoji, iconFromArg, iconUploadExt, ICON_EXTS } from "../src/app-icon.ts";
import { appTools } from "../src/apps-tools.ts";
import { assistantAppIconsDir, assistantAppsPath } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import type { AppRecord } from "../src/apps.ts";
import type { AppIconChoice } from "../../shared/types.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const HOB = "http://127.0.0.1:31877";
let hob: TestHob;
let work: string;

beforeEach(() => {
  hob = makeHob();
  hob.runtime.apps.hobPort = 31877;
  hob.runtime.apps.recordOrigin(new Request(`${HOB}/`, { headers: { host: "127.0.0.1:31877" } }));
  work = mkdtempSync(join(tmpdir(), "hob-app-icon-"));
});

afterEach(async () => {
  await hob.runtime.apps.close();
  hob.close();
  rmSync(work, { recursive: true, force: true });
});

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };
async function run(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = appTools(hob.runtime, "hob", undefined, work).find((item) => item.name === name)!;
  return (await tool.execute("test", args as never, undefined as never, undefined as never, undefined as never)) as ToolResult;
}
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

/** 一个目录里放 index.html 和别的文件（相对路径 → 内容）。 */
function site(id: string, files: Record<string, string>): string {
  const dir = join(work, id);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

async function staticSite(id: string, files: Record<string, string> = { "index.html": "<h1>hi</h1>" }): Promise<AppRecord> {
  const dir = site(id, files);
  const result = await run("start_app", { name: id, summary: "静态网页", dir, web: true });
  expect(result.isError).toBeFalsy();
  return hob.runtime.apps.get(id)!;
}

describe("应用名的第一个字", () => {
  it("中文取第一个字，英文取首字母大写，数字照原样", () => {
    expect(appIconLetter("每日打卡")).toBe("每");
    expect(appIconLetter("ledger")).toBe("L");
    expect(appIconLetter("3 天记账")).toBe("3");
    expect(appIconLetter("  换行开头的名字")).toBe("换");
  });

  it("emoji 开头的整颗取出来（带肤色的、带 ZWJ 的不切一半）", () => {
    expect(appIconLetter("🍅 番茄钟")).toBe("🍅");
    expect(appIconLetter("👍🏽 点赞板")).toBe("👍🏽");
    expect(appIconLetter("🧑‍💻 工作台")).toBe("🧑‍💻");
  });

  it("空名字给一个问号", () => {
    expect(appIconLetter("")).toBe("?");
    expect(appIconLetter("   ")).toBe("?");
  });
});

describe("应用自带的图标", () => {
  it("index.html 里的 apple-touch-icon 排在 icon 前面，相对路径按应用目录算", () => {
    const dir = site("links", {
      "index.html": [
        '<link rel="icon" href="favicon-small.png">',
        '<link rel="apple-touch-icon" sizes="180x180" href="icons/touch.png">',
      ].join("\n"),
      "icons/touch.png": "touch",
      "favicon-small.png": "small",
    });
    expect(findAppIcon(dir)).toBe(join(dir, "icons", "touch.png"));
  });

  it("<link rel=\"icon\"> 里写的是从根算起的路径（/static/icon.svg）也找得到", () => {
    const dir = site("abs", { "index.html": '<link rel="shortcut icon" href="/static/icon.svg">', "static/icon.svg": "<svg/>" });
    expect(findAppIcon(dir)).toBe(join(dir, "static", "icon.svg"));
  });

  it("manifest 里最大的那张（sizes 认不出来时按写的先后取第一张）", () => {
    const dir = site("manifest", {
      "index.html": '<link rel="manifest" href="app.webmanifest">',
      "app.webmanifest": JSON.stringify({ icons: [{ src: "icon-192.png", sizes: "192x192" }, { src: "icon-512.png", sizes: "512x512" }] }),
      "icon-192.png": "192",
      "icon-512.png": "512",
    });
    expect(findAppIcon(dir)).toBe(join(dir, "icon-512.png"));
    writeFileSync(join(dir, "app.webmanifest"), JSON.stringify({ icons: [{ src: "any.svg" }, { src: "icon-512.png", sizes: "512x512" }] }));
    expect(findAppIcon(dir)).toBe(join(dir, "icon-512.png"));
  });

  it("manifest 里的 src 按 manifest 自己的目录算", () => {
    const dir = site("nested", {
      "index.html": '<link rel="manifest" href="static/app.webmanifest">',
      "static/app.webmanifest": JSON.stringify({ icons: [{ src: "icon.png", sizes: "512x512" }] }),
      "static/icon.png": "512",
    });
    expect(findAppIcon(dir)).toBe(join(dir, "static", "icon.png"));
  });

  it("什么声明都没有时找根目录的 apple-touch-icon.png / favicon.png / favicon.svg / favicon.ico", () => {
    const dir = site("root", { "index.html": "<h1>hi</h1>", "favicon.svg": "<svg/>", "favicon.ico": "ico" });
    expect(findAppIcon(dir)).toBe(join(dir, "favicon.svg"));
    writeFileSync(join(dir, "favicon.png"), "png");
    expect(findAppIcon(dir)).toBe(join(dir, "favicon.png"));
    writeFileSync(join(dir, "apple-touch-icon.png"), "touch");
    expect(findAppIcon(dir)).toBe(join(dir, "apple-touch-icon.png"));
  });

  it("跑出应用目录的路径被拒绝，指不到文件时接着找下一个", () => {
    const dir = site("escape", {
      "index.html": '<link rel="apple-touch-icon" href="../outside.png"><link rel="icon" href="../../etc/passwd"><link rel="icon" href="https://example.test/icon.png">',
      "favicon.svg": "<svg/>",
    });
    expect(appFile(dir, "../outside.png")).toBeUndefined();
    expect(appFile(dir, "../../etc/passwd")).toBeUndefined();
    expect(appFile(dir, "https://example.test/icon.png")).toBeUndefined();
    expect(appFile(dir, "/etc/passwd")).toBeUndefined();
    expect(findAppIcon(dir)).toBe(join(dir, "favicon.svg"));
  });
});

describe("图标从哪来（优先顺序）", () => {
  it("设过的 emoji > 应用自带的图片 > 首字", async () => {
    const rec = await staticSite("order", { "index.html": '<link rel="icon" href="icon.png">', "icon.png": "png" });
    const own = hob.runtime.apps.summary(rec).icon!;
    expect(own.kind).toBe("image");
    expect(own).toHaveProperty("url");
    expect((own as { url: string }).url).toMatch(/^\/api\/apps\/order\/icon\?v=/);

    hob.runtime.apps.setIcon(rec, { kind: "emoji", text: "📦", by: "user" });
    expect(hob.runtime.apps.summary(rec).icon).toEqual({ kind: "emoji", text: "📦" });

    hob.runtime.apps.setIcon(rec, undefined);
    expect(hob.runtime.apps.summary(rec).icon).toEqual(own);

    // 没有自带的图标就是首字，底色是负责它的助手的代表色（主助手是橙色）
    const plain = await staticSite("plain", { "index.html": "<h1>hi</h1>" });
    expect(hob.runtime.apps.summary(plain).icon).toEqual({ kind: "letter", text: "P", color: "#ff7a2e" });
  });

  it("设过的图片：助手给的是应用目录里的相对路径，文件没了退回应用自带的或者首字", async () => {
    const rec = await staticSite("shot", { "index.html": "<h1>hi</h1>", "icons/me.png": "me" });
    expect(hob.runtime.apps.summary(rec).icon?.kind).toBe("letter");
    hob.runtime.apps.setIcon(rec, { kind: "image", path: "icons/me.png", by: "assistant" });
    expect(hob.runtime.apps.summary(rec).icon?.kind).toBe("image");
    rmSync(join(rec.dir, "icons/me.png"));
    expect(hob.runtime.apps.summary(rec).icon?.kind).toBe("letter");
  });

  it("带后端（command）的应用不去读它运行时的页面：找不到自带图标就用首字", async () => {
    const dir = site("backend", { "index.html": '<link rel="icon" href="icon.png">', "icon.png": "png" });
    const now = new Date().toISOString();
    hob.runtime.apps.save({
      id: "backend", name: "后台", summary: "", assistantId: "hob", dir, command: "sleep 30", web: true,
      access: "private", running: false, status: "stopped", since: now, autostart: false, createdAt: now,
    });
    expect(hob.runtime.apps.summary(hob.runtime.apps.get("backend")!).icon).toEqual({ kind: "letter", text: "后", color: "#ff7a2e" });
  });

  it("图标地址里的版本跟着文件变：换一张图，地址不一样", async () => {
    const rec = await staticSite("version", { "index.html": "<h1>hi</h1>", "favicon.png": "one" });
    const before = (hob.runtime.apps.summary(rec).icon as { url: string }).url;
    await new Promise((resolve) => setTimeout(resolve, 5));
    writeFileSync(join(rec.dir, "favicon.png"), "another picture");
    const after = (hob.runtime.apps.summary(rec).icon as { url: string }).url;
    expect(after).not.toBe(before);
  });
});

describe("start_app 的 icon 参数", () => {
  it("填 emoji 就用它；不填时用应用自带的图标", async () => {
    const dir = site("withicon", { "index.html": "<h1>hi</h1>" });
    await run("start_app", { name: "withicon", summary: "静态网页", dir, web: true, icon: "🗺️" });
    expect(hob.runtime.apps.get("withicon")!.icon).toEqual({ kind: "emoji", text: "🗺️", by: "assistant" });
  });

  it("填应用目录里图片的相对路径就用那张图；路径跑出目录、文件不存在时直说怎么改", async () => {
    const dir = site("withimg", { "index.html": "<h1>hi</h1>", "assets/icon.png": "png" });
    const bad = await run("start_app", { name: "withimg", summary: "静态网页", dir, web: true, icon: "../secret.png" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("应用目录里没有这张图");
    const missing = await run("start_app", { name: "withimg", summary: "静态网页", dir, web: true, icon: "assets/none.png" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("相对路径");
    const good = await run("start_app", { name: "withimg", summary: "静态网页", dir, web: true, icon: "assets/icon.png" });
    expect(good.isError).toBeFalsy();
    expect(hob.runtime.apps.get("withimg")!.icon).toEqual({ kind: "image", path: "assets/icon.png", by: "assistant" });
  });

  it("用户在界面上设过的图标不会被助手重启应用时覆盖；助手还能改自己设过的", async () => {
    const dir = site("keep", { "index.html": "<h1>hi</h1>" });
    await run("start_app", { name: "keep", summary: "静态网页", dir, web: true, icon: "📚" });
    expect(hob.runtime.apps.get("keep")!.icon).toEqual({ kind: "emoji", text: "📚", by: "assistant" });
    await run("start_app", { app: "keep", name: "keep", summary: "改了写法", dir, web: true, icon: "⏰" });
    expect(hob.runtime.apps.get("keep")!.icon).toEqual({ kind: "emoji", text: "⏰", by: "assistant" });

    const rec = hob.runtime.apps.get("keep")!;
    hob.runtime.apps.setIcon(rec, { kind: "emoji", text: "✅", by: "user" });
    await run("start_app", { app: "keep", name: "keep", summary: "再改一次", dir, web: true, icon: "⏰" });
    expect(hob.runtime.apps.get("keep")!.icon).toEqual({ kind: "emoji", text: "✅", by: "user" });
  });
});

describe("icon 参数的形状", () => {
  it("一个 emoji 最多几个字素；太长的不算图标", () => {
    expect(iconEmoji("📦")).toBe("📦");
    expect(iconEmoji(" 👍🏽 ")).toBe("👍🏽");
    expect(iconEmoji("checkmark")).toBeUndefined();
    expect(iconEmoji("")).toBeUndefined();
  });

  it("图片路径的检查：在目录里的才算，路径规范化成相对路径", () => {
    const dir = site("shape", { "a/b.png": "png", "outside.txt": "x" });
    const ok = iconFromArg(dir, "./a/../a/b.png");
    expect(ok).toEqual({ ok: true, choice: { kind: "image", path: "a/b.png", by: "assistant" } });
    expect(iconFromArg(dir, "../etc/passwd")).toMatchObject({ ok: false });
  });

  it("上传只收图片：mime 认不出来时看文件名", () => {
    expect(iconUploadExt("image/png", "x.png")).toBe("png");
    expect(iconUploadExt("image/svg+xml", "x")).toBe("svg");
    expect(iconUploadExt("application/octet-stream", "x.JPEG")).toBe("jpg");
    expect(iconUploadExt("text/html", "x.html")).toBeUndefined();
    expect(iconUploadExt("image/png", "x.svg")).toBe("png");
  });
});

describe("接口：图片由 Hob 自己发，用户上传的存在应用数据里", () => {
  async function login(): Promise<Headers> {
    const app = createApp(hob.runtime, { home: hob.home });
    const response = await app.request(`${HOB}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    return new Headers({ cookie: response.headers.get("set-cookie")!.split(";")[0]! });
  }

  function form(fields: Record<string, string | File>): FormData {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return body;
  }

  it("设过的图片：地址能取到字节，带缓存头和版本；用默认以后回到应用自带或者首字", async () => {
    const rec = await staticSite("serve", { "index.html": '<link rel="icon" href="icon.png">', "icon.png": "app-own" });
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login();
    let icon = (await (await app.request(`${HOB}/api/apps`, { headers })).json() as { apps: { id: string; icon?: { kind: string; url?: string } }[] }).apps.find((entry) => entry.id === "serve")!.icon!;
    expect(icon.kind).toBe("image");
    const own = await app.request(`${HOB}${icon.url}`, { headers });
    expect(own.status).toBe(200);
    expect(own.headers.get("content-type")).toBe("image/png");
    expect(own.headers.get("cache-control")).toContain("immutable");
    expect(own.headers.get("content-security-policy")).toContain("sandbox");
    expect(await own.text()).toBe("app-own");

    const uploaded = await app.request(`${HOB}/api/apps/serve/icon`, { method: "POST", headers, body: form({ kind: "image", file: new File([new Uint8Array([1, 2, 3])], "shot.jpg", { type: "image/jpeg" }) }) });
    expect(uploaded.status).toBe(200);
    const saved = (await uploaded.json() as { app: { icon: { kind: string; url: string } } }).app.icon;
    expect(saved.kind).toBe("image");
    // 存在应用数据里，不写进应用目录
    const file = join(assistantAppIconsDir(hob.home, "hob"), "serve.jpg");
    expect(statSync(file).size).toBe(3);
    expect(hob.runtime.apps.get("serve")!.icon).toMatchObject({ kind: "image", path: "serve.jpg", upload: true, by: "user" });
    const bytes = await app.request(`${HOB}${saved.url}`, { headers });
    expect([...new Uint8Array(await bytes.arrayBuffer())]).toEqual([1, 2, 3]);

    const reset = await app.request(`${HOB}/api/apps/serve/icon`, { method: "POST", headers, body: form({ kind: "default" }) });
    const after = (await reset.json() as { app: { icon: { kind: string; url: string } } }).app.icon;
    expect(after.url).toBe(icon.url);
    expect(statSync(file, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("emoji 和默认：写进记录并推 app 事件；太长的 emoji、不是图片的文件都回 400", async () => {
    const rec = await staticSite("pick", { "index.html": "<h1>hi</h1>" });
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login();
    const emoji = await app.request(`${HOB}/api/apps/pick/icon`, { method: "POST", headers, body: form({ kind: "emoji", text: "🧾" }) });
    expect(emoji.status).toBe(200);
    expect(hob.runtime.apps.get("pick")!.icon).toEqual({ kind: "emoji", text: "🧾", by: "user" });
    const long = await app.request(`${HOB}/api/apps/pick/icon`, { method: "POST", headers, body: form({ kind: "emoji", text: "not-an-emoji" }) });
    expect(long.status).toBe(400);
    const html = await app.request(`${HOB}/api/apps/pick/icon`, { method: "POST", headers, body: form({ kind: "image", file: new File(["<h1>x</h1>"], "x.html", { type: "text/html" }) }) });
    expect(html.status).toBe(400);
    expect(hob.runtime.apps.get("pick")!.icon).toEqual({ kind: "emoji", text: "🧾", by: "user" });

    const reset = await app.request(`${HOB}/api/apps/pick/icon`, { method: "POST", headers, body: form({ kind: "default" }) });
    expect(reset.status).toBe(200);
    expect(hob.runtime.apps.get("pick")!.icon).toBeUndefined();
    expect(JSON.parse(readFileSync(assistantAppsPath(hob.home, "hob"), "utf8")) as AppRecord[]).not.toContainEqual(expect.objectContaining({ id: "pick", icon: expect.anything() }));
    expect(rec.id).toBe("pick");
  });

  it("没登录取不到图标；记录里的图标是用户设的时候，删掉应用把上传的图一起删", async () => {
    await staticSite("gone", { "index.html": "<h1>hi</h1>" });
    const app = createApp(hob.runtime, { home: hob.home });
    expect((await app.request(`${HOB}/api/apps/gone/icon`)).status).toBe(401);
    const headers = await login();
    await app.request(`${HOB}/api/apps/gone/icon`, { method: "POST", headers, body: form({ kind: "image", file: new File([new Uint8Array([9])], "x.png", { type: "image/png" }) }) });
    const file = join(assistantAppIconsDir(hob.home, "hob"), "gone.png");
    expect(statSync(file).isFile()).toBe(true);
    await app.request(`${HOB}/api/apps/gone`, { method: "DELETE", headers });
    expect(statSync(file, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("换图标时旧扩展名的文件删掉，只留一张", async () => {
    await staticSite("swap", { "index.html": "<h1>hi</h1>" });
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login();
    const dir = assistantAppIconsDir(hob.home, "hob");
    const put = (name: string, type: string, bytes: number[]) => app.request(`${HOB}/api/apps/swap/icon`, { method: "POST", headers, body: form({ kind: "image", file: new File([new Uint8Array(bytes)], name, { type }) }) });
    await put("one.png", "image/png", [1]);
    await put("two.svg", "image/svg+xml", [2]);
    expect(ICON_EXTS.filter((ext) => statSync(join(dir, `swap.${ext}`), { throwIfNoEntry: false })?.isFile())).toEqual(["svg"]);
    expect((hob.runtime.apps.get("swap")!.icon as AppIconChoice & { upload?: true }).upload).toBe(true);
  });
});
