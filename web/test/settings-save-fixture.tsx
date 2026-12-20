// 显式测试夹具：浏览器内假后端，保存由测试逐个释放，不访问真实服务。
import React from "react";
import { createRoot } from "react-dom/client";
import { realApi } from "../src/api.ts";
import { createMock } from "../src/mock.ts";
import type { SettingsPatch } from "../../shared/types.ts";
import "../src/styles.css";

const mock = createMock();
Object.assign(realApi, mock);
const calls: { revision: number; patch: SettingsPatch }[] = [];
const releases: (() => void)[] = [];
realApi.putSettings = async (revision, patch) => {
  calls.push({ revision, patch });
  await new Promise<void>(resolve => releases.push(resolve));
  return mock.putSettings(revision, patch);
};
const store = await import("../src/store.ts");
const { SettingsPage } = await import("../src/components/Settings.tsx");
const boot = await mock.bootstrap();
Object.assign(store.getState(), { phase: "ready", settings: boot.settings, assistants: boot.assistants, page: "settings", section: "background" });
store.applyEvent({ type: "settings", settings: boot.settings });
Object.assign(window, { settingsTest: {
  calls,
  release: () => releases.shift()?.(),
  section: store.setSection,
  state: store.getState,
} });
createRoot(document.getElementById("root")!).render(<SettingsPage narrow={false} leaving={false} />);
