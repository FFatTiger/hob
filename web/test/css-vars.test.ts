// 346：样式表里每个 var(--x) 都要有出处——在样式表里定义过、带兜底值，或者由 TSX 在运行时写到元素上。
// 以前 --hover / --dim / --fg / --warn 引用了却没定义，对应的样式静默失效，界面不报错也看不出哪里不对。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/** 注释里写到的 var(--x) 不算引用：换成等长空白，保留换行好对行号。 */
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sources(full, out);
    else if (/\.(css|tsx?)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = sources(SRC);
const css = files.filter((file) => file.endsWith(".css")).map((file) => stripComments(readFileSync(file, "utf8"))).join("\n");
const code = files.filter((file) => !file.endsWith(".css")).map((file) => readFileSync(file, "utf8")).join("\n");

describe("样式变量", () => {
  it("引用的 --变量都有定义、兜底值或由代码在运行时写入", () => {
    const defined = new Set([...css.matchAll(/(?:^|[{;\s])(--[\w-]+)\s*:/g)].map((match) => match[1]));
    const fromCode = (name: string) => code.includes(`"${name}"`) || code.includes(`'${name}'`);
    const missing: string[] = [];
    for (const match of css.matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)) {
      const [, name, fallback] = match;
      if (fallback || defined.has(name) || fromCode(name)) continue;
      if (!missing.includes(name)) missing.push(name);
    }
    expect(missing).toEqual([]);
  });
});
