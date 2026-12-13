import { describe, expect, it } from "vitest";
import { parseStartJobDesktopOption } from "../src/desktop-screen-tools.ts";

describe("start_job desktop: empty optional values count as not given", () => {
  it("drops empty strings and nulls before validating", () => {
    expect(parseStartJobDesktopOption({ mode: "ephemeral", screen_id: "", isolated: true, proxy: "", timezone: "", lang: " " }))
      .toEqual({ config: { mode: "ephemeral", loginIsolation: "isolated" } });
    expect(parseStartJobDesktopOption({ mode: "primary", screen_id: "", isolated: false, proxy_preset: null }))
      .toEqual({ config: { mode: "primary" } });
    expect(parseStartJobDesktopOption({ mode: "", screen_id: "" })).toEqual({ config: undefined });
    expect(parseStartJobDesktopOption(null)).toEqual({ config: undefined });
  });

  it("still rejects real conflicts", () => {
    expect(parseStartJobDesktopOption({ mode: "ephemeral", screen_id: "sc-1" })).toHaveProperty("error");
    expect(parseStartJobDesktopOption({ mode: "primary", isolated: true })).toHaveProperty("error");
  });
});
