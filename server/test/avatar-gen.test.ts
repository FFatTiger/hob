import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assistantColorOf, getAvatarSeries, seriesMappings, type GeneratedAvatarCharacter } from "../../shared/avatar-series.ts";
import type { Assistant, AvatarGenRun, HobEvent } from "../../shared/types.ts";
import { customSprite } from "../../shared/sprites.ts";
import { AvatarGenManager } from "../src/avatar-gen.ts";
import { createApp } from "../src/http.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";

const fixtures = join(import.meta.dirname, "fixtures", "avatar-gen");

/** 假的 OpenAI 兼容图像接口：按请求顺序返回事先准备的图，记下每次的提示词和参考图数量。 */
function fakeImageServer(files: string[]) {
  const requests: { prompt: string; refs: number; at: number }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const body = Buffer.concat(chunks).toString("utf8");
      const prompt = /name="prompt"\r\n\r\n([\s\S]*?)\r\n--/.exec(body)?.[1] ?? (JSON.parse(body).prompt as string);
      const refs = (body.match(/name="image(?:\[\])?"/g) ?? []).length;
      requests.push({ prompt, refs, at: Date.now() });
      const file = files[requests.length - 1];
      setTimeout(() => {
        inFlight--;
        if (!file) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "no more fixtures" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: readFileSync(join(fixtures, file)).toString("base64") }] }));
      }, 30);
    });
  });
  return new Promise<{ base: string; requests: typeof requests; maxInFlight: () => number; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ base: `http://127.0.0.1:${port}`, requests, maxInFlight: () => maxInFlight, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}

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

async function settled(hob: TestHob, runId: string): Promise<AvatarGenRun> {
  await waitFor(() => {
    const run = hob.runtime.avatarGen.run(runId);
    return Boolean(run && run.status !== "running");
  }, 20_000);
  return hob.runtime.avatarGen.run(runId)!;
}

describe("头像生成流程", () => {
  it("一次通过：写主体 → 出图（带参考图）→ 规整 → 检查全过，角色存盘；「用这个」记成这个助手的选择", async () => {
    const ctx = await setup(["pixel-pass.png"]);
    const { hob } = ctx;
    let subjectContext: { messages: { content: unknown }[] } | undefined;
    try {
      hob.faux.setResponses([(context) => { subjectContext = context as unknown as typeof subjectContext; return text("a blue penguin holding a tiny wrench"); }]);
      const started = await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: [ctx.assistant.id] });
      expect(started.status).toBe(200);
      const { runs } = (await started.json()) as { runs: AvatarGenRun[] };
      expect(runs).toHaveLength(1);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(run.subject).toBe("a blue penguin holding a tiny wrench");
      expect(run.attempts).toHaveLength(1);
      expect(run.attempts[0]?.checks?.every((check) => check.ok)).toBe(true);
      expect(run.attempts[0]?.image?.path).toBe(`/api/avatars/animals-pixel/runs/${run.id}-1.png`);
      expect(run.characterId).toBe(run.id);
      // 写主体的提示词是票里的原文，系列名、画风、已有角色、助手名和职责都填进去了
      const subjectPrompt = String(subjectContext?.messages.at(-1)?.content);
      expect(subjectPrompt).toContain("你在为一套头像系列补一个角色。");
      expect(subjectPrompt).toContain("系列：像素动物。画风：");
      expect(subjectPrompt).toContain("这套里已有的角色：狮子，猫，");
      expect(subjectPrompt).toContain(`要补的助手叫「${ctx.assistant.name}」，职责：${ctx.assistant.duty}。`);
      expect(subjectPrompt).toContain("不超过 25 个词。只输出这句话。");
      expect(subjectPrompt).not.toContain("它原来的头像上画的是");
      // 出图：提示词填进了主体，带了 3 个参考角色
      expect(ctx.server.requests).toHaveLength(1);
      expect(ctx.server.requests[0]?.refs).toBe(3);
      expect(ctx.server.requests[0]?.prompt).toContain("a blue penguin holding a tiny wrench");
      expect(ctx.server.requests[0]?.prompt).toContain("#FF00FF");
      // 角色存盘：json + 放大预览，页面能读
      expect(existsSync(join(hob.home, "avatars", "animals-pixel", `${run.id}.json`))).toBe(true);
      const png = await ctx.get(`/api/avatars/animals-pixel/${run.id}.png`);
      expect(png.status).toBe(200);
      expect(png.headers.get("content-type")).toBe("image/png");
      expect((await ctx.get(run.attempts[0]!.image!.path)).status).toBe(200);
      const view = (await (await ctx.get("/api/avatar-gen")).json()) as { generated: GeneratedAvatarCharacter[]; runs: AvatarGenRun[] };
      expect(view.generated.map((entry) => entry.id)).toEqual([run.id]);
      expect(view.runs[0]?.id).toBe(run.id);
      // bootstrap 也带着：刷新后能接着看
      const bootstrap = (await (await ctx.get("/api/bootstrap")).json()) as { avatars: { runs: AvatarGenRun[] } };
      expect(bootstrap.avatars.runs.map((r) => r.id)).toEqual([run.id]);
      // 事件按步骤推了：写主体、出图、规整、检查、完成（同一阶段的几次更新并成一步看）
      const steps = ctx.events.filter((e) => e.type === "avatar-gen" && e.run?.id === run.id).map((e) => (e as { run: AvatarGenRun }).run.step ?? (e as { run: AvatarGenRun }).run.status);
      expect([...new Set(steps)].filter((step) => step !== "running")).toEqual(["subject", "image", "normalize", "check", "done"]);
      expect(steps.at(-1)).toBe("done");
      expect(ctx.events.some((e) => e.type === "avatar-gen" && e.generated?.length === 1)).toBe(true);

      // 用这个：记成这个助手在这个系列里的选择，映射变成「生成的」
      const accepted = await ctx.post(`/api/avatar-gen/${run.id}/accept`);
      expect(accepted.status).toBe(200);
      expect(hob.runtime.store.assistant(ctx.assistant.id)!.avatarPicks).toEqual({ "animals-pixel": run.id });
      const mapping = seriesMappings(getAvatarSeries("animals-pixel"), hob.runtime.store.assistants()).find((m) => m.assistantId === ctx.assistant.id);
      expect(mapping).toMatchObject({ characterId: run.id, kind: "generated" });
      expect(ctx.events.some((e) => e.type === "assistant")).toBe(true);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("第一次不过（网格太大）、第二次通过：第二次的提示词带着第一次的原因，记两次生成", async () => {
    const ctx = await setup(["pixel-tight-face.png", "pixel-pass.png"]);
    try {
      ctx.hob.faux.setResponses([text("a green frog with a tiny clipboard")]);
      const { runs } = (await (await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: [ctx.assistant.id] })).json()) as { runs: AvatarGenRun[] };
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(run.attempts).toHaveLength(2);
      expect(run.attempts[0]?.error).toContain("超过了 36×36");
      expect(run.attempts[0]?.checks?.[0]?.ok).toBe(false);
      expect(run.attempts[1]?.checks?.every((check) => check.ok)).toBe(true);
      expect(ctx.server.requests).toHaveLength(2);
      expect(ctx.server.requests[1]?.prompt).toContain("The previous attempt failed these checks");
      expect(ctx.server.requests[1]?.prompt).toContain("超过了 36×36");
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("三次都不过：标为失败、保留最后一次的图和原因，助手回到按职责分配，没有生成角色", async () => {
    const ctx = await setup(["pixel-not-pixel.png", "pixel-not-pixel.png", "pixel-not-pixel.png"]);
    try {
      ctx.hob.faux.setResponses([text("a sleepy cat with a tiny pillow")]);
      const { runs } = (await (await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: [ctx.assistant.id] })).json()) as { runs: AvatarGenRun[] };
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("failed");
      expect(run.attempts).toHaveLength(3);
      expect(run.attempts.every((a) => a.image?.path && a.checks?.[0]?.ok === false)).toBe(true);
      expect(run.error).toContain("3 次都没通过检查");
      expect(run.error).toContain("找不到一对方眼睛");
      expect(run.characterId).toBeUndefined();
      expect(ctx.hob.runtime.avatars.list()).toEqual([]);
      expect(ctx.hob.runtime.store.assistant(ctx.assistant.id)!.avatarPicks ?? {}).toEqual({});
      // 重试：新开一个 run
      const retried = await ctx.post(`/api/avatar-gen/${run.id}/retry`);
      expect(retried.status).toBe(200);
      const { run: again } = (await retried.json()) as { run: AvatarGenRun };
      expect(again.id).not.toBe(run.id);
      expect(again.status).toBe("running");
      await settled(ctx.hob, again.id);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("图像生成没配置：不让开始，原因指到设置 → 图像生成；模型没配也不让开始", async () => {
    const ctx = await setup([], { image: "off" });
    try {
      const response = await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: [ctx.assistant.id] });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain("尚未配置图像生成");
      // 火苗系列没有生成
      const flame = await ctx.post("/api/avatar-gen", { seriesId: "flame", assistantIds: [ctx.assistant.id] });
      expect(flame.status).toBe(400);
      expect(((await flame.json()) as { error: string }).error).toContain("不能生成头像");
      // 模型没配（名单空了）：写主体做不了
      const settings = ctx.hob.runtime.settings;
      settings.setImage(settings.get().revision, { source: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m" });
      settings.patch(settings.get().revision, { models: { roster: [] } });
      const noModel = await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: [ctx.assistant.id] });
      expect(noModel.status).toBe(400);
      expect(((await noModel.json()) as { error: string }).error).toContain("尚未配置模型");
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("写主体的模型返回空：当失败，不编默认值冒充，也不出图", async () => {
    const ctx = await setup(["pixel-pass.png"]);
    try {
      ctx.hob.faux.setResponses([text("   \n")]);
      const { runs } = (await (await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: [ctx.assistant.id] })).json()) as { runs: AvatarGenRun[] };
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("写主体失败");
      expect(run.attempts).toHaveLength(0);
      expect(ctx.server.requests).toHaveLength(0);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("写主体的输出带了多余内容：截第一行、去掉引号，超长截到 25 个词", async () => {
    const ctx = await setup(["pixel-pass.png"]);
    try {
      ctx.hob.faux.setResponses([text(`“A tiny red fox with ${"very ".repeat(30)}big ears and a small notebook.”\n\n希望有帮助！`)]);
      const { runs } = (await (await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: [ctx.assistant.id] })).json()) as { runs: AvatarGenRun[] };
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.subject).toBe(["A tiny red fox with", ...Array<string>(20).fill("very")].join(" "));
      expect(run.subject!.split(" ").length).toBe(25);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("助手原来是自画道具：写主体的提示词多一句「它原来的头像上画的是：…」", async () => {
    const ctx = await setup(["pixel-pass.png"]);
    try {
      const { hob } = ctx;
      const color = assistantColorOf(ctx.assistant.sprite);
      hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: customSprite(color), prop: { art: ["................", "......kkkk......", ".....khaahk......", ".....kaaaak......", "......kkkk......"], pal: { h: "#ffc21a", a: "#ff8a00" }, dx: 2 } });
      let prompt = "";
      hob.faux.setResponses([(context) => { prompt = String(context.messages.at(-1)?.content); return text("an orange badger with a small yellow hard hat"); }]);
      const { runs } = (await (await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: [ctx.assistant.id] })).json()) as { runs: AvatarGenRun[] };
      const run = await settled(hob, runs[0]!.id);
      expect(prompt).toContain("它原来的头像上画的是：一件 16×16 像素的自画小道具，大约 6×4 像素，颜色是橙、黄，画在火苗的头顶上。");
      expect(run.status).toBe("done");
      // 生成的角色默认用这个助手自己的颜色
      expect(hob.runtime.avatars.character("animals-pixel", run.id!)?.character.defaultColor).toBe(color);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("图片系列：去背景缩进 256×256 的圆存成 webp，角色 src 指向它", async () => {
    const ctx = await setup(["image-flat-raw.png"]);
    try {
      ctx.hob.faux.setResponses([text("a round orange fox with a tiny calculator")]);
      const { runs } = (await (await ctx.post("/api/avatar-gen", { seriesId: "animals-flat", assistantIds: [ctx.assistant.id] })).json()) as { runs: AvatarGenRun[] };
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(run.attempts[0]?.result).toEqual({ kind: "image", src: `/api/avatars/animals-flat/${run.id}.webp` });
      expect(run.attempts[0]?.checks?.every((check) => check.ok)).toBe(true);
      const webp = await ctx.get(`/api/avatars/animals-flat/${run.id}.webp`);
      expect(webp.status).toBe(200);
      expect(webp.headers.get("content-type")).toBe("image/webp");
      expect(ctx.hob.runtime.avatars.character("animals-flat", run.id)?.character).toMatchObject({ id: run.id, src: `/api/avatars/animals-flat/${run.id}.webp` });
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("几个助手并发上限 2；正在生成的助手不重复开；重启后还在跑的标为中断", async () => {
    const ctx = await setup(["pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png"]);
    const { hob } = ctx;
    try {
      const team = hob.runtime.store.assistants().filter((a) => !a.primary).slice(0, 3);
      hob.faux.setResponses(team.map((a, i) => text(`animal number ${i} with a small badge for ${a.id}`)));
      const { runs } = (await (await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: team.map((a) => a.id) })).json()) as { runs: AvatarGenRun[] };
      expect(runs).toHaveLength(3);
      // 同一个助手再开一次：不重复
      const again = (await (await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", assistantIds: [team[0]!.id] })).json()) as { runs: AvatarGenRun[] };
      expect(again.runs).toHaveLength(0);
      for (const run of runs) await settled(ctx.hob, run.id);
      expect(runs.every((run) => hob.runtime.avatarGen.run(run.id)!.status === "done")).toBe(true);
      expect(ctx.server.maxInFlight()).toBeLessThanOrEqual(2);
      expect(ctx.server.maxInFlight()).toBe(2);

      // 重启：磁盘上有一个还在跑的 run → 标为失败
      const interrupted: AvatarGenRun = { id: "gen-zzz000", seriesId: "animals-pixel", assistantId: team[0]!.id, assistantName: team[0]!.name, status: "running", step: "image", attempts: [], startedAt: new Date().toISOString() };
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
