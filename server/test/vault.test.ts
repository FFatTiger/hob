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
