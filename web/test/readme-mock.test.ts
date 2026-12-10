import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import { characterForFace, getAvatarSeries, type PixelAvatarCharacter } from "../../shared/avatar-series.ts";
import { parseSprite } from "../../shared/sprites.ts";
import { createMock } from "../src/mock.ts";

describe("README 演示场景", () => {
  it("头像场景：首页上每个助手的头像都在同一套像素动物里，不再混着旧形象", async () => {
    const api = createMock("avatar-pixel");
    const bootstrap = await api.bootstrap();
    const series = getAvatarSeries(bootstrap.settings.settings.general.avatarSeries);
    expect(series.id).toBe("animals-pixel");
    // 群的头像拼的是成员的头像，成员都在这一套里，群自然也在一套里
    const missing = bootstrap.assistants.filter((assistant) => !characterForFace(series, parseSprite(assistant.sprite)?.face));
    expect(missing.map((assistant) => assistant.name)).toEqual([]);
  });

  it("全家福场景：描述、画风和画出来的四个角色是同一套东西", async () => {
    const api = createMock("cast-lineup");
    const avatars = (await api.bootstrap()).avatars!;
    const series = avatars.series.find((entry) => entry.id === "user-cast302")!;
    // 描述写的是住在旧收音机里的小机器人，画风就得是像素，画出来的也得是像素网格（不是贴图的动物）
    expect(series.design?.description).toContain("机器人");
    expect(series.kind).toBe("pixel");
    const drawn = avatars.generated.filter((entry) => entry.seriesId === series.id);
    expect(drawn).toHaveLength(4);
    for (const entry of drawn) expect((entry.character as PixelAvatarCharacter).art.length).toBeGreaterThan(0);
  });

  it("电脑对话中的任务、页面和确认卡引用有效数据", async () => {
    const api = createMock("readme-chat");
    const conversation = await api.items("hob");
    expect(conversation.jobs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "readme-job", status: "done" }),
      expect.objectContaining({ id: "readme-active", status: "running" }),
    ]));
    expect(conversation.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "file", path: "/mock/readme-page.html" }),
      expect.objectContaining({ kind: "question", approvalId: "readme-chat-approval" }),
    ]));
    expect(conversation.approvals).toContainEqual(expect.objectContaining({ id: "readme-chat-approval", source: "router" }));
    expect(api.fileUrl("/mock/readme-page.html")).toBe("/mock/readme-page.html");
    expect(readFileSync(new URL("../public/mock/readme-page.html", import.meta.url), "utf8")).toContain("团队资料整理方案");
  });

  it("浮层卡片使用真实的演示条目和引用", async () => {
    const api = createMock("readme-cards");
    const conversation = await api.items("hob");
    expect(conversation.items.map((item) => item.kind)).toEqual(["image", "delegation", "draft", "note"]);
    expect(conversation.items).toContainEqual(expect.objectContaining({ kind: "image", status: "done", path: "/mock/readme-cover.svg" }));
    expect(conversation.delegations).toContainEqual(expect.objectContaining({ id: "readme-delegation", to: "page" }));
    expect(conversation.drafts).toContainEqual(expect.objectContaining({ id: "d-bird", status: "pending" }));
  });

  it("详细场景保留知识库资料、页面预览和桌面截图", async () => {
    const api = createMock("readme-knowledge");
    const { entries, collections } = await api.knowledge({ collection: "kc-1" });
    expect(entries).toHaveLength(5);
    expect(new Set(entries.map((entry) => entry.description)).size).toBe(entries.length);
    expect(entries.every((entry) => entry.index?.state === "ready")).toBe(true);
    expect(collections[0]).toMatchObject({ count: 5, indexed: 5 });
    const page = entries.find((entry) => entry.kind === "html")!;
    expect(api.fileUrl(page.path)).toBe("/mock/readme-page.html");
    const desktop = await createMock("readme-desktop").items("hob");
    expect(desktop.items).toContainEqual(expect.objectContaining({ kind: "job", jobId: "readme-desk-job" }));
    expect(desktop.jobs).toContainEqual(expect.objectContaining({ id: "readme-desk-job", status: "running" }));
    const appsApi = createMock("readme-apps");
    const apps = await appsApi.items("hob");
    expect(apps.items.at(-1)).toMatchObject({ kind: "app", appId: "daka" });
    expect((await appsApi.apps()).apps).toContainEqual(expect.objectContaining({ id: "daka", name: "每日打卡", status: "running" }));
  });

  it("主助手场景：发一句后回一句并出任务卡，右栏过程一行行出来，做完结果回到对话", async () => {
    vi.useFakeTimers();
    try {
      for (const [locale, reply, result] of [["zh", /任务/, /核完了/], ["en", /job/, /Done\./]] as const) {
        setLocale(locale);
        const api = createMock("readme-assistant");
        expect((await api.items("hob")).items).toEqual([]);
        await api.sendMessage("hob", { text: "核对报销单" });
        await vi.advanceTimersByTimeAsync(700);
        let conversation = await api.items("hob");
        expect(conversation.items.map((item) => item.kind)).toEqual(["user", "assistant", "job"]);
        expect(conversation.jobs).toContainEqual(expect.objectContaining({ id: "readme-play-job", status: "running", activity: [] }));
        await vi.advanceTimersByTimeAsync(600);
        conversation = await api.items("hob");
        expect(conversation.jobs.find((job) => job.id === "readme-play-job")?.activity).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(520 * 5);
        conversation = await api.items("hob");
        expect(conversation.jobs.find((job) => job.id === "readme-play-job")?.activity).toHaveLength(6);
        await vi.advanceTimersByTimeAsync(600);
        conversation = await api.items("hob");
        expect(conversation.jobs).toContainEqual(expect.objectContaining({ id: "readme-play-job", status: "done" }));
        await vi.advanceTimersByTimeAsync(600);
        conversation = await api.items("hob");
        expect(conversation.jobs).toContainEqual(expect.objectContaining({ id: "readme-play-job", status: "done" }));
        expect(conversation.items.at(-2)).toMatchObject({ kind: "assistant", text: expect.stringMatching(result) });
        expect(conversation.items.at(-1)).toMatchObject({ kind: "file", name: locale === "en" ? "expense-summary.md" : "报销汇总.md" });
        expect(conversation.items[1]).toMatchObject({ kind: "assistant", text: expect.stringMatching(reply) });
      }
    } finally {
      vi.useRealTimers();
      setLocale("zh");
    }
  });

  it("写作的周报任务与对话、确认卡一致", async () => {
    const api = createMock("readme-profile");
    const jobs = await api.jobs({ assistantId: "page" });
    expect(jobs.jobs).toContainEqual(expect.objectContaining({ id: "readme-weekly", title: "整理本周周报", status: "done" }));
    const conversation = await api.items("page");
    expect(conversation.items).toContainEqual(expect.objectContaining({ kind: "job", jobId: "readme-weekly" }));
    expect(conversation.approvals).toContainEqual(expect.objectContaining({ id: "readme-approval", source: "router", status: "pending" }));
  });

  it("交互卡片与升级版提问卡场景在中英文下引用完整且支持双语", async () => {
    for (const locale of ["zh", "en"] as const) {
      setLocale(locale);
      const api = createMock("readme-interactive-cards");
      const conversation = await api.items("hob");
      expect(conversation.items.map((item) => item.kind)).toEqual(["user", "card", "question"]);
      expect(conversation.cards).toContainEqual(expect.objectContaining({ id: "readme-card-dns", status: "open" }));
      const approval = conversation.approvals.find((item) => item.id === "readme-ask-release");
      expect(approval?.questions).toHaveLength(3);
      expect(approval?.questions?.map((q) => q.input ?? "choice")).toEqual(["choice", "text", "date"]);
      if (locale === "en") {
        expect(approval?.title).toMatch(/^[A-Za-z0-9 ,.&'-]+$/);
      }
    }
    setLocale("zh");
  });

  it("演示里答完提问卡，助手接着回一句", async () => {
    vi.useFakeTimers();
    try {
      for (const [locale, reply] of [["zh", /灰度/], ["en", /canary/]] as const) {
        setLocale(locale);
        const api = createMock("readme-interactive-cards");
        await api.answerApproval("readme-ask-release", { answers: [{ key: "A" }, { text: "v2.1 homepage refresh" }, { text: "2026-11-25" }] });
        await vi.advanceTimersByTimeAsync(700);
        const conversation = await api.items("hob");
        expect(conversation.approvals).toContainEqual(expect.objectContaining({ id: "readme-ask-release", status: "answered" }));
        expect(conversation.items.at(-1)).toMatchObject({ kind: "assistant", text: expect.stringMatching(reply) });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("插件市场场景包含工具插件与供应商插件并支持双语", async () => {
    for (const locale of ["zh", "en"] as const) {
      setLocale(locale);
      const api = createMock("readme-plugins");
      const [installed, catalog] = await Promise.all([api.plugins(), api.pluginCatalog()]);
      expect(catalog.plugins).toHaveLength(9);
      expect(catalog.plugins.map((p) => p.id)).toEqual(expect.arrayContaining(["github", "cloudflare", "gmail", "bitwarden", "copilot", "chatgpt", "zcode", "agy-cli"]));
      expect(installed.plugins.map((p) => p.plugin.id)).toEqual(["github", "cloudflare", "gmail", "bitwarden", "copilot"]);
      if (locale === "en") {
        expect(catalog.plugins.find((p) => p.id === "chatgpt")?.manifest.displayName).toBe("ChatGPT");
      }
    }
    setLocale("zh");
  });

  it("所有 README 场景中群成员、发言人与任务引用的助手都存在于 assistants 列表", async () => {
    const scenes = [
      "readme-assistant",
      "readme-desktop",
      "readme-apps",
      "readme-interactive-cards",
      "readme-group-now",
      "readme-mobile-list",
      "readme-mobile-chat",
      "readme-mobile-todos",
      "readme-plugins",
      "readme-chat",
      "readme-cards",
      "readme-knowledge",
      "readme-profile",
      "s1",
      "avatar-pixel",
    ] as const;
    for (const scene of scenes) {
      const api = createMock(scene);
      const [bootstrap, groups] = await Promise.all([api.bootstrap(), api.groups()]);
      const ids = new Set(bootstrap.assistants.map((a) => a.id));
      for (const g of groups) {
        expect(ids.has(g.ownerId), `${scene}: group ${g.id} owner ${g.ownerId}`).toBe(true);
        for (const member of g.members) {
          expect(ids.has(member), `${scene}: group ${g.id} member ${member}`).toBe(true);
        }
        if (g.last?.speaker && g.last.speaker !== "user" && g.last.speaker !== "system") {
          expect(ids.has(g.last.speaker), `${scene}: group ${g.id} speaker ${g.last.speaker}`).toBe(true);
        }
      }
      for (const j of bootstrap.jobs) {
        expect(ids.has(j.assistantId), `${scene}: job ${j.id} assistant ${j.assistantId}`).toBe(true);
      }
    }
  });
});
