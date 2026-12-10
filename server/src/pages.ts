import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Place } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";
import { assistantFilesDir } from "./config.ts";
import { pageHtml } from "../../shared/page-shell.ts";
import { hobBuiltinSkillFile } from "./skills.ts";
export { pageHtml } from "../../shared/page-shell.ts";

const MAX = 80_000;

/** 展示页面存进这个助手的 files/pages，和其他产出分开。 */
export async function renderPage(home: string, assistantId: string, title: string, summary: string, html: string): Promise<string> {
  if (!html.trim()) throw new Error("页面内容不能为空。");
  if (html.length > MAX) throw new Error(`页面内容不能超过 ${MAX} 字。`);
  if (/<\s*(!doctype|html|head|body)\b/i.test(html)) throw new Error("html 只写正文片段，不要包含 <!doctype>、<html>、<head> 或 <body>；标题和摘要由 Hob 放在页头。");
  const dir = assistantFilesDir(home, assistantId, "pages");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${randomUUID()}.html`);
  await writeFile(path, pageHtml(title, summary, html), "utf8");
  return path;
}

const description = `把内容做成一页图文页面，作为卡片发到对话里。
html 只写正文的 HTML 片段（不含 <html>、<head>、<body>），标题和摘要由 Hob 放在页头，正文从 h2 开始，最多 ${MAX} 字。页面离线显示：外部脚本、样式和字体加载不了，也不能联网取数据；图片只能用 https 或 data 地址。
Hob 备好了一套亮暗自动适配的样式：并列卡片、左右对比、步骤、关键数字、提示框、标签，还有画图用的 SVG 类和颜色变量。用法在技能 hob-pages 里，写页面之前读一遍：${hobBuiltinSkillFile("hob-pages")}`;

// 只给助手：任务和助手之间用 report 的 Markdown 和文件沟通，给用户怎么展示由助手决定
export function pageTool(runtime: HobRuntime, assistantId: string, place?: Place): ToolDefinition<any, any> {
  return {
    name: "show_page", label: "展示页面", description,
    parameters: Type.Object({ title: Type.String(), summary: Type.String(), html: Type.String({ maxLength: MAX }) }),
    execute: async (_id, params: any) => {
      try {
        if (runtime.settings.settings.general.showPage === false) throw new Error("展示页面已关闭。");
        const title = String(params.title ?? "").trim();
        const summary = String(params.summary ?? "").trim();
        if (!title || !summary) throw new Error("标题和摘要不能为空。");
        const path = await renderPage(runtime.home, assistantId, title, summary, String(params.html ?? ""));
        await runtime.router.addItem(assistantId, { kind: "file", path, name: title, meta: summary }, place);
        return { content: [{ type: "text" as const, text: `页面已展示：${path}` }], details: { path }, terminate: true };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
      }
    },
  };
}
