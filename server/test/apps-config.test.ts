// 应用的启动配置：解析、环境变量覆盖、写错就报哪一项，以及写回 config.json 不抹掉 apps。
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashPassword } from "../src/password.ts";
import { loadConfig, parseAppsConfig, setPassword } from "../src/config.ts";

let home: string | undefined;
afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); home = undefined; });

describe("应用的启动配置", () => {
  it("什么都不写：端口不写（Hob 端口 + 1 在启动时算）、没有地址、不同源", () => {
    expect(parseAppsConfig(undefined, {})).toEqual({ sameOrigin: false });
  });

  it("文件里的端口和地址；环境变量优先", () => {
    expect(parseAppsConfig({ port: 31000, url: "https://apps.example.com" }, {})).toEqual({ port: 31000, url: "https://apps.example.com", sameOrigin: false });
    expect(parseAppsConfig({ port: 31000 }, { HOB_APPS_PORT: "off" })).toEqual({ port: false, sameOrigin: false });
    expect(parseAppsConfig({}, { HOB_APPS_PORT: "31005", HOB_APPS_URL: "https://{app}.apps.example.com" })).toEqual({ port: 31005, url: "https://{app}.apps.example.com", sameOrigin: false });
    expect(parseAppsConfig({ sameOrigin: false }, { HOB_APPS_SAME_ORIGIN: "1" })).toEqual({ sameOrigin: true });
  });

  it("同源时端口和地址不用，不报错", () => {
    expect(parseAppsConfig({ sameOrigin: true, url: "https://apps.example.com" }, {})).toEqual({ sameOrigin: true });
  });

  it("写错了就报出是哪一项、该怎么写", () => {
    expect(() => parseAppsConfig({ port: "abc" }, {})).toThrow(/apps\.port/);
    expect(() => parseAppsConfig({ url: "ftp://apps.example.com" }, {})).toThrow(/http/);
    expect(() => parseAppsConfig({ url: "https://apps.{app}.example.com" }, {})).toThrow(/第一段/);
    expect(() => parseAppsConfig({ url: "https://apps.example.com/x/{app}" }, {})).toThrow(/第一段|路径/);
    expect(() => parseAppsConfig({ url: "https://{app}.example.com/{app}" }, {})).toThrow(/只能出现一次/);
    expect(() => parseAppsConfig({ url: "https://{app}.example.com/x" }, {})).toThrow(/路径/);
  });

  it("loadConfig 读出 apps，改密码写回去时 apps 还在", () => {
    home = mkdtempSync(join(tmpdir(), "hob-apps-cfg-"));
    mkdirSync(join(home, "system"), { recursive: true });
    writeFileSync(join(home, "system", "config.json"), JSON.stringify({
      passwordHash: hashPassword("old"),
      cookieSecret: "s",
      apps: { port: 31000, url: "https://{app}-apps.example.com" },
    }));
    const config = loadConfig(home, {});
    expect(config.apps).toEqual({ port: 31000, url: "https://{app}-apps.example.com", sameOrigin: false });
    setPassword(home, config, "new");
    const written = JSON.parse(readFileSync(join(home, "system", "config.json"), "utf8")) as { apps: unknown };
    expect(written.apps).toEqual({ port: 31000, url: "https://{app}-apps.example.com", sameOrigin: false });
  });
});
