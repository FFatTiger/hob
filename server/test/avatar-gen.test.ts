import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_PIXEL_SERIES, assistantColorOf, characterForFace, getAvatarSeries, type GeneratedAvatarCharacter } from "../../shared/avatar-series.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { Assistant, AvatarGenRun, HobEvent } from "../../shared/types.ts";
import { AvatarGenManager, parseSubjectAnswer } from "../src/avatar-gen.ts";
import { createApp } from "../src/http.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, useLegacySeries, waitFor, type TestHob } from "./helpers.ts";

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

/** 配好假的图像接口的 Hob，和登录过的 app。 */
async function setup(files: string[], options: { image?: "off" } = {}): Promise<{ hob: TestHob; app: ReturnType<typeof createApp>; cookie: string; post: (path: string, body?: unknown) => Promise<Response>; get: (path: string) => Promise<Response>; server: Awaited<ReturnType<typeof fakeImageServer>>; events: HobEvent[]; assistant: Assistant }> {
  const server = await fakeImageServer(files);
  const hob = makeHob();
  if (options.image !== "off") {
    hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: server.base, model: "test-image" });
    writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
  }
  const app = createApp(hob.runtime, { home: hob.home });
  const cookie = await signIn(app);
  const events: HobEvent[] = [];
  hob.runtime.bus.subscribe((event) => events.push(event));
  const assistant = hob.runtime.store.assistants().find((a) => !a.primary)!;
  const post = (path: string, body?: unknown) => app.request(path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const get = (path: string) => app.request(path, { headers: { cookie } });
  return { hob, app, cookie, post, get, server, events, assistant };
}

const faceOf = (assistant: Pick<Assistant, "sprite">) => parseSprite(assistant.sprite)?.face!;

async function settled(hob: TestHob, runId: string): Promise<AvatarGenRun> {
  await waitFor(() => {
    const run = hob.runtime.avatarGen.run(runId);
    return Boolean(run && run.status !== "running");
  }, 20_000);
  return hob.runtime.avatarGen.run(runId)!;
}

describe("头像生成流程", () => {
  it("一次通过：写主体 → 出图（带参考图）→ 规整 → 检查全过，图按头像存；重画换掉旧的那张", async () => {
    const ctx = await setup(["pixel-pass.png", "pixel-pass.png"]);
    const { hob } = ctx;
    const face = faceOf(ctx.assistant);
    let subjectContext: { messages: { content: unknown }[] } | undefined;
    try {
      hob.faux.setResponses([(context) => { subjectContext = context as unknown as typeof subjectContext; return text("蓝企鹅\na blue penguin holding a tiny wrench"); }]);
      const runs = hob.runtime.avatarGen.start("animals-pixel", [face]).runs;
      expect(runs).toHaveLength(1);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(run.face).toBe(face);
      expect(run.subject).toBe("a blue penguin holding a tiny wrench");
      expect(run.shortName).toBe("蓝企鹅");
      // 图按头像存：同一个头像在这一套里只留一张，取图取它
      expect(hob.runtime.avatars.character("animals-pixel", run.id)).toMatchObject({ face, subject: "a blue penguin holding a tiny wrench", character: { name: "蓝企鹅", face } });
      expect(characterForFace(getAvatarSeries("animals-pixel"), face)?.id).toBe(run.id);
      expect(run.attempts).toHaveLength(1);
      expect(run.attempts[0]?.checks?.every((check) => check.ok)).toBe(true);
      expect(run.attempts[0]?.image?.path).toBe(`/api/avatars/animals-pixel/runs/${run.id}-1.png`);
      expect(run.characterId).toBe(run.id);
      // 写主体的提示词：名字和职责用这个头像的助手（几个用顿号连起来）
      const subjectPrompt = String(subjectContext?.messages.at(-1)?.content);
      expect(subjectPrompt).toContain("你在为一套头像系列补一个角色。");
      expect(subjectPrompt).toContain("系列：像素动物。画风：");
      expect(subjectPrompt).toContain("这套里已有的角色：狮子，猫，");
      expect(subjectPrompt).toContain(`要补的助手叫「${ctx.assistant.name}」，职责：${ctx.assistant.duty}。`);
      expect(subjectPrompt).toContain("输出两行，只输出这两行：");
      expect(ctx.server.requests).toHaveLength(1);
      expect(ctx.server.requests[0]?.refs).toBe(1);
      expect(ctx.server.requests[0]?.prompt).toContain("a blue penguin holding a tiny wrench");
      expect(ctx.server.requests[0]?.prompt).toContain("#FF00FF");
      // 图存盘：json + 放大预览，页面能读
      expect(existsSync(join(hob.home, "avatars", "animals-pixel", `${run.id}.json`))).toBe(true);
      const png = await ctx.get(`/api/avatars/animals-pixel/${run.id}.png`);
      expect(png.status).toBe(200);
      expect(png.headers.get("content-type")).toBe("image/png");
      expect((await ctx.get(run.attempts[0]!.image!.path)).status).toBe(200);
      const view = (await (await ctx.get("/api/avatar-gen")).json()) as { generated: GeneratedAvatarCharacter[]; runs: AvatarGenRun[] };
      expect(view.generated.map((entry) => entry.id)).toEqual([run.id]);
      expect(view.runs[0]?.id).toBe(run.id);
      const bootstrap = (await (await ctx.get("/api/bootstrap")).json()) as { avatars: { runs: AvatarGenRun[] } };
      expect(bootstrap.avatars.runs.map((r) => r.id)).toEqual([run.id]);
      const steps = ctx.events.filter((e) => e.type === "avatar-gen" && e.run?.id === run.id).map((e) => (e as { run: AvatarGenRun }).run.step ?? (e as { run: AvatarGenRun }).run.status);
      expect([...new Set(steps)].filter((step) => step !== "running")).toEqual(["subject", "image", "normalize", "check", "done"]);
      expect(steps.at(-1)).toBe("done");
      expect(ctx.events.some((e) => e.type === "avatar-gen" && e.generated?.length === 1)).toBe(true);

      // 同一个头像再画一张：新的替换旧的，取图换到新的
      hob.faux.setResponses([text("苍鹭\na gray heron with a tiny lantern")]);
      const again = hob.runtime.avatarGen.start("animals-pixel", [face]).runs;
      const second = await settled(ctx.hob, again[0]!.id);
      expect(second.status).toBe("done");
      expect(hob.runtime.avatars.list().filter((entry) => entry.seriesId === "animals-pixel").map((entry) => entry.id)).toEqual([second.id]);
      expect(characterForFace(getAvatarSeries("animals-pixel"), face)?.id).toBe(second.id);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("第一次不过（网格太大）、第二次通过：第二次的提示词带着第一次的原因，记两次生成", async () => {
    const ctx = await setup(["pixel-tight-face.png", "pixel-pass.png"]);
    const face = faceOf(ctx.assistant);
    try {
      ctx.hob.faux.setResponses([text("a green frog with a tiny clipboard")]);
      const { runs } = ctx.hob.runtime.avatarGen.start("animals-pixel", [face]);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(run.attempts).toHaveLength(2);
      expect(run.attempts[0]?.error).toContain("超过了 36×36");
      expect(ctx.server.requests[1]!.prompt).toContain("The previous attempt failed these checks");
      expect(ctx.server.requests[1]!.prompt).toContain("超过了 36×36");
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("三次都不过：标为失败、保留最后一次的图和原因，这个头像没有新图", async () => {
    const ctx = await setup(["pixel-tight-face.png", "pixel-tight-face.png", "pixel-tight-face.png"]);
    const face = faceOf(ctx.assistant);
    try {
      ctx.hob.faux.setResponses([text("a green frog with a tiny clipboard")]);
      const { runs } = ctx.hob.runtime.avatarGen.start("animals-pixel", [face]);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("3 次都没通过检查");
      expect(run.attempts).toHaveLength(3);
      expect(ctx.hob.runtime.avatars.list().some((entry) => entry.face === face)).toBe(false);
      // 失败也能重试：新的 run，还是画这个头像
      const legacy = useLegacySeries(ctx.hob, ANIMALS_PIXEL_SERIES);
      const failedLegacy = ctx.hob.runtime.avatarGen.start(legacy, [face]).runs;
      const again = await settled(ctx.hob, failedLegacy[0]!.id);
      const retried = ctx.hob.runtime.avatarGen.retry(again.id);
      expect(retried.error).toBeUndefined();
      expect(retried.run.id).not.toBe(again.id);
      expect(retried.run.face).toBe(face);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("图像生成没配置：不让开始；模型没配也不让开始", async () => {
    const ctx = await setup([], { image: "off" });
    const face = faceOf(ctx.assistant);
    try {
      const response = await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", faces: [face] });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain("图像生成，还没配置");
      const flame = await ctx.post("/api/avatar-gen", { seriesId: "flame", faces: [face] });
      expect(flame.status).toBe(400);
      expect(((await flame.json()) as { error: string }).error).toContain("不能生成头像");
      // 模型没配（名单空了）：写主体做不了
      const settings = ctx.hob.runtime.settings;
      settings.setImage(settings.get().revision, { source: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m" });
      settings.patch(settings.get().revision, { models: { roster: [] } });
      const legacy = useLegacySeries(ctx.hob, ANIMALS_PIXEL_SERIES);
      const noModel = await ctx.post("/api/avatar-gen", { seriesId: legacy, faces: [face] });
      expect(noModel.status).toBe(400);
      expect(((await noModel.json()) as { error: string }).error).toContain("尚未配置模型");
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("写主体的模型返回空：当失败，原因说清没有英文描述，不编默认值冒充，也不出图", async () => {
    const ctx = await setup(["pixel-pass.png"]);
    const face = faceOf(ctx.assistant);
    try {
      ctx.hob.faux.setResponses([text("")]);
      const { runs } = ctx.hob.runtime.avatarGen.start("animals-pixel", [face]);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("没有给出英文描述");
      expect(ctx.server.requests).toHaveLength(0);
      expect(ctx.hob.runtime.avatars.list()).toEqual([]);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("写主体的输出带了多余内容：含中文的那行是短名，另一行是英文描述", async () => {
    const ctx = await setup(["pixel-pass.png"]);
    const face = faceOf(ctx.assistant);
    try {
      ctx.hob.faux.setResponses([text("蓝企鹅\n“a blue penguin holding a tiny wrench。”\n希望有帮助！")]);
      const { runs } = ctx.hob.runtime.avatarGen.start("animals-pixel", [face]);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(run.shortName).toBe("蓝企鹅");
      expect(run.subject).toBe("a blue penguin holding a tiny wrench");
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("前两次都是眼睛动不起来：第 3 次出图前重新写主体，最终图用新主体", async () => {
    const ctx = await setup(["pixel-visor.png", "pixel-visor.png", "pixel-pass.png"]);
    const face = faceOf(ctx.assistant);
    const prompts: string[] = [];
    try {
      ctx.hob.faux.setResponses([
        text("绿蛙\na green frog with a tiny clipboard"),
        (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("蓝蛙\na blue frog with a big round face"); },
      ]);
      const { runs } = ctx.hob.runtime.avatarGen.start("animals-pixel", [face]);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(run.subject).toBe("a blue frog with a big round face");
      expect(run.attempts[2]?.subjectSwitch).toMatchObject({ shortName: "蓝蛙" });
      expect(prompts[0]).toContain("上一个主体是「绿蛙」");
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("其他原因不通过（规整不了）：三次都沿用原主体，不重新写", async () => {
    const ctx = await setup(["pixel-not-pixel.png", "pixel-not-pixel.png", "pixel-not-pixel.png"]);
    const face = faceOf(ctx.assistant);
    try {
      ctx.hob.faux.setResponses([text("a blurry blob without eyes")]);
      const { runs } = ctx.hob.runtime.avatarGen.start("animals-pixel", [face]);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("failed");
      expect(run.attempts).toHaveLength(3);
      expect(run.attempts.every((attempt) => !attempt.subjectSwitch)).toBe(true);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("助手用的是自画头像：写主体的提示词多一句「它原来的头像上画的是：…」", async () => {
    const ctx = await setup(["pixel-pass.png"]);
    const assistant = ctx.assistant;
    let subjectPrompt = "";
    try {
      const face = ctx.hob.runtime.faces.create({
        name: "雨伞",
        flame: { art: ["................", ".....kkkk.......", "....kwwwwk......", "....kwwwwk......", ".....kkkk......."], pal: { w: "#ffffff" }, dx: 2 },
        createdBy: assistant.id,
      });
      // 头像是自己做的：手上那件东西照像素说
      subjectPrompt = "";
      ctx.hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { subjectPrompt = String(context.messages.at(-1)?.content); return text("白伞\na white umbrella ghost"); }]);
      const { runs } = ctx.hob.runtime.avatarGen.start(useLegacySeries(ctx.hob, ANIMALS_PIXEL_SERIES), [face.id]);
      await settled(ctx.hob, runs[0]!.id);
      expect(subjectPrompt).toContain("它原来的头像上画的是：");
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("图片系列：去背景缩进 256×256 的圆存成 webp，src 指向它", async () => {
    const ctx = await setup(["image-flat-raw.png"]);
    const face = faceOf(ctx.assistant);
    try {
      ctx.hob.faux.setResponses([text("橙怪\na round orange monster with a tiny crown")]);
      const legacy = useLegacySeries(ctx.hob, getAvatarSeries("animals-flat"));
      const { runs } = ctx.hob.runtime.avatarGen.start(legacy, [face]);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(existsSync(join(ctx.hob.home, "avatars", legacy.replace("/", "__"), `${run.id}.webp`))).toBe(true);
      expect(ctx.hob.runtime.avatars.character(legacy, run.id)?.character).toMatchObject({ id: run.id, face, src: `/api/avatars/${legacy}/${run.id}.webp` });
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("几个头像并发上限 2；正在画的不重复开；重启后还在跑的标为中断", async () => {
    const ctx = await setup(["pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png"]);
    const { hob } = ctx;
    try {
      const team = hob.runtime.store.assistants().filter((a) => !a.primary).slice(0, 3);
      hob.faux.setResponses(team.map((a, i) => text(`animal number ${i} with a small badge for ${a.id}`)));
      const faces = team.map(faceOf);
      const { runs } = hob.runtime.avatarGen.start("animals-pixel", faces);
      expect(runs).toHaveLength(3);
      const again = hob.runtime.avatarGen.start("animals-pixel", [faces[0]!]);
      expect(again.runs).toHaveLength(0);
      for (const run of runs) await settled(ctx.hob, run.id);
      expect(runs.every((run) => hob.runtime.avatarGen.run(run.id)!.status === "done")).toBe(true);
      expect(ctx.server.maxInFlight()).toBeLessThanOrEqual(2);

      const interrupted: AvatarGenRun = { id: "gen-zzz000", seriesId: "animals-pixel", face: faces[0]!, assistantId: team[0]!.id, assistantName: team[0]!.name, status: "running", step: "image", attempts: [], startedAt: new Date().toISOString() };
      hob.runtime.avatars.saveRun(interrupted);
      const manager = new AvatarGenManager(hob.runtime);
      expect(manager.recover().map((run) => [run.id, run.status])).toEqual([["gen-zzz000", "failed"]]);
      expect(manager.run("gen-zzz000")!.error).toContain("Hob 重启");
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });
});

describe("颜色", () => {
  it("生成出来的像素图默认色跟着用这个头像的助手", () => {
    expect(assistantColorOf("hob", "blue")).toBe("orange");
    expect(assistantColorOf("page:teal", "blue")).toBe("teal");
    expect(assistantColorOf("f-abc123", "blue")).toBe("orange");
  });
});

describe("写主体回答的解析", () => {
  it("含中文的那行是短名，另一行是英文描述；前后顺序、行首标签、引号和句号都不影响", () => {
    expect(parseSubjectAnswer("蓝企鹅\nA blue penguin holding a tiny wrench")).toEqual({ ok: true, shortName: "蓝企鹅", subject: "A blue penguin holding a tiny wrench" });
    expect(parseSubjectAnswer("A blue penguin.\n“蓝企鹅”")).toEqual({ ok: true, shortName: "蓝企鹅", subject: "A blue penguin" });
    expect(parseSubjectAnswer("第一行：短名字太长了超过六个字的名字\n第二行：“A tiny fox.”\n\n希望有帮助！")).toEqual({ ok: true, shortName: "短名字太长了", subject: "A tiny fox" });
  });
  it("没有英文描述算失败并说清原因；只缺中文短名时短名退回英文描述；英文超长截到 25 个词", () => {
    expect(parseSubjectAnswer("蓝企鹅")).toMatchObject({ ok: false });
    expect(parseSubjectAnswer("")).toMatchObject({ ok: false });
    expect(parseSubjectAnswer("   ")).toMatchObject({ ok: false });
    expect(parseSubjectAnswer("a sleepy cat with a tiny pillow")).toEqual({ ok: true, shortName: "a sleepy cat with a tiny pillow", subject: "a sleepy cat with a tiny pillow" });
    const long = parseSubjectAnswer(Array.from({ length: 40 }, (_, i) => `word${i}`).join(" "));
    expect(long.ok && long.subject.split(" ").length).toBe(25);
  });
});

describe("像素动物的基础数据没动", () => {
  it("16 个职责位的图都在，face 一一对应", () => {
    expect(ANIMALS_PIXEL_SERIES.characters).toHaveLength(16);
    expect(ANIMALS_PIXEL_SERIES.characters.every((character) => Boolean(character.face))).toBe(true);
    expect(characterForFace(ANIMALS_PIXEL_SERIES, "page")?.id).toBe("cat");
  });
});
