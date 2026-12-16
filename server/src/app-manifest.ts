// 应用清单（app.json）解析和校验：安装、更新、来源目录和发布共用这同一份校验。
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { isSemver } from "../../shared/plugin-version.ts";
import type { AppManifestView } from "../../shared/types.ts";
import { ICON_EXT } from "./app-icon.ts";
import { assertAllowedAppConfigKeys } from "./app-env.ts";
import { parseConfigSchema, validatePluginValues, type PluginConfig } from "./plugin-config.ts";

/** 应用 id：小写字母、数字和连字符，不超过 63 个字符，能直接当域名的一段。 */
export const APP_ID_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const ALLOWED_FIELDS = new Set([
  "id",
  "version",
  "name",
  "description",
  "icon",
  "run",
  "setup",
  "web",
  "autostart",
  "config",
  "minHobVersion",
  "license",
  "homepage",
]);

export interface AppManifest extends AppManifestView {
  config?: PluginConfig;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

let cachedHobVersion: string | undefined;

export function currentHobVersion(): string {
  if (cachedHobVersion) return cachedHobVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version) cachedHobVersion = pkg.version;
  } catch { /* fallback below */ }
  return cachedHobVersion ?? "0.0.0";
}

/** 校验应用目录内的相对路径（防止越界、URL 或符号链接逃出目录）。 */
export function resolveSafeAppPath(dir: string, raw: string, field: string): string {
  const rel = raw.trim();
  if (!rel) throw new Error(`${field} 不能为空`);
  if (/^[a-z][a-z0-9+.-]*:/i.test(rel) || rel.startsWith("//")) {
    throw new Error(`${field} 必须是应用目录内的相对路径，不能写网址`);
  }
  if (rel.includes("\\") || isAbsolute(rel) || /[?#\x00-\x1f]/.test(rel)) {
    throw new Error(`${field} 包含不安全的路径字符：${rel}`);
  }
  if (rel.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${field} 不能越出应用目录：${rel}`);
  }
  const base = resolve(dir);
  const target = resolve(base, `.${rel.startsWith("/") ? rel : `/${rel}`}`);
  if (target !== base && !target.startsWith(`${base}${sep}`)) {
    throw new Error(`${field} 越出了应用目录：${rel}`);
  }
  if (existsSync(dir)) {
    if (!existsSync(target)) throw new Error(`${field} 指的文件不存在：${rel}`);
    if (lstatSync(target).isSymbolicLink()) throw new Error(`${field} 不能是符号链接：${rel}`);
    const realBase = realpathSync(base);
    const realTarget = realpathSync(target);
    if (realTarget !== realBase && !realTarget.startsWith(`${realBase}${sep}`)) {
      throw new Error(`${field} 越出了应用目录：${rel}`);
    }
    if (!statSync(realTarget).isFile()) throw new Error(`${field} 必须指向一个普通文件：${rel}`);
  }
  return target;
}

/**
 * 解析并校验 app.json；传入 dir 时一并检查 icon 文件和静态网页的 index.html 是否存在且没有越界。
 */
export function parseAppManifest(raw: unknown, dir?: string): AppManifest {
  if (!isRecord(raw)) throw new Error("app.json 必须是 JSON 对象");
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_FIELDS.has(key)) throw new Error(`app.json 不认识字段：${key}`);
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id || !APP_ID_RE.test(id)) {
    throw new Error("app.json 的 id 只能包含小写字母、数字和连字符，长度 1–63 且首尾必须是字母或数字");
  }

  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!version || !isSemver(version)) {
    throw new Error("app.json 的 version 必须是合法的 semver 版本号（例如 1.0.0）");
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) throw new Error("app.json 的 name 必须是非空字符串");

  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  if (!description) throw new Error("app.json 的 description 必须是非空字符串");

  if (typeof raw.web !== "boolean") throw new Error("app.json 的 web 必须是布尔值（true 或 false）");
  if (typeof raw.autostart !== "boolean") throw new Error("app.json 的 autostart 必须是布尔值（true 或 false）");

  const license = typeof raw.license === "string" ? raw.license.trim() : "";
  if (!license) throw new Error("app.json 的 license 必须是非空字符串（例如 MIT）");

  let run: string | undefined;
  if (raw.run !== undefined) {
    if (typeof raw.run !== "string" || !raw.run.trim()) {
      throw new Error("app.json 的 run 必须是非空字符串（纯静态网页请省略此字段）");
    }
    run = raw.run.trim();
  }
  if (!raw.web && !run) {
    throw new Error("app.json 里 web 为 false 时必须填写 run 启动命令");
  }
  if (raw.web && !run && dir) {
    resolveSafeAppPath(dir, "index.html", "index.html");
  }

  let setup: string | undefined;
  if (raw.setup !== undefined) {
    if (typeof raw.setup !== "string" || !raw.setup.trim()) {
      throw new Error("app.json 的 setup 必须是非空字符串");
    }
    setup = raw.setup.trim();
  }

  let icon: string | undefined;
  if (raw.icon !== undefined) {
    if (typeof raw.icon !== "string" || !raw.icon.trim()) {
      throw new Error("app.json 的 icon 必须是应用目录内的图片相对路径");
    }
    icon = raw.icon.trim();
    if (!ICON_EXT.test(icon)) {
      throw new Error("app.json 的 icon 必须是图片文件（png、jpg、jpeg、gif、webp、avif、svg、ico）");
    }
    if (dir) resolveSafeAppPath(dir, icon, "app.json.icon");
    else {
      // 无 dir 时仍做纯路径安全检查
      if (/^[a-z][a-z0-9+.-]*:/i.test(icon) || icon.startsWith("//") || icon.includes("\\") || isAbsolute(icon) || /[?#\x00-\x1f]/.test(icon) || icon.split("/").some((part) => !part || part === "." || part === "..")) {
        throw new Error(`app.json 的 icon 必须是应用目录内的安全相对路径：${icon}`);
      }
    }
  }

  let minHobVersion: string | undefined;
  if (raw.minHobVersion !== undefined) {
    if (typeof raw.minHobVersion !== "string" || !isSemver(raw.minHobVersion.trim())) {
      throw new Error("app.json 的 minHobVersion 必须是合法的 semver 版本号");
    }
    minHobVersion = raw.minHobVersion.trim();
  }

  let homepage: string | undefined;
  if (raw.homepage !== undefined) {
    if (typeof raw.homepage !== "string" || !raw.homepage.trim()) {
      throw new Error("app.json 的 homepage 必须是网址字符串");
    }
    let parsed: URL;
    try { parsed = new URL(raw.homepage.trim()); }
    catch { throw new Error("app.json 的 homepage 不是合法网址"); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("app.json 的 homepage 只支持 http 或 https 网址");
    }
    homepage = parsed.toString();
  }

  let config: PluginConfig | undefined;
  if (raw.config !== undefined) {
    config = parseConfigSchema(raw.config, "config");
    assertAllowedAppConfigKeys(config);
    validatePluginValues(config, {});
  }

  return {
    id,
    version,
    name,
    description,
    web: raw.web,
    autostart: raw.autostart,
    license,
    ...(icon !== undefined ? { icon } : {}),
    ...(run !== undefined ? { run } : {}),
    ...(setup !== undefined ? { setup } : {}),
    ...(config !== undefined ? { config } : {}),
    ...(minHobVersion !== undefined ? { minHobVersion } : {}),
    ...(homepage !== undefined ? { homepage } : {}),
  };
}
