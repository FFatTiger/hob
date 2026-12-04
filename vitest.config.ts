import { configDefaults, defineConfig } from "vitest/config";

// 测试在仓库根跑（vite.config.ts 的 root 是 web，这里不跟着走）
export default defineConfig({
  test: {
    root: ".",
    include: ["server/test/**/*.test.ts", "web/test/**/*.test.ts", "web/src/**/*.test.tsx"],
    // 截图对比一条一条开浏览器，太慢；单独跑 npm run test:visual（见 vitest.visual.config.ts）
    exclude: [...configDefaults.exclude, "web/test/visual/**"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: 2,
  },
});
