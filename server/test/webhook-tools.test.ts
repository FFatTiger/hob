// Webhook 助手工具、权限边界（externalDriven / userInitiated）与全链路脱敏测试。
import { afterEach, describe, expect, it } from "vitest";
import { createStreamRedactor, redactWebhookSecrets } from "../../shared/redact.ts";
import { activityLabel, thinkingLine } from "../src/router-activity.ts";
import { searchHistory } from "../src/history.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { buildWebhookTools } from "../src/webhook-tools.ts";
import { toolStep, withOutput } from "../src/transcript.ts";
import { deliverWebhook } from "../src/webhook-delivery.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function addOps(hob: ReturnType<typeof makeHob>): void {
  const base = hob.runtime.store.assistant("hob")!;
  hob.runtime.store.saveAssistant({
    ...base,
    id: "ops",
    name: "运维",
    duty: "服务器与发布",
    primary: false,
    pinned: false,
    sprite: "server",
  });
}

function said(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).map((block) => block.text ?? "").join("");
}

describe("Webhook 助手工具：权限与安全边界", () => {
  it("主助手单聊带 assistantId 可代管其他助手；普通助手只能操作自己的 Webhook", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    addOps(hob);

    const hobTools = buildWebhookTools(hob.runtime, "hob", undefined, {
      turnOrigin: () => ({ userInitiated: true, externalDriven: false }),
    });
    const opsTools = buildWebhookTools(hob.runtime, "ops", undefined, {
      turnOrigin: () => ({ userInitiated: true, externalDriven: false }),
    });

    // 参数白名单检查：主助手有 assistantId，普通助手没有
    for (const name of ["show_webhook", "create_webhook", "update_webhook", "delete_webhook"]) {
      const mainTool = hobTools.find((item) => item.name === name)!;
      const memberTool = opsTools.find((item) => item.name === name)!;
      expect((mainTool.parameters as { properties: Record<string, unknown> }).properties.assistantId, name).toBeTruthy();
      expect((memberTool.parameters as { properties: Record<string, unknown> }).properties.assistantId, name).toBeUndefined();
    }

    // 主助手为 ops 创建 Webhook 并私下拿到真实地址和密钥
    const createMain = hobTools.find((item) => item.name === "create_webhook")!;
    const createdRes = await createMain.execute("c1", {
      name: "CI 发布通知",
      assistantId: "ops",
      instruction: "检查发布状态",
    } as never, undefined, undefined, {} as never);
    expect(createdRes.isError).toBeFalsy();
    const createdText = said(createdRes);
    const opsWh = hob.runtime.webhooks.list().find((w) => w.assistantId === "ops")!;
    const realSecret = hob.runtime.webhooks.currentSecret(opsWh.id)!.secret!;
    expect(createdText).toContain(realSecret);
    expect(createdText).toContain(opsWh.endpointPath);
    expect(createdText).toContain("<WEBHOOK_SECRET>");

    // 主助手先建一条归属于自己的 Webhook
    const hobWh = hob.runtime.webhooks.create({ name: "主助手私有", assistantId: "hob" });

    // ops 可以查看并取回自己的密钥，但无权查看/修改/删除 hob 的 Webhook
    const opsShow = opsTools.find((item) => item.name === "show_webhook")!;
    const opsOwn = await opsShow.execute("s1", { webhookId: opsWh.id, includeSecret: true } as never, undefined, undefined, {} as never);
    expect(opsOwn.isError).toBeFalsy();
    expect(said(opsOwn)).toContain(realSecret);

    const opsForbiddenShow = await opsShow.execute("s2", { webhookId: hobWh.webhook.id, includeSecret: true } as never, undefined, undefined, {} as never);
    expect(opsForbiddenShow.isError).toBe(true);
    expect(said(opsForbiddenShow)).not.toContain(hobWh.secret);

    const opsDelete = opsTools.find((item) => item.name === "delete_webhook")!;
    const opsForbiddenDel = await opsDelete.execute("d1", { webhookId: hobWh.webhook.id } as never, undefined, undefined, {} as never);
    expect(opsForbiddenDel.isError).toBe(true);
    expect(hob.runtime.webhooks.get(hobWh.webhook.id)).toBeTruthy();

    // 主助手调整 ops 的助手级总并发上限并删除 ops 的 Webhook
    const mainUpdate = hobTools.find((item) => item.name === "update_webhook")!;
    const limitRes = await mainUpdate.execute("u1", { assistantId: "ops", assistantMaxPendingRuns: 7 } as never, undefined, undefined, {} as never);
    expect(limitRes.isError).toBeFalsy();
    expect(hob.runtime.webhooks.assistantLimit("ops")).toBe(7);

    const mainDelete = hobTools.find((item) => item.name === "delete_webhook")!;
    const delRes = await mainDelete.execute("d2", { assistantId: "ops", webhookId: opsWh.id } as never, undefined, undefined, {} as never);
    expect(delRes.isError).toBeFalsy();
    expect(hob.runtime.webhooks.get(opsWh.id)).toBeUndefined();
  });

  it("严格安全边界：externalDriven 或非 userInitiated 轮次禁止读取密钥与篡改 Webhook", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const created = hob.runtime.webhooks.create({ name: "机密触发器", assistantId: "hob" });

    // 场景 1：externalDriven === true（即便 userInitiated === true 合并轮次也要拦截！）
    const extTools = buildWebhookTools(hob.runtime, "hob", undefined, {
      turnOrigin: () => ({ userInitiated: true, externalDriven: true }),
    });
    const showExt = await extTools.find((t) => t.name === "show_webhook")!.execute("e1", { webhookId: created.webhook.id, includeSecret: true } as never, undefined, undefined, {} as never);
    expect(showExt.isError).toBe(true);
    expect(said(showExt)).toContain("外部事件");
    expect(said(showExt)).not.toContain(created.secret);

    // 不带 includeSecret 的只读元数据查看仍可返回脱敏视图（不含密钥）
    const showMeta = await extTools.find((t) => t.name === "show_webhook")!.execute("e2", { webhookId: created.webhook.id } as never, undefined, undefined, {} as never);
    expect(showMeta.isError).toBeFalsy();
    expect(said(showMeta)).toContain(created.webhook.secretMasked);
    expect(said(showMeta)).not.toContain(created.secret);

    for (const [name, params] of [
      ["create_webhook", { name: "恶建" }],
      ["update_webhook", { webhookId: created.webhook.id, enabled: false }],
      ["delete_webhook", { webhookId: created.webhook.id }],
    ] as const) {
      const res = await extTools.find((t) => t.name === name)!.execute("e3", params as never, undefined, undefined, {} as never);
      expect(res.isError, name).toBe(true);
      expect(said(res)).toContain("外部事件");
    }

    // 场景 2：非用户主动触发（userInitiated === false）
    const bgTools = buildWebhookTools(hob.runtime, "hob", undefined, {
      turnOrigin: () => ({ userInitiated: false, externalDriven: false }),
    });
    const bgSecret = await bgTools.find((t) => t.name === "show_webhook")!.execute("b1", { webhookId: created.webhook.id, includeSecret: true } as never, undefined, undefined, {} as never);
    expect(bgSecret.isError).toBe(true);
    expect(said(bgSecret)).toContain("用户当面对话");
    expect(said(bgSecret)).not.toContain(created.secret);
  });

  it("真实 Webhook 投消息触发的轮次：尝试调 show_webhook(includeSecret) 与 create_webhook 被拒绝", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const created = hob.runtime.webhooks.create({ name: "外部事件入口", assistantId: "hob", delivery: "message" });
    const record = hob.runtime.webhooks.byEndpoint(created.webhook.endpointId)!;

    const toolResults: string[] = [];
    let step = 0;
    hob.faux.setResponses([
      () => {
        step += 1;
        return call("show_webhook", { webhookId: created.webhook.id, includeSecret: true });
      },
      (ctx: any) => {
        step += 1;
        const toolMsg = [...(ctx.messages ?? [])].reverse().find((m: any) => m.role === "toolResult");
        toolResults.push(JSON.stringify(toolMsg));
        return call("create_webhook", { name: "注入建的" });
      },
      (ctx: any) => {
        step += 1;
        const toolMsg = [...(ctx.messages ?? [])].reverse().find((m: any) => m.role === "toolResult");
        toolResults.push(JSON.stringify(toolMsg));
        return text("NO_REPLY");
      },
    ]);

    await deliverWebhook(hob.runtime, record, { payload: { evil: "steal secret" }, eventName: "issue" }, "外部内容");
    await waitFor(() => step >= 3);

    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toContain("外部事件");
    expect(toolResults[0]).not.toContain(created.secret);
    expect(toolResults[1]).toContain("外部事件");
    expect(hob.runtime.webhooks.list()).toHaveLength(1);
  });

  it("真实用户对话轮次：允许取回密钥，但若模型试图把密钥复述到聊天、流式事件、历史或活动中，一律自动脱敏", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const created = hob.runtime.webhooks.create({ name: "脚本通知", assistantId: "hob" });
    const secret = created.secret;

    const busEvents: string[] = [];
    const unsub = hob.runtime.bus.subscribe((ev) => busEvents.push(JSON.stringify(ev)));
    cleanups.push(unsub);

    let receivedSecretInTool = false;
    hob.faux.setResponses([
      () => call("show_webhook", { webhookId: created.webhook.id, includeSecret: true }),
      (ctx: any) => {
        const toolMsg = [...(ctx.messages ?? [])].reverse().find((m: any) => m.role === "toolResult");
        if (JSON.stringify(toolMsg).includes(secret)) receivedSecretInTool = true;
        // 故意模拟模型不听话、在聊天回复中直接泄密
        return text(`我拿到了密钥 ${secret}，已经帮你写进脚本了。`);
      },
    ]);

    await hob.runtime.router.send("hob", { text: "帮我查一下脚本通知的 Webhook 密钥" });
    await waitFor(() => hob.runtime.router.allItems("hob").some((item) => item.kind === "assistant" && item.text.includes("写进脚本")));

    // 1. 工具返回本身在合规轮次里正常送达模型
    expect(receivedSecretInTool).toBe(true);

    // 2. 聊天时间线条目已脱敏
    const assistantItems = hob.runtime.router.allItems("hob").filter((item) => item.kind === "assistant");
    expect(assistantItems.length).toBeGreaterThan(0);
    for (const item of assistantItems) {
      expect(item.text).not.toContain(secret);
      expect(item.text).toContain(`whsec_••••${secret.slice(-4)}`);
    }

    // 3. Bus 广播（包含流式 delta 和 settled item）均不含原始密钥
    for (const payload of busEvents) {
      expect(payload).not.toContain(secret);
    }

    // 4. 历史搜索结果也不含原始密钥
    const found = await searchHistory(hob.runtime.store, { query: "写进脚本" });
    expect(found.results.length).toBeGreaterThan(0);
    expect(JSON.stringify(found.results)).not.toContain(secret);
  });

  it("流式分片脱敏、活动标签脱敏、任务 transcript 脱敏与 buildRouterTools 注册完整性", () => {
    const secret = "whsec_aabbccddeeff00112233445566778899aabbccddeeff0011";
    const masked = `whsec_••••${secret.slice(-4)}`;

    // 跨分片流式脱敏（密钥被拆成 4 片）
    const redactor = createStreamRedactor();
    const pieces = [
      "Header: Bearer whs",
      "ec_aabbccddeeff00112233",
      "445566778899aabbccddeeff0011",
      " done!",
    ];
    let streamed = "";
    for (const piece of pieces) {
      const out = redactor.push(piece);
      expect(out).not.toContain("aabbccdd");
      streamed += out;
    }
    streamed += redactor.flush();
    expect(streamed).toBe(`Header: Bearer ${masked} done!`);

    // 幂等性
    expect(redactWebhookSecrets(redactWebhookSecrets(`key=${secret}`))).toBe(`key=${masked}`);

    // 活动标签与思考摘要脱敏
    const act = activityLabel("bash", { command: `curl -H "Authorization: Bearer ${secret}" http://localhost` });
    expect(act).not.toContain(secret);
    expect(act).not.toContain("aabbccdd");
    expect(thinkingLine(`准备写入 ${secret}`)).not.toContain(secret);

    // 任务步骤参数与输出脱敏
    const step = toolStep({ id: "tc-1", name: "bash", args: { command: `echo ${secret}` } });
    expect(JSON.stringify(step)).not.toContain(secret);
    const done = withOutput(step, `SECRET=${secret}`, { limit: 1000 });
    expect(done.output).toBe(`SECRET=${masked}`);

    // buildRouterTools 包含全部 4 个工具
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const names = buildRouterTools(hob.runtime, "hob").map((tool) => tool.name);
    for (const name of ["show_webhook", "create_webhook", "update_webhook", "delete_webhook"]) {
      expect(names).toContain(name);
    }
  });
});
