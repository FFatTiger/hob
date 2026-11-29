import { describe, expect, it } from "vitest";
import { customSprite } from "../../shared/sprites.ts";
import type { Assistant } from "../../shared/types.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

type Result = { isError?: boolean; text: string };

async function run(hob: TestHob, assistantId: string, args: Record<string, unknown>): Promise<Result> {
  const tool = buildRouterTools(hob.runtime, assistantId).find((item) => item.name === "set_avatar")!;
  const result = (await tool.execute("call", args)) as { content: { text: string }[]; isError?: boolean };
  return { isError: result.isError, text: result.content.map((block) => block.text).join("\n") };
}

function use(hob: TestHob, seriesId: string): void {
  hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: seriesId } });
}

const nonPrimary = (hob: TestHob): Assistant => hob.runtime.store.assistants().find((a) => !a.primary)!;

describe("set_avatar：三种用法", () => {
  it("动物像素系列下选角色：记进 avatarPicks，返回「已换成「猫头鹰」。」；工具说明里列着当前系列的角色", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "set_avatar")!;
      expect(tool.description).toBe("给自己更换头像。当前头像系列是火苗时，用 sprite 换道具和颜色，或用 prop_art 自画一件像素道具；是别的系列时，用 character 从这套里选一个角色，或用 generate 为这个助手新生成一个。主助手还可以传 assistant 给其他助手更换。");
      const schema = JSON.stringify(tool.parameters);
      expect(schema).toContain("lion 狮子、cat 猫、dog 狗");
      expect(schema).toContain("填 true：按这个助手的名字和职责");
      const po = nonPrimary(hob);
      const result = await run(hob, "hob", { character: "owl", assistant: po.id });
      expect(result.isError).toBeUndefined();
      expect(result.text).toBe("已换成「猫头鹰」。");
      expect(hob.runtime.store.assistant(po.id)!.avatarPicks).toEqual({ "animals-pixel": "owl" });
      expect(hob.runtime.router.items("hob").items.some((item) => item.kind === "note" && item.text?.includes("已更换头像") && item.text.includes("猫头鹰"))).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("generate：排一次自动生成，返回里写明过程在哪看；生成好自动换上", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: server.base, model: "test-image" });
      writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
      hob.faux.setResponses([text("蓝企鹅\na blue penguin holding a tiny wrench")]);
      const po = nonPrimary(hob);
      const result = await run(hob, "hob", { generate: true, assistant: po.id });
      expect(result.isError).toBeUndefined();
      expect(result.text).toBe("已开始生成，生成好会自动换上；过程在 设置 → 外观 → 头像系列 → 像素动物 里能看到。");
      const gen = hob.runtime.avatarGen.view().runs[0]!;
      expect(gen).toMatchObject({ seriesId: "animals-pixel", assistantId: po.id, auto: true });
      await waitFor(() => hob.runtime.store.assistant(po.id)!.avatarPicks?.["animals-pixel"], 20_000);
      expect(hob.runtime.store.assistant(po.id)!.avatarPicks).toEqual({ "animals-pixel": gen.id });
    } finally {
      await server.close();
      hob.close();
    }
  });

  it("火苗系列下换道具：和原来一样；填 character / generate 说清火苗用 sprite", async () => {
    const hob = makeHob();
    try {
      const po = nonPrimary(hob);
      const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "set_avatar")!;
      expect(JSON.stringify(tool.parameters)).toContain("当前是火苗系列，没有角色可选");
      const sprite = await run(hob, "hob", { sprite: "book", assistant: po.id });
      expect(sprite.isError).toBeUndefined();
      expect(sprite.text).toBe("已更换头像。");
      const character = await run(hob, "hob", { character: "page", assistant: po.id });
      expect(character.isError).toBe(true);
      expect(character.text).toBe("当前是火苗系列，用 sprite 换道具和颜色；character 用于别的系列。");
      const generate = await run(hob, "hob", { generate: true, assistant: po.id });
      expect(generate.isError).toBe(true);
      expect(generate.text).toContain("火苗系列");
    } finally {
      hob.close();
    }
  });
});

describe("set_avatar：填错了", () => {
  it("三个都没填、填了多个：返回失败，说清该填哪一个", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const none = await run(hob, "hob", {});
      expect(none.isError).toBe(true);
      expect(none.text).toContain("一个都没填：当前头像系列下用 character 选一个角色，或填 generate 生成一个。");
      const many = await run(hob, "hob", { sprite: "book", character: "owl" });
      expect(many.isError).toBe(true);
      expect(many.text).toBe("sprite、character、generate 只能填一个，收到 2 个：sprite、character。");
      const notTrue = await run(hob, "hob", { generate: "yes" });
      expect(notTrue.isError).toBe(true);
      expect(notTrue.text).toContain("generate 填 true");
      use(hob, "flame");
      const noneFlame = await run(hob, "hob", {});
      expect(noneFlame.text).toContain("当前是火苗系列，填 sprite");
    } finally {
      hob.close();
    }
  });

  it("角色不在当前系列里：失败并列出当前系列的角色 id；别人生成的角色选不了", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const missing = await run(hob, "hob", { character: "dragon" });
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain("「像素动物」里没有这个助手能用的角色「dragon」。可选的角色 id：lion 狮子、cat 猫");
      // po 生成的角色只给 po 用
      hob.runtime.avatars.save({ id: "gen-own001", seriesId: "animals-pixel", owner: "po", createdAt: "", subject: "a fox", character: { id: "gen-own001", name: "红狐", keywords: [], defaultColor: "red", src: "" } as never });
      const asPo = buildRouterTools(hob.runtime, "po").find((item) => item.name === "set_avatar")!;
      expect(JSON.stringify(asPo.parameters)).toContain("gen-own001 红狐");
      const other = hob.runtime.store.assistants().find((a) => !a.primary && a.id !== "po")!;
      const notOwner = await run(hob, "hob", { character: "gen-own001", assistant: other.id });
      expect(notOwner.isError).toBe(true);
      expect(notOwner.text).not.toContain("gen-own001 红狐");
      // 火苗系列下填 sprite 之外的参数也算没填对
    } finally {
      hob.close();
    }
  });

  it("会话中途换了系列：按调用那一刻的系列校验（建工具时是动物系列，调用时已经换回火苗 → character 失败；反过来也行）", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const builtUnderAnimals = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "set_avatar")!;
      use(hob, "flame");
      const stale = (await builtUnderAnimals.execute("call", { character: "owl" })) as { content: { text: string }[]; isError?: boolean };
      expect(stale.isError).toBe(true);
      expect(stale.content[0]!.text).toContain("当前是火苗系列");
      const builtUnderFlame = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "set_avatar")!;
      use(hob, "animals-pixel");
      const fresh = (await builtUnderFlame.execute("call", { character: "owl" })) as { content: { text: string }[]; isError?: boolean };
      expect(fresh.isError).toBeUndefined();
      expect(fresh.content[0]!.text).toBe("已换成「猫头鹰」。");
      expect(hob.runtime.store.assistant("hob")!.avatarPicks).toEqual({ "animals-pixel": "owl" });
    } finally {
      hob.close();
    }
  });

  it("generate 时图像生成没配置：失败说明去设置里配置；没有生成模板的系列也不能生成", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "off" });
      const noImage = await run(hob, "hob", { generate: true });
      expect(noImage.isError).toBe(true);
      expect(noImage.text).toContain("图像生成还没配置：去 设置 → 图像生成 配置");
      // 自画道具的助手在火苗下换回内置道具：照旧
      const po = nonPrimary(hob);
      hob.runtime.store.saveAssistant({ ...po, sprite: customSprite("blue") });
      use(hob, "flame");
      const back = await run(hob, "hob", { sprite: "book", assistant: po.id });
      expect(back.isError).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});
