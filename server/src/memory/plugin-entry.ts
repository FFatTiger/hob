// 捆绑记忆插件入口解析（不依赖 pi-coding-agent 运行时，供各记忆提供者与 pi.ts 复用）。
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const requireFromHere = createRequire(import.meta.url);

/**
 * 不在 npm 上的插件：源码（固定版本）直接放在 vendor/ 下随包发布，按路径加载。
 * 不用 bundleDependencies：npm 全局安装带捆绑依赖的包会去编译 macOS 才有的 fsevents，直接装失败。
 */
const VENDORED_PLUGINS: Record<string, string> = {
  "@local/lore-pi-extension": fileURLToPath(new URL("../../../vendor/lore-pi-extension/package.json", import.meta.url)),
};

/** 捆绑插件的入口文件（包 manifest 里 `pi.extensions` 的第一项）。 */
export function bundledPluginEntry(packageName: string): string {
  const manifest = VENDORED_PLUGINS[packageName] ?? requireFromHere.resolve(`${packageName}/package.json`);
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { pi?: { extensions?: unknown } };
  const declared = Array.isArray(pkg.pi?.extensions) ? pkg.pi?.extensions[0] : undefined;
  const entry = typeof declared === "string" && declared ? declared : "./index.ts";
  return join(dirname(manifest), entry);
}
