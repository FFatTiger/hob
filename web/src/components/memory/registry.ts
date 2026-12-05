// 前端记忆提供者配置卡注册表（与后端 MemoryRegistry 对齐）：
// 未来新增记忆提供者时，只需新建一个 Panel 组件并在此处登记 1 行。
import type { ComponentType, ReactNode } from "react";
import { currentLocale, t } from "../../../../shared/i18n.ts";
import type { MemoryConfig, MemoryProvider } from "../../../../shared/types.ts";
import { KiokuPanel, renderKiokuStatusExtra } from "./KiokuPanel.tsx";
import { LorePanel } from "./LorePanel.tsx";

export interface MemoryPanelProps {
  config: MemoryConfig;
  selected: MemoryProvider;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onConfig: (
    next: MemoryConfig | ((prev: MemoryConfig) => MemoryConfig),
    options?: { saved?: boolean; keepDraft?: boolean; preserveError?: boolean },
  ) => void;
  onReload: (options?: { preserveError?: boolean }) => Promise<void>;
  onError: (error: string | null) => void;
}

export interface MemoryProviderPanelDescriptor {
  key: MemoryProvider;
  label: () => string;
  isReady: (config: MemoryConfig) => boolean;
  statusText: (config: MemoryConfig) => string;
  renderStatusExtra?: (config: MemoryConfig, shown: MemoryProvider) => ReactNode;
  Panel?: ComponentType<MemoryPanelProps>;
}

export const MEMORY_PROVIDER_PANELS: readonly MemoryProviderPanelDescriptor[] = [
  {
    key: "local",
    label: () => t("本地记忆"),
    isReady: () => true,
    statusText: () => t("本地记忆 · 已启用"),
  },
  {
    key: "kioku",
    label: () => "Kioku",
    isReady: (config) => config.kioku.configured,
    statusText: (config) => {
      if (!config.kioku.configured) {
        return config.kioku.deployed
          ? t("Kioku · 由部署配置，但环境变量配置不完整或地址无效（请检查 HOB_KIOKU_URL 与 HOB_KIOKU_API_KEY）")
          : t("Kioku · 尚未配置完成：请通过浏览器授权登录，或填写服务地址与 API Key 后保存");
      }
      const parts = ["Kioku", t("已连接")];
      if (config.kioku.deployed) parts.push(t("由部署配置"));
      if (config.kioku.canWrite === false) parts.push(t("只读"));
      if (config.kioku.serverVersion) parts.push(`v${config.kioku.serverVersion}`);
      return parts.join(" · ");
    },
    renderStatusExtra: renderKiokuStatusExtra,
    Panel: KiokuPanel,
  },
  {
    key: "lore",
    label: () => "Lore",
    isReady: (config) => config.lore.configured,
    statusText: (config) =>
      config.lore.configured
        ? t("Lore · 已连接 · 插件 {plugin}", { plugin: config.lorePlugin })
        : t("Lore · 尚未配置完成：请填写服务地址与 API Token 后保存"),
    Panel: LorePanel,
  },
  {
    key: "off",
    label: () => (currentLocale() === "en" ? t("记忆关闭") : t("关闭")),
    isReady: () => true,
    statusText: () => t("关闭 · 助手不使用长期记忆"),
  },
];

export function getMemoryProviderPanel(key: MemoryProvider): MemoryProviderPanelDescriptor {
  return MEMORY_PROVIDER_PANELS.find((item) => item.key === key) ?? MEMORY_PROVIDER_PANELS[0]!;
}
