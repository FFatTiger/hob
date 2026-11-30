import { afterEach, describe, expect, it } from "vitest";
import { setLocale, t } from "../../shared/i18n.ts";
import "./i18n/en/index.ts";

afterEach(() => setLocale("zh-CN"));

describe("主动联系的界面词条", () => {
  it("设置页的主动联系和定时列表的跟进都有英文", () => {
    setLocale("en");
    expect(t("主动联系")).toBe("Proactive messages");
    expect(t("主动联系我")).toBe("Contact me proactively");
    expect(t("关闭主动联系")).toBe("Turn proactive messages off");
    expect(t("开启主动联系")).toBe("Turn proactive messages on");
    expect(t("每天主动看一眼")).toBe("Look in once a day at");
    expect(t("再加一个时间")).toBe("Add another time");
    expect(t("安静时段")).toBe("Quiet hours");
    expect(t("到")).toBe("to");
    expect(t("跟进")).toBe("Follow-up");
  });
});
