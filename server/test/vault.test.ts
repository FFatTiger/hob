import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { seedBuiltinVault } from "../src/dev-team.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";

const hobs: ReturnType<typeof makeHob>[] = [];
afterEach(async () => {
  for (const hob of hobs.splice(0)) {
    await hob.runtime.plugins.close();
    hob.close();
  }
});

describe("built-in encrypted password vault", () => {
  it("stores credentials encrypted and exposes only the app protocol", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const save = host.credentialProvidersForPlugin("vault", "save")[0];
    const list = host.credentialProvidersForPlugin("vault", "list")[0];
    const secret = host.credentialProvidersForPlugin("vault", "secret")[0];
    const remove = host.credentialProvidersForPlugin("vault", "delete")[0];
    expect(save?.service).toBe("vault");
    expect(list?.service).toBe("vault");
    expect(remove?.service).toBe("vault");
    const password = "vault-only-password-9f2c";
    const saved = await host.callCredential(save!, { name: "Example 论坛", uris: ["https://forum.example.test/login"], username: "person@example.test", password, folder: "论坛" });
    expect(saved.id).toEqual(expect.any(String));
    const listed = await host.callCredential(list!, {});
    expect(JSON.stringify(listed)).not.toContain(password);
    expect(listed.logins).toMatchObject([{ name: "Example 论坛", username: "person@example.test", folder: "论坛", hasPassword: true }]);
    expect(await host.callCredential(secret!, { id: saved.id })).toEqual({ username: "person@example.test", password });
    const vaultPath = join(hob.home, "plugin-data/vault/vault.json");
    expect(existsSync(vaultPath)).toBe(true);
    expect(readFileSync(vaultPath, "utf8")).not.toContain(password);
    expect(statSync(vaultPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(hob.home, "plugin-data/vault/vault.key")).mode & 0o777).toBe(0o600);
    await host.callCredential(remove!, { id: saved.id });
    expect((await host.callCredential(list!, {})).logins).toEqual([]);
  });

  it("keeps notes in the entry, hands them to secret, and never to list", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const save = host.credentialProvidersForPlugin("vault", "save")[0]!;
    const list = host.credentialProvidersForPlugin("vault", "list")[0]!;
    const secret = host.credentialProvidersForPlugin("vault", "secret")[0]!;
    const base = { name: "Example 论坛", uris: ["https://forum.example.test"], username: "person@example.test" };
    const saved = await host.callCredential(save, { ...base, password: "vault-password", notes: "工作用；恢复码 1234" });
    expect(await host.callCredential(secret, { id: saved.id })).toEqual({ username: "person@example.test", password: "vault-password", notes: "工作用；恢复码 1234" });
    const listed = await host.callCredential(list, {});
    expect(JSON.stringify(listed)).not.toContain("恢复码");
    // 不给 notes 就保留原来的；给空字符串就清掉
    await host.callCredential(save, { ...base, id: saved.id, password: "new-password" });
    expect((await host.callCredential(secret, { id: saved.id })).notes).toBe("工作用；恢复码 1234");
    await host.callCredential(save, { ...base, id: saved.id, password: "new-password", notes: "" });
    expect((await host.callCredential(secret, { id: saved.id })).notes).toBeUndefined();
  });

  it("supports optional totp create, preserve, update, and clear without exposing it in list", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const save = host.credentialProvidersForPlugin("vault", "save")[0]!;
    const list = host.credentialProvidersForPlugin("vault", "list")[0]!;
    const secret = host.credentialProvidersForPlugin("vault", "secret")[0]!;
    const base = { name: "Example 论坛", uris: ["https://forum.example.test"], username: "person@example.test" };
    const saved = await host.callCredential(save, { ...base, password: "vault-password", totp: "JBSWY3DPEHPK3PXP" });
    expect(await host.callCredential(secret, { id: saved.id })).toEqual({ username: "person@example.test", password: "vault-password", totp: "JBSWY3DPEHPK3PXP" });
    const listed = await host.callCredential(list, {});
    expect(listed.logins).toMatchObject([{ id: saved.id, hasPassword: true, hasTotp: true }]);
    expect(JSON.stringify(listed)).not.toContain("JBSWY3DPEHPK3PXP");

    // 省略 totp 保留已有值
    await host.callCredential(save, { ...base, id: saved.id, password: "new-password" });
    expect((await host.callCredential(secret, { id: saved.id })).totp).toBe("JBSWY3DPEHPK3PXP");

    // 传新值覆盖
    await host.callCredential(save, { ...base, id: saved.id, password: "new-password", totp: "KRSXG5CTMVRXEZLU" });
    expect((await host.callCredential(secret, { id: saved.id })).totp).toBe("KRSXG5CTMVRXEZLU");

    // 传空字符串清空已有值
    await host.callCredential(save, { ...base, id: saved.id, password: "new-password", totp: "" });
    expect((await host.callCredential(secret, { id: saved.id })).totp).toBeUndefined();
    expect((await host.callCredential(list, {})).logins).toMatchObject([{ id: saved.id, hasTotp: false }]);
  });

  it("stores passkeys with the login (encrypted), lists only that there are some, hands them to secret, and merges on save by credentialId", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const save = host.credentialProvidersForPlugin("vault", "save")[0]!;
    const list = host.credentialProvidersForPlugin("vault", "list")[0]!;
    const secret = host.credentialProvidersForPlugin("vault", "secret")[0]!;
    // 三个角色都声明了 passkeys： true，才算支持通行密钥
    expect(host.supportsPasskeys("vault")).toBe(true);
    expect(host.supportsPasskeys("github")).toBe(false);
    const base = { name: "Example 钥匙站", uris: ["https://passkey.example.test"], username: "person@example.test" };
    const first = { credentialId: "cGFzc2tleS0x", rpId: "passkey.example.test", userHandle: "cGVyc29u", keyValue: "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg", counter: 1, discoverable: true, userName: "person@example.test" };
    const second = { credentialId: "cGFzc2tleS0y", rpId: "example.test", userHandle: "", keyValue: "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQh", counter: 0, discoverable: false };
    const saved = await host.callCredential(save, { ...base, password: "vault-password", passkeys: [first] });
    expect(await host.callCredential(secret, { id: saved.id })).toEqual({ username: "person@example.test", password: "vault-password", passkeys: [first] });
    const listed = await host.callCredential(list, {});
    expect(listed.logins).toMatchObject([{ id: saved.id, hasPassword: true, hasPasskey: true, rpIds: ["passkey.example.test"] }]);
    expect(JSON.stringify(listed)).not.toContain(first.keyValue);
    expect(readFileSync(join(hob.home, "plugin-data/vault/vault.json"), "utf8")).not.toContain(first.keyValue);

    // 不给 passkeys 保留原来的；新加一把；同一把只改 counter（别的字段保留）
    await host.callCredential(save, { ...base, id: saved.id, password: "vault-password", notes: "工作号" });
    expect((await host.callCredential(secret, { id: saved.id })).passkeys).toEqual([first]);
    await host.callCredential(save, { ...base, id: saved.id, password: "vault-password", passkeys: [second] });
    expect((await host.callCredential(secret, { id: saved.id })).passkeys).toEqual([first, second]);
    await host.callCredential(save, { ...base, id: saved.id, password: "vault-password", passkeys: [{ credentialId: first.credentialId, rpId: first.rpId, userHandle: first.userHandle, keyValue: first.keyValue, counter: 2, discoverable: true }] });
    expect((await host.callCredential(secret, { id: saved.id })).passkeys).toEqual([{ ...first, counter: 2 }, second]);
    expect((await host.callCredential(secret, { id: saved.id })).notes).toBe("工作号");
    expect((await host.callCredential(list, {})).logins[0]).toMatchObject({ hasPasskey: true, rpIds: ["example.test", "passkey.example.test"] });
    // 形状不对的拒掉
    await expect(host.callCredential(save, { ...base, id: saved.id, password: "vault-password", passkeys: [{ credentialId: "", rpId: "x", userHandle: "", keyValue: "k", counter: -1, discoverable: true }] })).rejects.toThrow();

    // 界面用的读密码接口不带通行密钥（私钥只在 Hob 出示时经过内存）
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0]!, "content-type": "application/json" };
    const viaApi = await app.request("/api/plugins/vault/logins/secret", { method: "POST", headers, body: JSON.stringify({ service: "vault", id: saved.id }) });
    expect(await viaApi.json()).toEqual({ username: "person@example.test", password: "vault-password", notes: "工作号" });
    const apiList = await (await app.request("/api/plugins/vault/logins", { headers })).json();
    expect(apiList.logins[0]).toMatchObject({ id: saved.id, hasPasskey: true });
    const view = await (await app.request("/api/plugins", { headers })).json();
    expect(view.plugins.find((item: { plugin: { id: string } }) => item.plugin.id === "vault")).toMatchObject({ supportsPasskeys: true, plugin: { usePasskeys: false } });
    const patched = await app.request("/api/plugins/vault", { method: "PATCH", headers, body: JSON.stringify({ usePasskeys: true }) });
    expect((await patched.json()).plugin.usePasskeys).toBe(true);
    expect(host.usesPasskeys("vault")).toBe(true);
    expect((await app.request("/api/plugins/vault", { method: "PATCH", headers, body: JSON.stringify({ usePasskeys: "on" }) })).status).toBe(400);
  });

  it("save_login card has an optional totp field, saves it, and hides the secret in the result card", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const service = host.credentialProvidersForPlugin("vault", "save")[0]!.service;
    const list = host.credentialProvidersForPlugin("vault", "list")[0]!;
    const secret = host.credentialProvidersForPlugin("vault", "secret")[0]!;
    const card = await host.call("vault", service, "save_login", { name: "示例站", url: "https://example.test", username: "person" });
    const shown = JSON.stringify((card as { _meta?: Record<string, unknown> })._meta?.["hob/card"]);
    expect(shown).toContain('"name":"totp"');
    expect(shown).toContain('"input_type":"password"');
    const submitted = await host.call("vault", service, "save_login_submit", { card_id: "card-1", action: { name: "save", form_value: { name: "示例站", url: "https://example.test", username: "person", password: "card-password", totp: "JBSWY3DPEHPK3PXP", folder: "__no_folder__", notes: "" } } });
    const submittedCard = JSON.stringify((submitted as { _meta?: Record<string, unknown> })._meta?.["hob/card"]);
    expect(submittedCard).toContain("两步验证");
    expect(submittedCard).toContain("已填写");
    expect(submittedCard).not.toContain("JBSWY3DPEHPK3PXP");
    const [login] = (await host.callCredential(list, {})).logins as { id: string; hasTotp: boolean }[];
    expect(login?.hasTotp).toBe(true);
    expect(JSON.stringify(await host.callCredential(list, {}))).not.toContain("JBSWY3DPEHPK3PXP");
    expect(await host.callCredential(secret, { id: login!.id })).toMatchObject({ username: "person", password: "card-password", totp: "JBSWY3DPEHPK3PXP" });
  });

  it("save_login card has an optional notes field and saves what the user wrote", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const service = host.credentialProvidersForPlugin("vault", "save")[0]!.service;
    const list = host.credentialProvidersForPlugin("vault", "list")[0]!;
    const secret = host.credentialProvidersForPlugin("vault", "secret")[0]!;
    const card = await host.call("vault", service, "save_login", { name: "示例站", url: "https://example.test", username: "person", notes: "这是做什么用的" });
    const shown = JSON.stringify((card as { _meta?: Record<string, unknown> })._meta?.["hob/card"]);
    expect(shown).toContain('"name":"notes"');
    expect(shown).toContain("multiline_text");
    expect(shown).toContain("这是做什么用的");
    const submitted = await host.call("vault", service, "save_login_submit", { card_id: "card-1", action: { name: "save", form_value: { name: "示例站", url: "https://example.test", username: "person", password: "card-password", folder: "__no_folder__", notes: "卡片里写的备注" } } });
    expect(JSON.stringify((submitted as { _meta?: Record<string, unknown> })._meta?.["hob/card"])).toContain("卡片里写的备注");
    const [login] = (await host.callCredential(list, {})).logins as { id: string }[];
    expect(await host.callCredential(secret, { id: login!.id })).toMatchObject({ username: "person", password: "card-password", notes: "卡片里写的备注" });
    expect(JSON.stringify(await host.callCredential(list, {}))).not.toContain("卡片里写的备注");
  });

  it("serves credential detail actions through the authenticated API", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0]!, "content-type": "application/json" };
    const listed = await app.request("/api/plugins/vault/logins", { headers });
    expect(listed.status).toBe(200);
    expect((await listed.json()).logins).toEqual([]);
    const saved = await app.request("/api/plugins/vault/logins", { method: "POST", headers, body: JSON.stringify({ service: "vault", name: "网站", uris: ["https://example.test"], username: "person@example.test", password: "api-secret", notes: "恢复码 5678" }) });
    expect(saved.status).toBe(200);
    const id = (await saved.json()).id as string;
    const secret = await app.request("/api/plugins/vault/logins/secret", { method: "POST", headers, body: JSON.stringify({ service: "vault", id }) });
    expect(await secret.json()).toEqual({ username: "person@example.test", password: "api-secret", notes: "恢复码 5678" });
    const listedAgain = await app.request("/api/plugins/vault/logins", { headers });
    expect(JSON.stringify(await listedAgain.json())).not.toContain("恢复码");

    const badTotp = await app.request("/api/plugins/vault/logins", { method: "POST", headers, body: JSON.stringify({ service: "vault", name: "网站", uris: ["https://example.test"], username: "person@example.test", password: "api-secret", totp: 123 }) });
    expect(badTotp.status).toBe(400);

    const withTotp = await app.request("/api/plugins/vault/logins", { method: "POST", headers, body: JSON.stringify({ id, service: "vault", name: "网站", uris: ["https://example.test"], username: "person@example.test", password: "api-secret", totp: "JBSWY3DPEHPK3PXP" }) });
    expect(withTotp.status).toBe(200);
    expect(await (await app.request("/api/plugins/vault/logins/secret", { method: "POST", headers, body: JSON.stringify({ service: "vault", id }) })).json()).toEqual({ username: "person@example.test", password: "api-secret", totp: "JBSWY3DPEHPK3PXP", notes: "恢复码 5678" });
    const listWithTotp = await (await app.request("/api/plugins/vault/logins", { headers })).json();
    expect(listWithTotp.logins).toMatchObject([{ id, hasTotp: true }]);
    expect(JSON.stringify(listWithTotp)).not.toContain("JBSWY3DPEHPK3PXP");

    // 省略 totp 时保留已有值
    await app.request("/api/plugins/vault/logins", { method: "POST", headers, body: JSON.stringify({ id, service: "vault", name: "网站", uris: ["https://example.test"], username: "person@example.test", password: "api-secret" }) });
    expect(await (await app.request("/api/plugins/vault/logins/secret", { method: "POST", headers, body: JSON.stringify({ service: "vault", id }) })).json()).toMatchObject({ totp: "JBSWY3DPEHPK3PXP" });

    // 传空字符串清空 totp
    await app.request("/api/plugins/vault/logins", { method: "POST", headers, body: JSON.stringify({ id, service: "vault", name: "网站", uris: ["https://example.test"], username: "person@example.test", password: "api-secret", totp: "" }) });
    expect((await (await app.request("/api/plugins/vault/logins/secret", { method: "POST", headers, body: JSON.stringify({ service: "vault", id }) })).json()).totp).toBeUndefined();
    expect((await (await app.request("/api/plugins/vault/logins", { headers })).json()).logins).toMatchObject([{ id, hasTotp: false }]);

    const removed = await app.request(`/api/plugins/vault/logins/${id}?service=vault`, { method: "DELETE", headers });
    expect(removed.status).toBe(200);
  });

  it("normalizes saved URLs to site root and updates existing same-site same-username login instead of duplicating", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const service = host.credentialProvidersForPlugin("vault", "save")[0]!.service;
    const save = host.credentialProvidersForPlugin("vault", "save")[0]!;
    const list = host.credentialProvidersForPlugin("vault", "list")[0]!;
    const secret = host.credentialProvidersForPlugin("vault", "secret")[0]!;

    // 1. 抓取保存路径（如在某个包的设置页登录）：新建时网址只存根，不存具体页面路径
    const first = await host.callCredential(save, {
      name: "registry.example.test",
      uris: ["https://registry.example.test/packages/demo/settings"],
      username: "alice",
      password: "first-password",
      folder: "工作",
      notes: "发布权限",
    });
    expect((await host.callCredential(list, {})).logins).toMatchObject([
      { id: first.id, name: "registry.example.test", username: "alice", uris: ["https://registry.example.test"] },
    ]);

    // 2. 随后助手再出 save_login 卡片：名称不同、带另一个子路径，应该预填根网址且提交后更新同一条，不新建
    const card = await host.call("vault", service, "save_login", {
      name: "Example 包仓库",
      url: "https://registry.example.test/settings/tokens",
      username: "alice",
    });
    expect(JSON.stringify((card as { _meta?: Record<string, unknown> })._meta?.["hob/card"])).toContain('"default_value":"https://registry.example.test"');

    await host.call("vault", service, "save_login_submit", {
      card_id: "card-dup",
      action: {
        name: "save",
        form_value: {
          name: "Example 包仓库",
          url: "https://registry.example.test/settings/tokens",
          username: "alice",
          password: "second-password",
          folder: "__no_folder__",
          notes: "",
        },
      },
    });
    const logins = (await host.callCredential(list, {})).logins as Array<{ id: string; name: string; username: string; uris: string[]; folder?: string }>;
    expect(logins).toHaveLength(1);
    expect(logins[0]).toMatchObject({ id: first.id, username: "alice", uris: ["https://registry.example.test"], folder: "工作" });
    expect(await host.callCredential(secret, { id: first.id })).toMatchObject({
      username: "alice",
      password: "second-password",
      notes: "发布权限",
    });

    // 非默认端口保留 scheme + host + port
    await host.callCredential(save, {
      name: "内网服务",
      uris: ["http://127.0.0.1:8080/packages/demo/settings"],
      username: "alice",
      password: "port-password",
    });
    const withPort = ((await host.callCredential(list, {})).logins as Array<{ id: string; uris: string[] }>).find((item) => item.id !== first.id);
    expect(withPort?.uris).toEqual(["http://127.0.0.1:8080"]);

    // 反向顺序：save_login 卡片先存（带子路径），随后抓取路径存同网站同用户名，也合并为一条
    await host.call("vault", service, "save_login_submit", {
      card_id: "card-reverse",
      action: {
        name: "save",
        form_value: {
          name: "反向站",
          url: "https://reverse.example.test/packages/a",
          username: "bob",
          password: "p1",
          folder: "__no_folder__",
          notes: "",
        },
      },
    });
    await host.callCredential(save, {
      name: "reverse.example.test",
      uris: ["https://reverse.example.test/login"],
      username: "bob",
      password: "p2",
    });
    const bobs = ((await host.callCredential(list, {})).logins as Array<{ id: string; username: string; uris: string[] }>).filter((item) => item.username === "bob");
    expect(bobs).toHaveLength(1);
    expect(bobs[0]!.uris).toEqual(["https://reverse.example.test"]);
    expect(await host.callCredential(secret, { id: bobs[0]!.id })).toMatchObject({ password: "p2" });

    // 按现行匹配规则：已存子域名不匹配父域名，不合并
    await host.call("vault", service, "save_login_submit", {
      card_id: "card-sub",
      action: { name: "save", form_value: { name: "子站", url: "https://sub.example.test/a", username: "sub-user", password: "p1", folder: "__no_folder__", notes: "" } },
    });
    await host.callCredential(save, { name: "主站", uris: ["https://example.test/login"], username: "sub-user", password: "p2" });
    const subUsers = ((await host.callCredential(list, {})).logins as Array<{ username: string }>).filter((item) => item.username === "sub-user");
    expect(subUsers).toHaveLength(2);
  });

  it("seeds once and does not reinstall after the user removes it", () => {
    const hob = makeHob(); hobs.push(hob);
    seedBuiltinVault(hob.runtime.plugins.store);
    expect(hob.runtime.plugins.store.get("vault")).toMatchObject({ source: "builtin", enabled: true });
    expect(JSON.parse(readFileSync(join(hob.home, "system/seeded.json"), "utf8"))).toMatchObject({ vault: true });
    hob.runtime.plugins.store.remove("vault");
    seedBuiltinVault(hob.runtime.plugins.store);
    expect(() => hob.runtime.plugins.store.get("vault")).toThrow("插件 vault 未安装");
  });

  it("moves an installed built-in vault to the version Hob ships, keeping its settings", () => {
    const hob = makeHob(); hobs.push(hob);
    const store = hob.runtime.plugins.store;
    seedBuiltinVault(store);
    const shipped = store.get("vault").version;
    const docPath = join(hob.home, "system/plugins.json");
    const doc = JSON.parse(readFileSync(docPath, "utf8"));
    const entry = doc.plugins.find((plugin: { id: string }) => plugin.id === "vault");
    entry.version = "0.9.0"; entry.enabled = false;
    writeFileSync(docPath, JSON.stringify(doc));
    seedBuiltinVault(store);
    expect(store.get("vault")).toMatchObject({ version: shipped, enabled: false });
  });
});
