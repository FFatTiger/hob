import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale, t } from "../../shared/i18n.ts";
import "./i18n/en/index.ts";

afterEach(() => setLocale("zh-CN"));

/** 新界面上的字都要在 web/src/i18n/en 里有英文；t() 找不到词条时原样返回中文。 */
const files = ["./components/Feed.tsx", "./components/Apps.tsx", "./components/HomeSections.tsx", "./components/Home.tsx"];

describe("应用和动态的中英文词条", () => {
  it("新组件里每一句 t() 都有英文", () => {
    setLocale("en");
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const match of source.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)) {
        const key = match[1]!;
        expect(t(key), `${file}: ${key}`).not.toBe(key);
      }
    }
  });

  it("设置 → 通知里的「动态」那一组、应用操作失败的提示也有英文", () => {
    setLocale("en");
    for (const key of ["没能取到输出：{error}", "操作失败：{error}", "没能改谁能打开：{error}", "没能删除应用：{error}", "动态", "接收动态", "关闭动态", "开启动态", "每天最多几条"]) {
      expect(t(key), key).not.toBe(key);
    }
  });
});
