import { parseVersion, isNewerVersion } from "./update-check.ts";
import { REQUIRED_DESKTOP_VERSION } from "../../shared/desktop-version.ts";

/** 当前 desktopd 版本无效或低于 Hob 所需版本时，需要更新云桌面镜像。 */
export function needsDesktopUpdate(version: unknown): boolean {
  return typeof version !== "string" || !parseVersion(version) || isNewerVersion(REQUIRED_DESKTOP_VERSION, version);
}

export { REQUIRED_DESKTOP_VERSION };
