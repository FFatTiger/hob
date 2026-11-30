import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DUTY_SLOTS } from "../../shared/avatar-cast.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { lookOf } from "../../shared/look.ts";
import { parseSprite, PROPS } from "../../shared/sprites.ts";
import { faceById } from "../../shared/faces.ts";
import { IMAGE_CONTRACT } from "../src/avatar-prompt.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, type TestHob } from "./helpers.ts";

/** 设计脚本只在开发仓库里（.scratch 不随公开仓库发出），没有就跳过。 */
const script = join(import.meta.dirname, "..", "..", ".scratch", "v2", "eval", "avatar-builtin", "design-slots.mjs");
const { designDutySeries } = existsSync(script) ? await import(script) : { designDutySeries: undefined };

/** 选角表里的角色名：一行一个，顺序和 designAssistants（主助手在前，其余按创建时间）一致。 */
const ROLE_NAMES = ["鲸鱼娘", "纸页鲸", "闹钟鲸", "火箭鲸", "书页鲸", "调色鲸", "看板鲸", "机柜鲸", "终端鲸", "盾牌鲸", "钱袋鲸", "小虫鲸", "哑铃鲸", "小屋鲸", "圆柱鲸", "信号鲸"];
const WORLD = "同一个 Q 版鲸鱼娘，每个职责拿着自己的工具做搞怪动作";

/** 假模型给的选角回答：一行一个助手，序号从 1 起。 */
function castReply(count: number): string {
  return Array.from({ length: count }, (_, index) => `${index + 1}|${ROLE_NAMES[index]}|a chubby chibi whale girl with a round face and a bow, pose number ${index + 1}|holding a small prop number ${index + 1}`).join("\n");
}

const REFERENCE_LINE = "The reference image is the lead character of this set.";

const outs: string[] = [];
afterEach(() => {
  for (const dir of outs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function outDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-design-slots-out-"));
  outs.push(dir);
  return dir;
}

/** 一套假服务：假模型（选角的回答） + 假图像接口（按请求返回 avatar-gen 的样图）；图像和 Key 配好。 */
async function setup(files: string[] | ((prompt: string, index: number) => string | undefined)) {
  const server = await fakeImageServer(files);
  const hob = makeHob();
  // makeHob 的临时目录带着内置的敏捷团队和 Hacker；真正跑的时候是一个刚建好的数据目录，只有主助手
  for (const assistant of hob.runtime.store.assistants()) if (!assistant.primary) hob.runtime.store.deleteAssistant(assistant.id);
  hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: server.base, model: "test-image" });
  writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
  hob.faux.setResponses([() => text(castReply(DUTY_SLOTS.length))]);
  const logs: string[] = [];
  const run = (out: string) => designDutySeries(hob.runtime, { world: WORLD, style: "flat", name: "小鲸鱼", out, pollMs: 20, timeoutMs: 120_000, log: (line: string) => logs.push(line) });
  return { server, hob, logs, run };
}

function close(ctx: { server: { close: () => Promise<void> }; hob: TestHob }): void {
  ctx.hob.close();
  void ctx.server.close();
}

describe.skipIf(!designDutySeries)("按常见职责位设计一套自带系列（假模型 + 假图像服务）", () => {
  it("16 个职责位各建一个助手 → 选角 → 基准 → 画其余的 → 收工，产出目录里有整套系列", async () => {
    const ctx = await setup(Array.from({ length: DUTY_SLOTS.length + 4 }, () => "image-flat-raw.png"));
    const out = outDir();
    try {
      const result = await ctx.run(out);

      // 助手照职责位建：id、名字、职责、颜色、标志物；主助手是内置的那一个，没有标志物
      const assistants = ctx.hob.runtime.store.assistants();
      expect(assistants).toHaveLength(DUTY_SLOTS.length);
      const primary = assistants.find((assistant) => assistant.primary)!;
      DUTY_SLOTS.forEach((slot) => {
        const assistant = slot.id === "main" ? primary : assistants.find((entry) => entry.id === slot.id)!;
        expect(assistant, slot.id).toBeTruthy();
        expect(assistant.name, slot.id).toBe(slot.label);
        expect(assistant.duty, slot.id).toBe(slot.keywords.slice(0, 3).join("、"));
        const parsed = parseSprite(assistant.sprite)!;
        expect(parsed.color, slot.id).toBe(slot.defaultColor);
        const face = faceById(parsed.face)!;
        expect(face.preset, slot.id).toBe(true);
        expect(face.id, slot.id).toBe(slot.face);
        expect(lookOf(assistant).emblem, slot.id).toBe(PROPS[slot.face].emblem);
      });

      // 选角表就是模型给的那 16 行
      expect(result.seriesId).toMatch(/^user-/);
      expect(result.failures).toEqual([]);
      expect(result.roles.map((role) => role.name)).toEqual(ROLE_NAMES);

      // 出图 16 次：都带契约句和画风库那句；只有基准那张不带「照着基准画」
      expect(ctx.server.requests).toHaveLength(DUTY_SLOTS.length);
      for (const request of ctx.server.requests) {
        expect(request.prompt).toContain(IMAGE_CONTRACT);
        expect(request.prompt).toContain(`Style: ${avatarStyleById("flat")!.prompt}`);
        expect(request.prompt).toContain("Character: a chubby chibi whale girl with a round face and a bow");
      }
      const withoutReference = ctx.server.requests.filter((request) => !request.prompt.includes(REFERENCE_LINE));
      expect(withoutReference).toHaveLength(1);
      expect(withoutReference[0]!.prompt).toContain("pose number 1");
      expect(withoutReference[0]!.prompt).not.toContain("Action:");

      // 收工：进画廊、记成每个助手的选择，主助手的角色就是基准
      const series = ctx.hob.runtime.avatarSeries.list().find((entry) => entry.id === result.seriesId)!;
      expect(series.design?.status).toBe("ready");
      expect(series.design?.style).toBe("flat");
      expect(ctx.hob.runtime.settings.settings.general.avatarSeries).toBe(result.seriesId);
      // 每个职责位一张图，图带着职责位对应的头像
      const faces = series.characters.map((character) => character.face);
      expect(faces).toHaveLength(DUTY_SLOTS.length);
      expect(faces.sort()).toEqual(DUTY_SLOTS.map((slot) => slot.face).sort());
      expect(series.characters.find((character) => character.id === series.hob)?.face).toBe(DUTY_SLOTS[0]!.face);

      // 产出目录：整套系列（series.json + 每个角色的 gen-*.json 和图）和一份说明
      expect(existsSync(join(out, "files", "series.json"))).toBe(true);
      const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8")) as { seriesId: string; roles: unknown[]; failures: unknown[]; characters: { face: string }[] };
      expect(summary.seriesId).toBe(result.seriesId);
      expect(summary.roles).toHaveLength(DUTY_SLOTS.length);
      expect(summary.failures).toEqual([]);
      expect(summary.characters).toHaveLength(DUTY_SLOTS.length);
      expect(ctx.logs.some((line) => line.includes("收工"))).toBe(true);

      // 第二步：产出直接喂给导入脚本，收成仓库里的自带系列
      const repoRoot = join(import.meta.dirname, "..", "..");
      const fakeRepo = mkdtempSync(join(tmpdir(), "hob-design-slots-repo-"));
      outs.push(fakeRepo);
      mkdirSync(join(fakeRepo, "shared"), { recursive: true });
      copyFileSync(join(repoRoot, "shared", "avatar-builtin-extra.ts"), join(fakeRepo, "shared", "avatar-builtin-extra.ts"));
      copyFileSync(join(repoRoot, "shared", "avatar-cast.ts"), join(fakeRepo, "shared", "avatar-cast.ts"));
      execFileSync(process.execPath, [join(repoRoot, "scripts", "import-builtin-series.mjs"), join(out, "files"), "tide-set", "Tide set", "flat"], { cwd: fakeRepo, encoding: "utf8", stdio: "pipe" });
      const casts = readFileSync(join(fakeRepo, "shared", "avatar-cast.ts"), "utf8");
      expect(casts).toContain("export const TIDE_SET_CAST: AvatarCast = {");
      expect(casts).toContain("  TIDE_SET_CAST,");
      const extra = readFileSync(join(fakeRepo, "shared", "avatar-builtin-extra.ts"), "utf8");
      expect(extra).toContain('"id": "tide-set"');
      expect(extra).toContain('"cast": "tide-set"');
      expect(readdirSync(join(fakeRepo, "web", "public", "avatars", "tide-set")).sort()).toEqual(DUTY_SLOTS.map((slot) => `${slot.id}.webp`).sort());
    } finally {
      close(ctx);
    }
  });

  it("有一张出图失败：单独重画它一次，最后 16 个都画好", async () => {
    const ctx = await setup((_prompt, index) => (index === 2 ? undefined : "image-flat-raw.png"));
    try {
      const result = await ctx.run(outDir());
      expect(result.failures).toEqual([]);
      expect(ctx.logs.some((line) => line.includes("轮重画"))).toBe(true);
      expect(ctx.server.requests.length).toBe(DUTY_SLOTS.length + 1);
      const series = ctx.hob.runtime.avatarSeries.list().find((entry) => entry.id === result.seriesId)!;
      expect(series.characters).toHaveLength(DUTY_SLOTS.length);
    } finally {
      close(ctx);
    }
  });

  it("一直画不出来的：两轮重画后照实说清是哪一个、什么原因，其余照样收工", async () => {
    const ctx = await setup((_prompt, index) => (index === 0 ? "image-flat-raw.png" : undefined));
    const out = outDir();
    try {
      const result = await ctx.run(out);
      expect(result.failures).toHaveLength(DUTY_SLOTS.length - 1);
      expect(result.failures[0]!.name).toBe(DUTY_SLOTS[1]!.label);
      expect(result.failures[0]!.error).toContain("出图失败");
      expect(ctx.server.requests.length).toBe(1 + (DUTY_SLOTS.length - 1) * 3);
      const series = ctx.hob.runtime.avatarSeries.list().find((entry) => entry.id === result.seriesId)!;
      expect(series.design?.status).toBe("ready");
      expect(series.characters).toHaveLength(1);
      const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8")) as { failures: { name: string }[] };
      expect(summary.failures).toHaveLength(DUTY_SLOTS.length - 1);
      expect(ctx.logs.some((line) => line.includes(`还有 ${DUTY_SLOTS.length - 1} 个助手没画好`))).toBe(true);
    } finally {
      close(ctx);
    }
  });
});
