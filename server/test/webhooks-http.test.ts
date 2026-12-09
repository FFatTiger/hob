// 入站 Webhook 的 HTTP 端到端测试：真起一个 Hob（假模型），走 createApp 的 Hono 路由。
// 覆盖：管理接口要登录、新建时给一次密钥、接收端要 Webhook 自己的密钥（不是 Cookie）、
// 投递真的排上了一个任务、界面的「试跑」、换密钥后旧密钥立即失效、投消息进会话。
import { afterEach, describe, expect, it } from "vitest";
import type { Job, WebhookCredential, WebhookView, WebhooksView } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

/** 登录拿 Cookie（管理接口都要它）。 */
async function login(app: ReturnType<typeof createApp>): Promise<Record<string, string>> {
  const res = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return { cookie, "content-type": "application/json" };
}

/** 假模型：任务那一轮直接交结果，对话那一轮说一句收尾。 */
function fits() {
  return (context: any) => {
    const messages: any[] = context.messages ?? [];
    if (!JSON.stringify(messages[0] ?? "").includes("派出的后台任务")) return text("收到。");
    const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
    const reported = lastAssistant?.content?.some((block: any) => block.type === "toolCall" && block.name === "report");
    return reported ? text("好。") : call("report", { outcome: "done", result: "看到了，结果已读。" });
  };
}

describe("入站 Webhook 的 HTTP 接口", () => {
  it("管理接口要登录；接收端不要登录，但要这条 Webhook 的密钥", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });

    // 没登录：管理接口挡住
    expect((await app.request("/api/webhooks")).status).toBe(401);

    const headers = await login(app);
    const created = await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "手机脚本结束", assistantId: "hob", instruction: "读日志判结果" }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as WebhookCredential & { webhook: WebhookView & { secretHash?: string } };
    expect(body.secret.startsWith("whsec_")).toBe(true);
    expect(body.url).toContain(`/api/webhooks/in/${body.webhook.endpointId}`);
    // 返回里不能有哈希（那是服务端的事）
    expect(body.webhook.secretHash).toBeUndefined();
    expect(JSON.stringify(body.webhook)).not.toContain(body.secret.slice(4, 20));

    const path = `/api/webhooks/in/${body.webhook.endpointId}`;
    // 带 Cookie、不带密钥：401（接收端不吃登录 Cookie）
    expect((await app.request(path, { method: "POST", headers: { cookie: headers.cookie, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    // 密钥不对：401
    expect((await app.request(path, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    // 对：202，并且真的起了一个任务
    const ok = await app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${body.secret}`, "content-type": "application/json", "x-webhook-event": "script.done", "x-webhook-id": "run-1" },
      body: JSON.stringify({ script: "shuabao", status: "done" }),
    });
    expect(ok.status).toBe(202);
    const receipt = (await ok.json()) as { runId?: string; duplicate: boolean };
    expect(receipt.duplicate).toBe(false);
    expect(receipt.runId).toBeTruthy();
    const job = hob.runtime.store.job(receipt.runId!) as Job;
    expect(job.assistantId).toBe("hob");
    expect(job.webhookId).toBe(body.webhook.id);
    expect(job.title).toContain("手机脚本结束");
    expect(job.instruction).toContain("读日志判结果");
    expect(job.instruction).toContain("shuabao");

    // 同一个投递 id 再来一次：不重复起任务
    const again = await app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${body.secret}`, "content-type": "application/json", "x-webhook-id": "run-1" },
      body: JSON.stringify({ script: "shuabao", status: "done" }),
    });
    expect(((await again.json()) as { duplicate: boolean }).duplicate).toBe(true);
    expect(hob.runtime.store.jobs().filter((item) => item.webhookId === body.webhook.id)).toHaveLength(1);

    // 列表：有这条，密钥只剩掩码，投递记录看得到
    const listed = (await (await app.request("/api/webhooks", { headers })).json()) as WebhooksView;
    const mine = listed.webhooks.find((item) => item.id === body.webhook.id)!;
    expect(mine.secretMasked).toBe(`whsec_••••${body.secret.slice(-4)}`);
    expect(mine.deliveryCount).toBe(1);
    // 新的在前：先是重复投递那条，再是收下那条；401 的那两次也算记录
    const mine_attempts = listed.attempts.filter((attempt) => attempt.webhookId === body.webhook.id);
    expect(mine_attempts.map((attempt) => attempt.outcome).slice(0, 2)).toEqual(["duplicate", "accepted"]);
    expect(mine_attempts.filter((attempt) => attempt.outcome === "rejected").every((attempt) => attempt.status === 401)).toBe(true);
    expect(listed.baseUrl).toContain("://");
  });

  it("换密钥后旧密钥立刻失效，地址不变", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "x", assistantId: "hob" }),
    })).json()) as WebhookCredential;
    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const rotated = (await (await app.request(`/api/webhooks/${created.webhook.id}/rotate`, { method: "POST", headers })).json()) as WebhookCredential;
    expect(rotated.secret).not.toBe(created.secret);
    expect(rotated.webhook.endpointId).toBe(created.webhook.endpointId);
    expect((await app.request(path, { method: "POST", headers: { authorization: `Bearer ${created.secret}`, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await app.request(path, { method: "POST", headers: { authorization: `Bearer ${rotated.secret}`, "content-type": "application/json" }, body: "{}" })).status).toBe(202);
  });

  it("HMAC 签名校验：签名对正文算，改正文就 401", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "带签名", assistantId: "hob", auth: "hmac" }),
    })).json()) as WebhookCredential & { signingKey: string };
    expect(created.signingKey).toBeTruthy();
    const { createHmac } = await import("node:crypto");
    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const body = JSON.stringify({ ok: 1 });
    const sign = (text: string) => `sha256=${createHmac("sha256", created.signingKey).update(text).digest("hex")}`;
    expect((await app.request(path, { method: "POST", headers: { "content-type": "application/json", "x-webhook-signature": sign(body) }, body })).status).toBe(202);
    expect((await app.request(path, { method: "POST", headers: { "content-type": "application/json", "x-webhook-signature": sign('{"ok":2}') }, body })).status).toBe(401);
  });

  it("界面上的试跑会起任务，停用的也能试跑", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "定时试跑", assistantId: "hob", enabled: false }),
    })).json()) as WebhookCredential;
    const dry = await app.request(`/api/webhooks/${created.webhook.id}/test`, { method: "POST", headers });
    expect(dry.status).toBe(202);
    const receipt = (await dry.json()) as { receipt?: { runId?: string }; runId?: string };
    const runId = receipt.runId ?? receipt.receipt?.runId;
    expect(runId).toBeTruthy();
    expect(hob.runtime.store.job(runId!)?.webhookId).toBe(created.webhook.id);
    // 停用状态下真投递照样被拒
    expect((await app.request(`/api/webhooks/in/${created.webhook.endpointId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${created.secret}`, "content-type": "application/json" },
      body: "{}",
    })).status).toBe(409);
  });

  it("投消息的 Webhook 把内容打进助手的对话，不起任务", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    hob.faux.setResponses(Array.from({ length: 8 }, () => (context: any) => (String(JSON.stringify(context.messages?.[0] ?? "")).includes("派出的后台任务") ? text("好。") : text("收到。"))));
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "路由器事件", assistantId: "hob", delivery: "message" }),
    })).json()) as WebhookCredential;
    const before = hob.runtime.store.jobs().length;
    const res = await app.request(`/api/webhooks/in/${created.webhook.endpointId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${created.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ event: "wifi.reconnected", clients: 12 }),
    });
    expect(res.status).toBe(202);
    const receipt = (await res.json()) as { runId?: string };
    expect(receipt.runId).toBeUndefined();
    // 会话里多了一条 note（图标是 webhook）
    await waitFor(() => hob.runtime.router.allItems("hob").some((item) => item.kind === "note" && item.icon === "webhook" && item.text.includes("路由器事件")));
    expect(hob.runtime.store.jobs().length).toBe(before);
    await hob.runtime.router.disposeAll?.();
  });

  it("正文过大会被挡（413），JSON 坏了回 400", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "x", assistantId: "hob" }),
    })).json()) as WebhookCredential;
    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const auth = { authorization: `Bearer ${created.secret}`, "content-type": "application/json" };
    expect((await app.request(path, { method: "POST", headers: auth, body: JSON.stringify({ big: "x".repeat(300 * 1024) }) })).status).toBe(413);
    expect((await app.request(path, { method: "POST", headers: auth, body: "{not json" })).status).toBe(400);
  });

  it("删掉以后接收端回 404，列表里也没有了", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "x", assistantId: "hob" }),
    })).json()) as WebhookCredential;
    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const auth = { authorization: `Bearer ${created.secret}`, "content-type": "application/json" };
    expect((await app.request(path, { method: "POST", headers: auth, body: "{}" })).status).toBe(202);
    expect((await app.request(`/api/webhooks/${created.webhook.id}`, { method: "DELETE", headers })).status).toBe(200);
    expect((await app.request(path, { method: "POST", headers: auth, body: "{}" })).status).toBe(404);
    const listed = (await (await app.request("/api/webhooks", { headers })).json()) as WebhooksView;
    // 别的用例在同一个临时数据目录里留下的不算：只看这一条和它的记录
    expect(listed.webhooks.some((item) => item.id === created.webhook.id)).toBe(false);
    expect(listed.attempts.some((attempt) => attempt.webhookId === created.webhook.id)).toBe(false);
  });
});
