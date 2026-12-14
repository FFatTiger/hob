import { expect, it } from "vitest";
import { describePage, origin } from "../src/desktop-browser-observe.ts";
import { decideLogin, type PageInfo } from "../src/login.ts";
import { makeHob } from "./helpers.ts";

it("keeps private routes and input values out of observations", () => {
  const url = "https://person:secret@read.example:4321/token/private?code=secret#fragment";
  expect(origin(url)).toBe("https://read.example:4321");
  expect(origin("data:text/plain,secret")).toBe("about:blank");
  const info:PageInfo = {url,pageUrl:url,frameUrl:url,frameOrdinal:0,port:"4321",host:"read.example",inputs:[]};
  expect(describePage(info)).not.toMatch(/person|private|secret|token|fragment/);
});

it.each(["ambiguous", "target_unavailable", "fedcm"])("returns %s to the assistant before vault access", async reason => {
  const hob = makeHob();
  const url = "https://read.example/";
  const info:PageInfo = {url,pageUrl:url,frameUrl:url,frameOrdinal:0,port:"443",host:"read.example",inputs:[],blocked:reason,
    fedcm:reason === "fedcm" ? "AccountChooser" : undefined};
  try {
    for (const action of ["password","passkey","totp"] as const) {
      const decision = await decideLogin(hob.runtime,"hob",url,undefined,info,{action});
      expect(decision).toMatchObject({kind:"message",text:expect.stringContaining(reason === "fedcm" ? "desktop_browser_ui" : reason)});
    }
    expect(hob.runtime.store.approvals()).toHaveLength(0);
  } finally { hob.close(); }
});
