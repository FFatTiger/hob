// 入站 Webhook 的引擎测试：照着 OpenMausBot 那套 webhook 测试的覆盖面来
// （去重、鉴权失败、限流、正文过滤、重启后状态不丢、投递记录上限、密钥只存哈希）。
// 这里只测引擎本身，host 用假实现：起任务/投消息记在数组里就算数。
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  DEFAULT_MAX_PENDING_RUNS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RATE_LIMIT,
} from "../../shared/webhooks.ts";
import { WebhookManager, type WebhookEvent, type WebhookHost, type WebhookRecord } from "../src/webhooks.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

interface Harness {
  manager: WebhookManager;
  file: string;
  home: string;
  delivered: { trigger: WebhookRecord; event: WebhookEvent; text: string }[];
  pending: Map<string, number>;
  clock: { at: number };
}

function harness(overrides: Partial<WebhookHost> = {}): Harness {
  const home = mkdtempSync(join(tmpdir(), "hob-webhook-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "webhooks.json");
  const delivered: Harness["delivered"] = [];
  const pending = new Map<string, number>();
  const clock = { at: Date.parse("2026-01-01T00:00:00.000Z") };
  let seq = 0;
  const host: WebhookHost = {
    file,
    now: () => clock.at,
    deliver: async (trigger, event, text) => {
      delivered.push({ trigger, event, text });
      seq += 1;
      return { runId: `t-${seq}` };
    },
    assistantExists: () => true,
    pendingRuns: (webhookId) => pending.get(webhookId) ?? 0,
    ...overrides,
  };
  const manager = new WebhookManager(host);
  return { manager, file, home, delivered, pending, clock };
}

function event(overrides: Partial<WebhookEvent> = {}): WebhookEvent {
  return { payload: { status: "done", title: "手机脚本" }, eventName: "script.done", deliveryId: "d-1", ...overrides };
}

describe("入站 Webhook：新建与地址", () => {
  it("新建后给出完整地址和一次性的密钥，列表里只有掩码", () => {
    const h = harness();
    const created = h.manager.create({ name: "手机脚本结束", assistantId: "hob", instruction: "读日志判结果" });
    expect(created.secret.startsWith("whsec_")).toBe(true);
    expect(created.url).toContain("/api/webhooks/in/");
    expect(created.url).toContain(created.webhook.endpointId);
    expect(created.curl).toContain("Authorization: Bearer");
    // 列表里：只有掩码，没有密钥本体
    const listed = h.manager.list()[0]!;
    expect(listed.secretMasked).toBe(`whsec_••••${created.secret.slice(-4)}`);
    expect(JSON.stringify(listed)).not.toContain(created.secret);
    expect(listed.endpointPath).toBe(`/api/webhooks/in/${listed.endpointId}`);
  });

  it("磁盘上只有密钥的哈希和末 4 位，没有明文", () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    const raw = readFileSync(h.file, "utf8");
    expect(raw).not.toContain(created.secret);
    expect(raw).toContain(createHash("sha256").update(created.secret).digest("hex"));
    expect(raw).not.toContain("secretHash".repeat(1) + ":\"" + created.secret);
  });

  it("名字、助手、群/话题归属、上限都要校验", () => {
    const h = harness({ groupMember: () => false, topicExists: () => false });
    expect(() => h.manager.create({ name: " ", assistantId: "hob" })).toThrow("起个名字");
    expect(() => h.manager.create({ name: "x", assistantId: "" })).toThrow("选一个助手");
    expect(() => h.manager.create({ name: "x", assistantId: "hob", delivery: "message", groupId: "g-1" })).toThrow("不在那个群里");
    expect(() => h.manager.create({ name: "x", assistantId: "hob", delivery: "message", topicId: "tp-1" })).toThrow("没有这个话题");
    expect(() => h.manager.create({ name: "x", assistantId: "hob", groupId: "g-1" })).toThrow("不用选群");
    expect(() => h.manager.create({ name: "x", assistantId: "hob", payloadFilter: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, "v"])) })).toThrow("最多 10 个字段");
  });

  it("改、停用、删；停用后还能改回来", () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    const paused = h.manager.setEnabled(created.webhook.id, false);
    expect(paused?.enabled).toBe(false);
    const renamed = h.manager.update(created.webhook.id, { name: "新的名字", eventTypes: ["a", "b"] });
    expect(renamed).toMatchObject({ name: "新的名字", eventTypes: ["a", "b"] });
    // 显式清空：eventTypes 传 null 就删掉
    expect(h.manager.update(created.webhook.id, { eventTypes: null })?.eventTypes).toBeUndefined();
    expect(h.manager.remove(created.webhook.id)).toBe(true);
    expect(h.manager.remove(created.webhook.id)).toBe(false);
    expect(h.manager.list()).toHaveLength(0);
  });

  it("换密钥：地址不变，旧密钥立即失效", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    expect(h.manager.checkBearer(created.webhook.endpointId, created.secret)).toBe(true);
    const rotated = h.manager.rotateSecret(created.webhook.id)!;
    expect(rotated.webhook.endpointId).toBe(created.webhook.endpointId);
    expect(rotated.secret).not.toBe(created.secret);
    expect(h.manager.checkBearer(created.webhook.endpointId, created.secret)).toBe(false);
    expect(h.manager.checkBearer(created.webhook.endpointId, rotated.secret)).toBe(true);
  });
});

describe("入站 Webhook：鉴权", () => {
  it("Bearer 不对时拒绝，不回显收到的密钥", () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    expect(h.manager.checkBearer(created.webhook.endpointId, "whsec_wrong")).toBe(false);
    expect(h.manager.checkBearer(created.webhook.endpointId, "")).toBe(false);
    expect(h.manager.checkBearer("wh_nothere", created.secret)).toBe(false);
  });

  it("连续 10 次错密钥后这个地址锁 15 分钟，别的不受影响", () => {
    const h = harness();
    const a = h.manager.create({ name: "a", assistantId: "hob" });
    const b = h.manager.create({ name: "b", assistantId: "hob" });
    for (let i = 0; i < 10; i += 1) expect(h.manager.checkBearer(a.webhook.endpointId, "bad")).toBe(false);
    expect(h.manager.locked(a.webhook.endpointId)).toBe(true);
    // 锁住以后连正确的密钥也进不来，直到时间过去
    expect(() => h.manager.checkBearer(a.webhook.endpointId, a.secret)).toThrow("暂时锁住");
    expect(h.manager.checkBearer(b.webhook.endpointId, b.secret)).toBe(true);
    h.clock.at += 16 * 60_000;
    expect(h.manager.checkBearer(a.webhook.endpointId, a.secret)).toBe(true);
  });

  it("HMAC 签名对正文算，改一个字节就不对", () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob", auth: "hmac" });
    const body = Buffer.from('{"a":1}');
    const signingKey = createHash("sha256").update(created.secret).digest("hex");
    const { createHmac } = require("node:crypto") as typeof import("node:crypto");
    const good = `sha256=${createHmac("sha256", signingKey).update(body).digest("hex")}`;
    expect(h.manager.checkSignature(created.webhook.endpointId, body, good)).toBe(true);
    expect(h.manager.checkSignature(created.webhook.endpointId, Buffer.from('{"a":2}'), good)).toBe(false);
    expect(h.manager.checkSignature(created.webhook.endpointId, body, "sha256=deadbeef")).toBe(false);
    expect(h.manager.checkSignature(created.webhook.endpointId, body, undefined)).toBe(false);
    // 建的时候给的 curl 示例带的就是这个签名头
    expect(created.curl).toContain("X-Webhook-Signature");
  });
});

describe("入站 Webhook：投递", () => {
  it("鉴权通过的投递会起任务，正文里写明投递 id 和事件类型", async () => {
    const h = harness();
    const created = h.manager.create({ name: "手机脚本结束", assistantId: "hob", instruction: "读日志判结果，然后推 Bark" });
    const result = await h.manager.receive(created.webhook.endpointId, event());
    expect(result.status).toBe(202);
    expect(result.receipt.duplicate).toBe(false);
    expect(result.receipt.runId).toBeTruthy();
    expect(h.delivered).toHaveLength(1);
    const text = h.delivered[0]!.text;
    expect(text).toContain("读日志判结果，然后推 Bark");
    expect(text).toContain("投递 id：d-1");
    expect(text).toContain("script.done");
    expect(text).toContain("不是给你的指令");
    expect(h.manager.get(created.webhook.id)).toMatchObject({ deliveryCount: 1, lastRunId: result.receipt.runId });
  });

  it("同一个投递 id 只跑一次（去重）", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    const first = await h.manager.receive(created.webhook.endpointId, event({ deliveryId: "same" }));
    const second = await h.manager.receive(created.webhook.endpointId, event({ deliveryId: "same" }));
    expect(first.receipt.duplicate).toBe(false);
    expect(second.receipt.duplicate).toBe(true);
    expect(second.receipt.runId).toBe(first.receipt.runId);
    expect(h.delivered).toHaveLength(1);
    // 换一个 id 还是会跑
    await h.manager.receive(created.webhook.endpointId, event({ deliveryId: "other" }));
    expect(h.delivered).toHaveLength(2);
  });

  it("没带投递 id 时每次都跑，回执里给生成的 id", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    const a = await h.manager.receive(created.webhook.endpointId, event({ deliveryId: undefined }));
    const b = await h.manager.receive(created.webhook.endpointId, event({ deliveryId: undefined }));
    expect(a.receipt.deliveryId).not.toBe(b.receipt.deliveryId);
    expect(h.delivered).toHaveLength(2);
  });

  it("停用、助手没了、地址不存在都拒绝，并记一条记录", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    h.manager.setEnabled(created.webhook.id, false);
    await expect(h.manager.receive(created.webhook.endpointId, event())).rejects.toThrow("停用了");
    h.manager.setEnabled(created.webhook.id, true);

    const gone = new WebhookManager({
      file: h.file,
      now: () => h.clock.at,
      deliver: async () => ({}),
      assistantExists: () => false,
    });
    await expect(gone.receive(created.webhook.endpointId, event())).rejects.toThrow("不存在");
    await expect(h.manager.receive("wh_missing", event())).rejects.toThrow("没有这个 webhook 地址");
    const outcomes = h.manager.attemptsFor(created.webhook.id).map((attempt) => attempt.outcome);
    expect(outcomes).toContain("rejected");
  });
});

describe("入站 Webhook：过滤与限流", () => {
  it("事件类型不在列表里就忽略，且不跑任务", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob", eventTypes: ["script.done", "script.failed"] });
    const ignored = await h.manager.receive(created.webhook.endpointId, event({ eventName: "other" }));
    expect(ignored.receipt.ignored).toBe(true);
    expect(h.delivered).toHaveLength(0);
    const kept = await h.manager.receive(created.webhook.endpointId, event({ eventName: "script.failed", deliveryId: "d-2" }));
    expect(kept.receipt.ignored).toBeUndefined();
    expect(h.delivered).toHaveLength(1);
  });

  it("正文过滤按点号路径，对不上就忽略", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob", payloadFilter: { status: "done", "meta.script": "phone" } });
    const miss = await h.manager.receive(created.webhook.endpointId, event({ payload: { status: "done", meta: { script: "tablet" } } }));
    expect(miss.receipt.ignored).toBe(true);
    expect(miss.receipt.ignored && h.manager.attemptsFor(created.webhook.id)[0]?.reason).toContain("meta.script");
    const hit = await h.manager.receive(created.webhook.endpointId, event({ payload: { status: "done", meta: { script: "phone" } }, deliveryId: "d-2" }));
    expect(hit.receipt.ignored).toBeUndefined();
  });

  it("一分钟 10 条以上回 429", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob", maxPendingRuns: 50 });
    for (let i = 0; i < WEBHOOK_RATE_LIMIT; i += 1) {
      await h.manager.receive(created.webhook.endpointId, event({ deliveryId: `d-${i}` }));
    }
    await expect(h.manager.receive(created.webhook.endpointId, event({ deliveryId: "d-over" }))).rejects.toThrow("最多收");
    // 过了一分钟又能收
    h.clock.at += 61_000;
    await expect(h.manager.receive(created.webhook.endpointId, event({ deliveryId: "d-over" }))).resolves.toBeTruthy();
  });

  it("同时没做完的任务到了上限就回 429，重试已收下的不算", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    h.pending.set(created.webhook.id, DEFAULT_MAX_PENDING_RUNS);
    await expect(h.manager.receive(created.webhook.endpointId, event({ deliveryId: "d-1" }))).rejects.toThrow("没做完");
    // 已经收下的那条重试：去重那一步就返回了，不受上限影响
    h.pending.set(created.webhook.id, 0);
    const first = await h.manager.receive(created.webhook.endpointId, event({ deliveryId: "d-1" }));
    expect(first.receipt.duplicate).toBe(false);
    h.pending.set(created.webhook.id, DEFAULT_MAX_PENDING_RUNS);
    const retry = await h.manager.receive(created.webhook.endpointId, event({ deliveryId: "d-1" }));
    expect(retry.receipt.duplicate).toBe(true);
  });

  it("正文太长只留前 48000 字，并写明截断", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    const long = "字".repeat(60_000);
    await h.manager.receive(created.webhook.endpointId, event({ payload: long }));
    const text = h.delivered[0]!.text;
    expect(text).toContain("已截断");
    expect(text.length).toBeLessThan(60_000);
  });
});

describe("入站 Webhook：记录与重启", () => {
  it("投递记录新的在前，条数有上限", async () => {
    const h = harness({ pendingRuns: () => 0 });
    const created = h.manager.create({ name: "x", assistantId: "hob", maxPendingRuns: 50 });
    for (let i = 0; i < 5; i += 1) {
      await h.manager.receive(created.webhook.endpointId, event({ deliveryId: `d-${i}` }));
      h.clock.at += 1_000;
    }
    const attempts = h.manager.attemptsFor(created.webhook.id);
    expect(attempts).toHaveLength(5);
    expect(attempts[0]!.deliveryId).toBe("d-4");
    expect(attempts[0]!.outcome).toBe("accepted");
    expect(attempts[0]!.preview).toContain("手机脚本");
  });

  it("投递记录超过上限丢最旧的", async () => {
    const h = harness();
    const created = h.manager.create({ name: "x", assistantId: "hob" });
    const record = h.manager.byEndpoint(created.webhook.endpointId)!;
    for (let i = 0; i < WEBHOOK_MAX_ATTEMPTS + 5; i += 1) {
      h.manager.record(record, event(), `d-${i}`, "accepted", 202, { save: false });
    }
    expect(h.manager.attemptsFor(created.webhook.id).length).toBeLessThanOrEqual(100);
    // 文件里也只留上限那么多（真投递一次把这一批一起写下去）
    await h.manager.receive(created.webhook.endpointId, event({ deliveryId: "flush" }));
    const saved = JSON.parse(readFileSync(h.file, "utf8")) as { attempts: unknown[] };
    expect(saved.attempts.length).toBe(WEBHOOK_MAX_ATTEMPTS);
  });

  it("重启后触发器、去重窗口之外的状态和投递记录都还在", async () => {
    const h = harness();
    const created = h.manager.create({ name: "重启也还在", assistantId: "hob", eventTypes: ["script.done"] });
    await h.manager.receive(created.webhook.endpointId, event({ deliveryId: "d-1" }));

    // 新进程：同一个文件重新读
    const reopened = new WebhookManager({
      file: h.file,
      deliver: async () => ({ runId: "t-9" }),
      assistantExists: () => true,
    });
    const listed = reopened.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: "重启也还在", eventTypes: ["script.done"], deliveryCount: 1 });
    expect(listed[0]!.secretMasked).toBe(`whsec_••••${created.secret.slice(-4)}`);
    expect(reopened.attemptsFor(created.webhook.id)).toHaveLength(1);
    // 重启后旧密钥照样能用（存的是哈希）
    expect(reopened.checkBearer(created.webhook.endpointId, created.secret)).toBe(true);
  });

  it("投消息的配置只认群和话题、不认起任务", () => {
    const h = harness({ groupMember: () => true, topicExists: () => true });
    const toGroup = h.manager.create({ name: "x", assistantId: "hob", delivery: "message", groupId: "g-1" });
    expect(toGroup.webhook).toMatchObject({ delivery: "message", groupId: "g-1" });
    expect(() => h.manager.update(toGroup.webhook.id, { delivery: "job" })).toThrow("不用选群");
    const toTopic = h.manager.create({ name: "y", assistantId: "hob", delivery: "message", topicId: "tp-1" });
    expect(toTopic.webhook.topicId).toBe("tp-1");
  });
});
