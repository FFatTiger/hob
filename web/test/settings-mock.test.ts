import { describe, expect, it } from "vitest";
import { createMock } from "../src/mock.ts";

describe("设置演示模式", () => {
  it("后台开关、主动联系和动态的逐字段补丁保留其他项", async () => {
    const api = createMock();
    const before = await api.settings();
    const first = await api.putSettings(before.revision, { general: { background: { followUp: false }, proactive: { intervalMinutes: 120 }, feed: { dailyLimit: 10 } } });
    const next = await api.putSettings(first.revision, { general: { background: { topicName: false }, proactive: { dailyLimit: 5 }, feed: { searchBudget: 60 } } });
    expect(next.settings.general.background).toMatchObject({ followUp: false, topicName: false });
    expect(next.settings.general.proactive).toMatchObject({ ...before.settings.general.proactive, intervalMinutes: 120, dailyLimit: 5 });
    expect(next.settings.general.feed).toMatchObject({ ...before.settings.general.feed, dailyLimit: 10, searchBudget: 60 });
  });
  it("记忆提供者和其他设置共用 revision", async () => {
    const api = createMock();
    const memory = await api.memory();
    const changed = await api.putMemory(memory.revision, "off");
    const settings = await api.settings();
    expect(settings.revision).toBe(changed.revision);
    const saved = await api.putSettings(settings.revision, { work: { maxJobs: 3 } });
    expect((await api.memory()).revision).toBe(saved.revision);
  });

  it("助手规则可新增并校验空内容、超长和重复内容", async () => {
    const api = createMock();
    const original = await api.profile("hob");
    await expect(api.patchAssistant("hob", { rule: { text: " " } })).rejects.toThrow("规则内容不能为空");
    await expect(api.patchAssistant("hob", { rule: { text: "长".repeat(1001) } })).rejects.toThrow("规则内容不能为空");
    await expect(api.patchAssistant("hob", { rule: { text: original.rules[0].text } })).rejects.toThrow("规则内容已存在");
    const result = await api.patchAssistant("hob", { rule: { text: "  发布前先问我  " } });
    expect(result?.rule).toMatchObject({ text: "发布前先问我" });
    expect((await api.profile("hob")).rules.at(-1)).toMatchObject({ text: "发布前先问我" });
  });

  it("助手规则可编辑并拒绝重复内容", async () => {
    const api = createMock();
    const profile = await api.profile("hob");
    const rule = profile.rules[0];
    await api.patchAssistant("hob", { rule: { id: rule.id, text: "新的规则" } });
    expect((await api.profile("hob")).rules[0]).toMatchObject({ text: "新的规则" });
    await expect(api.patchAssistant("hob", { rule: { id: rule.id, text: profile.rules[1].text } })).rejects.toThrow("规则内容已存在");
  });

  it("记忆四选一支持 fail-closed 切换、Kioku 手动保存与本机多配置导入", async () => {
    const api = createMock();
    const initial = await api.memory();
    expect(initial.provider).toBe("local");
    // 未配置 Kioku / Lore 时拒绝直接切换
    await expect(api.putMemory(initial.revision, "kioku")).rejects.toThrow("Kioku 尚未配置完成");
    await expect(api.putMemory(initial.revision, "lore")).rejects.toThrow("Lore 尚未配置");

    // 探测与保存 URL 校验与服务端对齐（禁非法协议/非 URL/userinfo/query/公网明文 http；放行局域网与 Tailscale）
    expect(await api.kiokuTest({ baseUrl: "http://kioku.example.com", apiKey: "kk_test" })).toEqual({
      ok: false,
      reason: "insecure_http",
    });
    expect(await api.kiokuTest({ baseUrl: "http://127.0.0.1:18920" })).toEqual({
      ok: false,
      reason: "missing_key",
    });
    await expect(api.putKioku({ baseUrl: "not-a-url", apiKey: "kk_test" })).rejects.toThrow("不是合法的 URL");
    await expect(api.putKioku({ baseUrl: "ftp://127.0.0.1:18920", apiKey: "kk_test" })).rejects.toThrow("必须是 http(s)");
    await expect(api.putKioku({ baseUrl: "http://user:pass@127.0.0.1:18920", apiKey: "kk_test" })).rejects.toThrow("用户名、密码");
    await expect(api.putKioku({ baseUrl: "http://127.0.0.1:18920?x=1", apiKey: "kk_test" })).rejects.toThrow("查询参数");
    for (const localUrl of [
      "http://[::1]:18920",
      "http://172.16.0.5:18920",
      "http://100.64.0.1:18920",
      "http://mybox.local:18920",
      "http://mybox.ts.net:18920",
    ]) {
      expect((await api.kiokuTest({ baseUrl: localUrl, apiKey: "kk_test" })).ok).toBe(true);
    }

    // 保存 Kioku 配置并切换
    const configured = await api.putKioku({ baseUrl: "http://127.0.0.1:18920", apiKey: "kk_secret_demo" });
    expect(configured.kioku).toMatchObject({
      configured: true,
      baseUrl: "http://127.0.0.1:18920",
      keyConfigured: true,
      canWrite: true,
    });
    // 换地址且不传 Key 会清空旧 Key
    const changedUrl = await api.putKioku({ baseUrl: "https://kioku.example.com" });
    expect(changedUrl.kioku.configured).toBe(false);
    expect(changedUrl.kioku.keyConfigured).toBe(false);

    // 从本机配置导入多 profile 中的指定项
    const imports = await api.kiokuImport();
    expect(imports.found).toBe(true);
    expect(imports.items.length).toBeGreaterThanOrEqual(2);
    const imported = await api.importKioku("cloud");
    expect(imported.kioku).toMatchObject({
      configured: true,
      baseUrl: "https://kioku.example.com",
      keyConfigured: true,
    });

    // 切到 Kioku，技能接口中 loreActive 应为 false
    const onKioku = await api.putMemory(imported.revision, "kioku");
    expect(onKioku.provider).toBe("kioku");
    expect((await api.skills()).loreActive).toBe(false);

    // 导入 Lore 并切到 Lore，技能接口中 loreActive 变为 true
    const withLore = await api.importLore();
    const onLore = await api.putMemory(withLore.revision, "lore");
    expect(onLore.provider).toBe("lore");
    expect((await api.skills()).loreActive).toBe(true);

    // 切回 local / off 均同步 revision
    const onLocal = await api.putMemory(onLore.revision, "local");
    expect(onLocal.provider).toBe("local");
    const onOff = await api.putMemory(onLocal.revision, "off");
    expect(onOff.provider).toBe("off");
    expect((await api.settings()).revision).toBe(onOff.revision);
  });

  it("Kioku 设备码授权 mock 流支持轮询批准、取消且不回传明文 Key", async () => {
    const api = createMock();
    const started = await api.startKiokuDeviceAuth({ baseUrl: "http://127.0.0.1:18920" });
    expect(started.baseUrl).toBe("http://127.0.0.1:18920");
    expect(started.verificationUrl).toBe("http://127.0.0.1:18920/device");
    expect(started.userCode).toBeTruthy();

    // 首次轮询 pending，第二次 approved 并返回已配置的 MemoryConfig（不含明文 apiKey）
    expect(await api.pollKiokuDeviceAuth(started.id)).toEqual({ status: "pending" });
    const approved = await api.pollKiokuDeviceAuth(started.id);
    expect(approved.status).toBe("approved");
    if (approved.status === "approved") {
      expect(approved.memory.kioku.configured).toBe(true);
      expect(approved.memory.kioku.baseUrl).toBe("http://127.0.0.1:18920");
      expect("apiKey" in approved.memory.kioku).toBe(false);
    }

    // 取消流程后再查返回 404
    const second = await api.startKiokuDeviceAuth({ baseUrl: "https://kioku.example.com" });
    expect(await api.cancelKiokuDeviceAuth(second.id)).toEqual({ ok: true });
    await expect(api.pollKiokuDeviceAuth(second.id)).rejects.toThrow("授权流程不存在或已失效");
  });

  it("本地记忆迁入 Kioku 支持只读拦截与幂等迁移", async () => {
    const api = createMock();
    const initial = await api.memory();
    expect(initial.localMemory.remainingCount).toBeGreaterThan(0);

    // 只读 Key 拒绝迁入
    await api.putKioku({ baseUrl: "http://127.0.0.1:18920", apiKey: "readonly" });
    await expect(api.migrateLocalMemoryToKioku()).rejects.toThrow("没有写入权限");

    // 读写 Key 成功迁入，二次调用幂等跳过
    await api.putKioku({ baseUrl: "http://127.0.0.1:18920", apiKey: "kk_rw_demo" });
    const first = await api.migrateLocalMemoryToKioku();
    expect(first.imported).toBe(initial.localMemory.remainingCount);
    expect(first.failed).toBe(0);
    expect(first.localMemory.remainingCount).toBe(0);

    const second = await api.migrateLocalMemoryToKioku();
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(first.total);
    expect(second.localMemory.remainingCount).toBe(0);
  });

  it("消耗统计演示模式按时间范围返回日/月粒度与年度热力图", async () => {
    const api = createMock();
    const week = await api.usage("week");
    expect(week.range).toBe("week");
    expect(week.granularity).toBe("day");
    expect(typeof week.previousRequests).toBe("number");
    expect(week.heatmap?.length).toBeGreaterThan(30);
    expect(new Set(week.rows.map((r) => r.day)).size).toBeLessThanOrEqual(7);

    const all = await api.usage("all");
    expect(all.range).toBe("all");
    expect(all.granularity).toBe("month");
    expect(all.previousRequests).toBeUndefined();
    expect(all.firstDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(all.rows.every((r) => /^\d{4}-\d{2}$/.test(r.day))).toBe(true);
  });
});
