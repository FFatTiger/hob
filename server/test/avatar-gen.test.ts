import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_PIXEL_SERIES, assistantColorOf, characterForFace, getAvatarSeries, type GeneratedAvatarCharacter } from "../../shared/avatar-series.ts";
import type { AvatarRole } from "../../shared/avatar-roles.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { Assistant, AvatarGenRun, HobEvent } from "../../shared/types.ts";
import { AvatarGenManager } from "../src/avatar-gen.ts";
import { createApp } from "../src/http.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, useLegacySeries, waitFor, type TestHob } from "./helpers.ts";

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

/** 选角表里的一行：这张图长什么样、什么动作、带不带标志物。 */
const roleOf = (face: string, over: Partial<AvatarRole> = {}): AvatarRole => ({ face, name: "蓝企鹅", subject: "a blue penguin holding a tiny wrench", action: "holding a tiny wrench", emblem: true, ...over });

async function settled(hob: TestHob, runId: string): Promise<AvatarGenRun> {
  await waitFor(() => {
    const run = hob.runtime.avatarGen.run(runId);
    return Boolean(run && run.status !== "running");
  }, 20_000);
  return hob.runtime.avatarGen.run(runId)!;
}

describe("头像生成流程", () => {
  it("一次通过：选角表里的一行 → 出图（带基准图）→ 规整 → 检查全过，图按头像存；重画换掉旧的那张", async () => {
    const ctx = await setup(["pixel-pass.png", "pixel-pass.png"]);
    const { hob } = ctx;
    const face = faceOf(ctx.assistant);
    try {
      const role = roleOf(face);
      const runs = hob.runtime.avatarGen.startRoles("animals-pixel", [face], { roles: [role] }).runs;
      expect(runs).toHaveLength(1);
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(run.face).toBe(face);
      expect(run.role).toEqual(role);
      // 图按头像存：同一个头像在这一套里只留一张，取图取它
      expect(hob.runtime.avatars.character("animals-pixel", run.id)).toMatchObject({ face, subject: role.subject, character: { name: role.name, face } });
      expect(characterForFace(getAvatarSeries("animals-pixel"), face)?.id).toBe(run.id);
      expect(run.attempts).toHaveLength(1);
      expect(run.attempts[0]?.checks?.every((check) => check.ok)).toBe(true);
      expect(run.attempts[0]?.image?.path).toBe(`/api/avatars/animals-pixel/runs/${run.id}-1.png`);
      expect(run.characterId).toBe(run.id);
      // 出图提示词按选角表那一行拼；参考图是基准（狮子）
      expect(ctx.server.requests).toHaveLength(1);
      expect(ctx.server.requests[0]?.refs).toBe(1);
      expect(ctx.server.requests[0]?.prompt).toContain(role.subject);
      expect(ctx.server.requests[0]?.prompt).toContain("Action: holding a tiny wrench");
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
      expect([...new Set(steps)].filter((step) => step !== "running")).toEqual(["image", "normalize", "check", "done"]);
      expect(steps.at(-1)).toBe("done");
      expect(ctx.events.some((e) => e.type === "avatar-gen" && e.generated?.length === 1)).toBe(true);

      // 同一个头像再画一张：新的替换旧的，取图换到新的
      const again = hob.runtime.avatarGen.startRoles("animals-pixel", [face], { roles: [roleOf(face, { name: "苍鹭", subject: "a gray heron with a tiny lantern", action: "" })] }).runs;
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
      const { runs } = ctx.hob.runtime.avatarGen.startRoles("animals-pixel", [face], { roles: [roleOf(face)] });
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
      const { runs } = ctx.hob.runtime.avatarGen.startRoles("animals-pixel", [face], { roles: [roleOf(face)] });
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("3 次都没通过检查");
      expect(run.attempts).toHaveLength(3);
      expect(ctx.hob.runtime.avatars.list().some((entry) => entry.face === face)).toBe(false);
      // 失败也能重试：重试是重画（重新选角、带着基准画），新的 run 稍后才出现
      const retried = ctx.hob.runtime.avatarGen.retry(run.id);
      expect(retried.error).toBeUndefined();
      expect(retried.run.id).toBe(run.id);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("图像生成没配置：不让开始；没有给头像画图的设计的老系列：接口拒绝并说清原因", async () => {
    const ctx = await setup([], { image: "off" });
    const face = faceOf(ctx.assistant);
    try {
      const response = await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", faces: [face] });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain("图像生成，还没配置");
      const flame = await ctx.post("/api/avatar-gen", { seriesId: "flame", faces: [face] });
      expect(flame.status).toBe(400);
      expect(((await flame.json()) as { error: string }).error).toContain("没有给头像画图的设计");
      // 297 / 298 那时自己设计的老系列：没有世界描述、画风、基准，补不了，不能再生成
      const legacy = useLegacySeries(ctx.hob, ANIMALS_PIXEL_SERIES);
      const noDesign = await ctx.post("/api/avatar-gen", { seriesId: legacy, faces: [face] });
      expect(noDesign.status).toBe(400);
      expect(((await noDesign.json()) as { error: string }).error).toContain("没有给头像画图的设计");
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("规整不了：三次都画同一个角色，不换", async () => {
    const ctx = await setup(["pixel-not-pixel.png", "pixel-not-pixel.png", "pixel-not-pixel.png"]);
    const face = faceOf(ctx.assistant);
    try {
      const role = roleOf(face, { subject: "a blurry blob without eyes" });
      const { runs } = ctx.hob.runtime.avatarGen.startRoles("animals-pixel", [face], { roles: [role] });
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("failed");
      expect(run.attempts).toHaveLength(3);
      expect(run.role).toEqual(role);
      expect(ctx.server.requests.every((request) => request.prompt.includes(role.subject))).toBe(true);
    } finally {
      await ctx.server.close();
      ctx.hob.close();
    }
  });

  it("图片系列：去背景缩进 256×256 的圆存成 webp，src 指向它", async () => {
    const ctx = await setup(["image-flat-raw.png"]);
    const face = faceOf(ctx.assistant);
    try {
      const { runs } = ctx.hob.runtime.avatarGen.startRoles("animals-flat", [face], { roles: [roleOf(face, { name: "橙怪", subject: "a round orange monster with a tiny crown", action: "" })] });
      const run = await settled(ctx.hob, runs[0]!.id);
      expect(run.status).toBe("done");
      expect(existsSync(join(ctx.hob.home, "avatars", "animals-flat", `${run.id}.webp`))).toBe(true);
      expect(ctx.hob.runtime.avatars.character("animals-flat", run.id)?.character).toMatchObject({ id: run.id, face, src: `/api/avatars/animals-flat/${run.id}.webp` });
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
      const faces = team.map(faceOf);
      const roles = faces.map((face, index) => roleOf(face, { name: `角色${index}`, subject: `animal number ${index} with a small badge`, action: "" }));
      const { runs } = hob.runtime.avatarGen.startRoles("animals-pixel", faces, { roles });
      expect(runs).toHaveLength(3);
      const again = hob.runtime.avatarGen.startRoles("animals-pixel", [faces[0]!], { roles: [roles[0]!] });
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

describe("像素动物的基础数据没动", () => {
  it("16 个职责位的图都在，face 一一对应", () => {
    expect(ANIMALS_PIXEL_SERIES.characters).toHaveLength(16);
    expect(ANIMALS_PIXEL_SERIES.characters.every((character) => Boolean(character.face))).toBe(true);
    expect(characterForFace(ANIMALS_PIXEL_SERIES, "page")?.id).toBe("cat");
  });
});
