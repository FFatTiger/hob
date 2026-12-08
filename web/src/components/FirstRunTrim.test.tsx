import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginCatalogView, PluginsView } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  page: "plugins" as const,
  pluginId: null as string | null,
  pluginPage: "market" as "market" | "installed" | "new",
  pluginInstall: {},
  pluginProviderTick: 0,
  pluginUpdates: [],
  assistants: [],
}));

const emptyPluginsView: PluginsView = {
  plugins: [],
  migrationErrors: [],
  providerHost: { status: "stopped", bunVersion: "", bunInstalled: false, idleMs: 0 },
};

const emptyCatalog: PluginCatalogView = {
  sources: [],
  plugins: [],
  apps: [],
};

vi.mock("../store.ts", () => ({
  MOCK: false,
  useApp: () => state,
  addCustomPlugin: vi.fn(),
  addPluginSource: vi.fn(),
  clearPluginInstallProgress: vi.fn(),
  deletePluginSource: vi.fn(),
  refreshPluginSources: vi.fn(),
  closePlugins: vi.fn(),
  installMarketApp: vi.fn(),
  installPlugin: vi.fn(),
  updatePlugin: vi.fn(),
  loadPluginCatalog: () => Promise.resolve(emptyCatalog),
  loadPlugins: () => Promise.resolve(emptyPluginsView),
  openApp: vi.fn(),
  openPlugins: vi.fn(),
  uploadPluginZip: vi.fn(),
}));
vi.mock("./PluginDetail.tsx", () => ({ PluginDetail: () => null }));
vi.mock("./PluginMarketViews.tsx", () => ({
  AppMarketCard: () => null,
  AppMarketDetail: () => null,
  PluginInstallView: () => null,
  PluginPreInstallDetail: () => null,
}));

import { Plugins } from "./Plugins.tsx";

describe("精简插件页说明句", () => {
  beforeEach(() => {
    state.pluginPage = "market";
    state.pluginId = null;
  });

  it("插件市场、已安装和自定义 MCP 页不渲染多余说明句", () => {
    const marketHtml = renderToStaticMarkup(<Plugins narrow={false} leaving={false} />);
    expect(marketHtml).toContain("市场");
    expect(marketHtml).toContain("从 zip 安装插件");
    expect(marketHtml).not.toContain("安装插件扩展助手的模型和工具");
    expect(marketHtml).not.toContain("上传一个插件目录打成的 zip");

    state.pluginPage = "installed";
    const installedNarrowHtml = renderToStaticMarkup(<Plugins narrow leaving={false} />);
    expect(installedNarrowHtml).not.toContain("连接常用工具，让助手在工作中使用");
    expect(installedNarrowHtml).not.toContain("需要处理的排在前面");

    state.pluginPage = "new";
    const newHtml = renderToStaticMarkup(<Plugins narrow={false} leaving={false} />);
    expect(newHtml).toContain("添加自定义 MCP");
    expect(newHtml).not.toContain("连接自定义工具服务");
  });
});
