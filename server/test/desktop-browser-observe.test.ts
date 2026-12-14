import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describePage, pageInfo, windows } from "../src/desktop-browser-observe.ts";
import { captureTargetBinding, verifyTargetConsistency } from "../src/login-flow.ts";

const executablePath = process.env.HOB_TEST_CHROME ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
describe.skipIf(!executablePath)("login form structure in Chrome", () => {
  let browser: Browser, page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath, headless:true, args:["--no-sandbox"] });
    page = await browser.newPage();
    await page.context().route("**/*", r => r.fulfill({contentType:"text/html",body:"<main></main>"}));
    await page.goto("https://paper.example/private/secretpath?code=sample#private");
  });
  afterAll(async () => { await browser?.close(); });

  it.each([
    '<input autocomplete="new-password" type="password">',
    '<input type="password"><input type="password">',
    '<input type="search">', '<input type="checkbox"><input type="password">',
    '<input type="text" autocomplete="current-password">',
    '<input><input>',
  ])("declines unsafe or ambiguous input %s", async fields => {
    await page.setContent(`<form method="post">${fields}<button>Continue</button></form>`);
    const info = await pageInfo(page);
    expect(info.blocked).toBeTruthy();
    if (fields.includes('type="text"')) expect(info.passwordIndex).toBeUndefined();
  });

  it("binds a unique unmarked field to this form and document", async () => {
    await page.setContent('<form method="post"><input><button>Weiter</button></form>');
    const first = await pageInfo(page);
    const ref = first.inputs[0]!.ref;
    expect(first.blocked).toBe("unknown_field");
    expect(await pageInfo(page,{usernameField:ref})).toMatchObject({usernameIndex:0});
    expect(await pageInfo(page,{codeField:ref})).toMatchObject({otpIndex:0});
    await page.setContent('<form method="post"><input><button>Weiter</button></form>');
    expect((await pageInfo(page,{codeField:ref})).blocked).toBe("field_changed");
  });

  it("binds submitter overrides and detects a replacement before filling", async () => {
    await page.setContent(`<form method="post"><input type="password"><button>進む</button><button formaction="https://other.example/">Weiter</button></form>`);
    const first = await pageInfo(page);
    expect(first.blocked).toBe("select_submitter");
    const [good,bad] = first.selected!.submitters;
    expect((await pageInfo(page,{submitter:bad!.ref})).blocked).toBe("unsafe_submitter");
    const safe = await pageInfo(page,{submitter:good!.ref});
    expect(safe.blocked).toBeUndefined();
    const {binding} = await captureTargetBinding(page,safe);
    await page.locator("button").first().evaluate(b=>b.setAttribute("formmethod","get"));
    const changed = await pageInfo(page,{submitter:good!.ref});
    expect(changed.blocked).toBe("unsafe_submitter");
    const live = await captureTargetBinding(page,changed);
    expect(()=>verifyTargetConsistency({expectedBinding:binding,live})).toThrow();
  });

  it("shows form owners, origins and actual opener without addresses, body, or values", async () => {
    await page.setContent(`<form method="post" action="/private/secretpath"><input type="password" value="unseen"><button>Go</button></form><form method="post"><input type="email" value="private@example.org"><button>進む</button></form>`);
    const info = await pageInfo(page);
    expect(info.blocked).toBe("select_form");
    expect((await pageInfo(page,{form:info.forms![1]!.ref})).usernameIndex).toBe(1);
    const [child] = await Promise.all([page.waitForEvent("popup"),page.evaluate(()=>{ window.open("https://auth.example/secretpath?code=sample"); })]);
    info.windows = await windows(page);
    expect(info.windows[1]?.opener).toBe(1);
    const state = describePage(info);
    expect(state).toContain("https://paper.example");
    expect(state).not.toMatch(/unseen|secretpath|sample|private@example|#private/);
    await child.close();
  });
});
