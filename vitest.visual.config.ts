import { defineConfig } from "vitest/config";

// 界面截图对比（票 345）单独跑：npm run test:visual；有意的样式变化用 npm run test:visual -- --update 重拍基准。
// 不并进 npm test：一条一条开浏览器太慢，平时改代码用不着。
export default defineConfig({
  test: {
    root: ".",
    include: ["web/test/visual/**/*.test.ts"],
    // worker 里拿不到命令行的 --update，在这里读一次，用环境变量传给测试
    env: { HOB_VISUAL_UPDATE: process.argv.includes("--update") ? "1" : "" },
    testTimeout: 180_000,
    hookTimeout: 180_000,
    maxWorkers: 1,
  },
});
