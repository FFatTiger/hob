import { describe, expect, it } from "vitest";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { stripEmptyOptionalArgs } from "../src/tool-args.ts";
import { Type } from "typebox";
import { parseStartJobDesktopOption, ROUTER_DESKTOP_SCREEN_PARAMS, START_JOB_DESKTOP_SCHEMA } from "../src/desktop-screen-tools.ts";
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

describe("desktop_screen update: null clears a setting through argument cleanup and validation", () => {
  it("keeps null and drops empty strings", () => {
    const tool = { name: "desktop_screen", description: "", parameters: ROUTER_DESKTOP_SCREEN_PARAMS };
    const call = (args: Record<string, unknown>) => validateToolArguments(tool as never, {
      type: "toolCall", id: "c1", name: "desktop_screen",
      arguments: stripEmptyOptionalArgs(args, ROUTER_DESKTOP_SCREEN_PARAMS) as Record<string, unknown>,
    });
    expect(call({ action: "update", screen_id: "sc-1", timezone: null, lang: null })).toEqual({ action: "update", screen_id: "sc-1", timezone: null, lang: null });
    expect(call({ action: "update", screen_id: "sc-1", timezone: "" })).toEqual({ action: "update", screen_id: "sc-1" });
  });
});
