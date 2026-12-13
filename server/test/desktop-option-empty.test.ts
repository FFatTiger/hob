import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import { parseStartJobDesktopOption, START_JOB_DESKTOP_SCHEMA } from "../src/desktop-screen-tools.ts";
import { stripEmptyOptionalArgs } from "../src/tool-args.ts";

const startJobSchema = Type.Object({
  title: Type.String(),
  note: Type.String(),
  desktop: START_JOB_DESKTOP_SCHEMA,
});

function parseAfterStrip(desktop: unknown) {
  const cleaned = stripEmptyOptionalArgs({ title: "t", note: "n", desktop }, startJobSchema) as { desktop?: unknown };
  return parseStartJobDesktopOption(cleaned.desktop);
}

describe("start_job desktop: empty optional values count as not given", () => {
  it("drops empty strings and nulls before validating", () => {
    expect(parseAfterStrip({ mode: "ephemeral", screen_id: "", isolated: true, proxy: "", timezone: "", lang: "" }))
      .toEqual({ config: { mode: "ephemeral", loginIsolation: "isolated" } });
    expect(parseAfterStrip({ mode: "primary", screen_id: "", isolated: false, proxy_preset: null }))
      .toEqual({ config: { mode: "primary" } });
    expect(parseAfterStrip({ mode: "", screen_id: "" })).toEqual({ config: undefined });
    expect(parseAfterStrip(null)).toEqual({ config: undefined });
  });

  it("still rejects real conflicts", () => {
    expect(parseStartJobDesktopOption({ mode: "ephemeral", screen_id: "sc-1" })).toHaveProperty("error");
    expect(parseStartJobDesktopOption({ mode: "primary", isolated: true })).toHaveProperty("error");
  });
});
