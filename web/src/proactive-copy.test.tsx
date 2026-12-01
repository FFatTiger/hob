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
    expect(t("多久看一次")).toBe("Check in every");
    expect(t("30 分钟")).toBe("30 minutes");
    expect(t("1 小时")).toBe("1 hour");
    expect(t("2 小时")).toBe("2 hours");
    expect(t("4 小时")).toBe("4 hours");
    expect(t("每天最多找我几次")).toBe("At most per day");
    expect(t("不限")).toBe("No limit");
    expect(t("安静时段")).toBe("Quiet hours");
    expect(t("到")).toBe("to");
    expect(t("跟进")).toBe("Follow-up");
  });
});
