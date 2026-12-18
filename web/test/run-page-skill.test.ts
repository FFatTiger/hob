// 自带技能里讲执行过程页时抄了界面上的字；字改了（或者页面上没有了）这里就要先红，提醒去改技能。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function webSource(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) webSource(full, out);
    else if (/\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(read(full.slice(ROOT.length)));
  }
  return out;
}

// [技能里写的样子（N 表示数字）, 代码里的字面写法（{n} 是占位）]
const PHRASES: [string, string][] = [
  ["查看过程", "查看过程"],
  ["执行过程", "执行过程"],
  ["正在压缩上下文…", "正在压缩上下文…"],
  ["上一步 N 分钟前", "上一步 {n} 分钟前"],
  ["第 N 轮", "第 {n} 轮"],
  ["N 步", "{n} 步"],
  ["查看桌面", "查看桌面"],
  ["沉淀成技能", "沉淀成技能"],
  ["保留工作目录", "保留工作目录"],
  ["正在运行命令", "正在运行命令"],
  ["正在读取", "正在读取"],
  ["已回复", "已回复"],
  ["交付的文件", "交付的文件"],
  ["任务内容", "任务内容"],
  ["约 N 字", "约 {n} 字"],
  ["更早的记录", "更早的记录"],
];

describe("执行过程页的技能文字", () => {
  const skill = ["references/home-and-nav.md", "references/jobs-and-interactions.md"].map((path) => read(`server/src/builtin-skills/hob-guide/${path}`)).join("\n");
  const code = webSource(join(ROOT, "web/src")).join("\n");

  it.each(PHRASES)("技能里的「%s」在界面代码里有同样的字", (doc, literal) => {
    expect(skill, `技能里没有「${doc}」`).toContain(doc);
    expect(code.includes(`"${literal}"`), `界面上没有「${literal}」，技能要跟着改`).toBe(true);
  });
});
