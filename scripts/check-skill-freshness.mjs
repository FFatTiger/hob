#!/usr/bin/env node
// 发版前跑：自带技能讲的是哪些源文件（frontmatter 的 metadata.sources），这些文件在技能上次改动之后又改过，就列出来。
// 列出来的每一份都要对着那几个提交核一遍：过时了就改技能；没过时就改 metadata.checked 的日期（一次提交，表示核过了），理由写在提交说明里：写进 frontmatter 的话，助手每次打开技能都会读到。
// 没写 sources、或者写的路径不存在，也算不通过。
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = "server/src/builtin-skills";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
let stale = 0;
for (const name of existsSync(root) ? readdirSync(root) : []) {
  const dir = join(root, name);
  const file = join(dir, "SKILL.md");
  if (!existsSync(file)) continue;
  const head = readFileSync(file, "utf8").split("\n---")[0];
  if (/^\s+#/m.test(head)) { console.log(`${name}: frontmatter 里有注释，助手每次都会读到，挪到提交说明里`); stale++; }
  const sources = (/^\s+sources:\s*(.+)$/m.exec(head)?.[1] ?? "").split(/[,\s]+/).filter(Boolean);
  const missing = sources.filter((path) => !existsSync(path));
  if (!sources.length || missing.length) {
    console.log(`${name}: ${sources.length ? `sources 里的路径不存在：${missing.join("、")}` : "frontmatter 没写 metadata.sources"}`);
    stale++;
    continue;
  }
  const last = git("log", "-1", "--format=%H", "--", dir);
  if (!last) continue; // 还没提交过
  const changed = git("log", "--format=%h %s", `${last}..HEAD`, "--", ...sources);
  if (changed) {
    console.log(`${name}: 这些提交改了它讲的代码，技能没跟着动：\n${changed.replace(/^/gm, "  ")}`);
    stale++;
  }
}
if (stale) { console.log(`\n${stale} 份自带技能要核对。`); process.exit(1); }
console.log("自带技能都跟上了代码。");
