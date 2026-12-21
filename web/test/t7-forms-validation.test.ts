// 505 T7（表单校验与搜索重置）浏览器回归测试：覆盖 C27、H03、H07、H08、M08、M09、M10。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;

beforeAll(async () => {
  server = await startTestVite("hob-t7-forms-vite-");
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function withPage<T>(
  viewport: { width: number; height: number },
  fn: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({ viewport, locale: "zh-CN" });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  try {
    return await fn(page);
  } finally {
    await context.close();
  }
}

describe("505 T7 表单校验与搜索重置", () => {
  it("C27: 应用安装卡空必填提交绑定 required/aria-invalid/aria-describedby，聚焦首错且不被顶栏遮挡", async () => {
    for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await withPage(vp, async (page) => {
        await page.goto(`${server.url}/?mock=1&lang=zh-CN&scene=app-market-env-cards`, { waitUntil: "load" });
        const card = page.locator(".app-action-card", { hasText: "Webhook 转发器" });
        await card.waitFor({ state: "visible" });
        const tokenInput = card.locator("[data-env-key='API_TOKEN'] input");

        expect(await tokenInput.getAttribute("required")).not.toBeNull();
        expect(await tokenInput.getAttribute("aria-required")).toBe("true");
        expect(await tokenInput.getAttribute("aria-invalid")).toBeNull();

        await card.locator(".hc-actions .hob-btn-primary").click();

        const fieldErr = card.locator("[data-env-key='API_TOKEN'] .hc-error");
        await fieldErr.waitFor({ state: "visible" });
        const summaryErr = card.locator(".hc-elements > .hc-error[role='alert']");
        expect(await summaryErr.count()).toBe(1);
        expect(await tokenInput.getAttribute("aria-invalid")).toBe("true");

        const describedBy = (await tokenInput.getAttribute("aria-describedby")) ?? "";
        const errId = await fieldErr.getAttribute("id");
        expect(errId).toBeTruthy();
        expect(describedBy.split(/\s+/)).toContain(errId);

        // 等待 requestAnimationFrame 完成聚焦与滚动补偿
        await page.waitForFunction(() => document.activeElement?.id.endsWith("-API_TOKEN"));
        const bounds = await page.evaluate(() => {
          const active = document.activeElement as HTMLElement;
          const field = active.closest(".hc-field") ?? active;
          const chead = document.querySelector(".chead");
          return {
            fieldTop: field.getBoundingClientRect().top,
            headerBottom: chead ? chead.getBoundingClientRect().bottom : 0,
            activeId: active.id,
          };
        });
        expect(bounds.activeId).toMatch(/-API_TOKEN$/);
        expect(bounds.fieldTop).toBeGreaterThanOrEqual(bounds.headerBottom);
      });
    }
  }, 60_000);

  it("H03: 代理设置拆分地址与凭据，支持粘贴自动拆分，失焦再聚焦不露出密码且不回显已存密码", async () => {
    await withPage({ width: 1440, height: 900 }, async (page) => {
      // h-settings 自带合成代理 http://demo-user:demo-pass@proxy.example.test:8080
      await page.goto(`${server.url}/?mock=1&lang=zh-CN&scene=h-settings#/settings/general`, { waitUntil: "load" });
      const addr = page.locator("#proxy-address");
      const user = page.locator("#proxy-username");
      const pass = page.locator("#proxy-password");
      await addr.waitFor({ state: "visible" });

      // 初始不脏、已存密码不预填也不提供查看旧密码的按钮
      expect(await addr.getAttribute("inputmode")).toBe("url");
      expect(await addr.inputValue()).toBe("http://proxy.example.test:8080");
      expect(await user.inputValue()).toBe("demo-user");
      expect(await pass.getAttribute("type")).toBe("password");
      expect(await pass.inputValue()).toBe("");
      expect(await pass.getAttribute("placeholder")).toBe("已保存，留空不变");
      expect(await page.locator(".proxy-pass-field .qfill-toggle").count()).toBe(0);
      expect(await page.locator(".proxy-card button[type='submit']").isDisabled()).toBe(true);

      // 粘贴含凭据的合成完整代理地址 → 自动拆分且密码保持隐藏
      await addr.evaluate((el) => {
        const dt = new DataTransfer();
        dt.setData("text/plain", "http://synth-user:synth-secret@alt-proxy.example.test:9090");
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      expect(await addr.inputValue()).toBe("http://alt-proxy.example.test:9090");
      expect(await user.inputValue()).toBe("synth-user");
      expect(await pass.inputValue()).toBe("synth-secret");
      expect(await pass.getAttribute("type")).toBe("password");

      // 显式点击显示密码后可看到新输入，失焦再聚焦自动重新隐藏
      await pass.focus();
      const toggle = page.locator(".proxy-pass-field .qfill-toggle");
      await toggle.click();
      expect(await pass.getAttribute("type")).toBe("text");
      await addr.focus();
      expect(await pass.getAttribute("type")).toBe("password");
      await pass.focus();
      expect(await pass.getAttribute("type")).toBe("password");

      // 保存后清空本地密码框并隐藏显示按钮，绝不露出旧密码
      await page.locator(".proxy-card button[type='submit']").click();
      await page.waitForFunction(() => (document.querySelector("#proxy-password") as HTMLInputElement | null)?.value === "");
      expect(await pass.getAttribute("type")).toBe("password");
      expect(await page.locator(".proxy-pass-field .qfill-toggle").count()).toBe(0);
      await pass.focus();
      expect(await pass.getAttribute("type")).toBe("password");
      expect(await pass.inputValue()).toBe("");
    });
  }, 60_000);

  it("H07: 知识库清空筛选 600ms 后不回写旧查询并恢复全部 5 条，IME 组字期间不触发搜索，收藏页正常对照", async () => {
    await withPage({ width: 390, height: 844 }, async (page) => {
      await page.goto(`${server.url}/?mock=1&lang=zh-CN&scene=readme-knowledge#/knowledge`, { waitUntil: "load" });
      const search = page.locator(".knowledge-search input");
      await search.waitFor({ state: "visible" });
      await page.locator(".knowledge-row").first().waitFor({ state: "visible" });
      const initialCount = await page.locator(".knowledge-row").count();
      expect(initialCount).toBe(5);

      const noMatch = "no-such-knowledge-entry-".repeat(3);
      expect(noMatch.length).toBe(72);
      await search.fill(noMatch);
      await page.locator(".hob-state", { hasText: "没有找到" }).waitFor({ state: "visible" });

      await page.getByRole("button", { name: "清空筛选" }).click();
      await page.waitForTimeout(600);
      expect(await search.inputValue()).toBe("");
      expect(await page.locator(".knowledge-row").count()).toBe(5);

      // IME 组字期间不触发筛选请求
      await search.evaluate((el) => {
        const input = el as HTMLInputElement;
        input.focus();
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "不存在的拼音组字内容");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.waitForTimeout(450);
      expect(await page.locator(".knowledge-row").count()).toBe(5);

      // 收藏页正常对照
      await page.goto(`${server.url}/?mock=1&lang=zh-CN&scene=s1&starsDemo=1#/stars`, { waitUntil: "load" });
      const starSearch = page.locator(".stars-main .knowledge-search input");
      await starSearch.waitFor({ state: "visible" });
      await page.locator(".star-row").first().waitFor({ state: "visible" });
      const starInitial = await page.locator(".star-row").count();
      expect(starInitial).toBeGreaterThan(0);
      await starSearch.fill("definitely-missing-star-entry");
      await page.getByRole("button", { name: "清空筛选" }).click();
      await page.waitForTimeout(400);
      expect(await starSearch.inputValue()).toBe("");
      expect(await page.locator(".star-row").count()).toBe(starInitial);
    });
  }, 60_000);

  it("H08: 修改密码三框有持久标签，不一致错误超过 5 秒仍保留在框旁，修正后消失", async () => {
    await withPage({ width: 390, height: 844 }, async (page) => {
      await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/general`, { waitUntil: "load" });
      await page.locator("#pw-old").waitFor({ state: "visible" });

      expect(await page.locator('label[for="pw-old"]').textContent()).toBe("旧密码");
      expect(await page.locator('label[for="pw-new"]').textContent()).toBe("新密码");
      expect(await page.locator('label[for="pw-confirm"]').textContent()).toBe("再次输入新密码");

      await page.locator("#pw-old").fill("old-demo-pass");
      await page.locator("#pw-new").fill("new-demo-pass-1");
      await page.locator("#pw-confirm").fill("new-demo-pass-2");

      // 三个框都填完后标签仍可见
      expect(await page.locator('label[for="pw-old"]').isVisible()).toBe(true);
      expect(await page.locator('label[for="pw-new"]').isVisible()).toBe(true);
      expect(await page.locator('label[for="pw-confirm"]').isVisible()).toBe(true);

      await page.locator(".pw-form button[type='submit']").click();
      const err = page.locator("#pw-confirm-error");
      await err.waitFor({ state: "visible" });
      expect(await err.textContent()).toContain("两次输入的新密码不一致");
      expect(await page.locator("#pw-confirm").getAttribute("aria-invalid")).toBe("true");
      expect(await page.locator("#pw-confirm").getAttribute("aria-describedby")).toBe("pw-confirm-error");

      // 超过旧的 4 秒自动清除阈值，错误仍然持续显示
      await page.waitForTimeout(5_200);
      expect(await err.isVisible()).toBe(true);

      // 修正确认密码后错误立即消失
      await page.locator("#pw-confirm").fill("new-demo-pass-1");
      expect(await err.count()).toBe(0);
      expect(await page.locator("#pw-confirm").getAttribute("aria-invalid")).toBeNull();
    });
  }, 60_000);

  it("M08: 登录页空密码按钮禁用、Enter 提示校验不静默吞掉、失败说明关联字段", async () => {
    await withPage({ width: 390, height: 844 }, async (page) => {
      await page.route("**/api/me", (route) => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "unauthorized" }) }));
      await page.route("**/api/login", (route) => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "invalid password" }) }));

      await page.goto(`${server.url}/?lang=zh-CN`, { waitUntil: "load" });
      const input = page.locator("#login-password");
      const btn = page.locator(".login button[type='submit']");
      await input.waitFor({ state: "visible" });

      expect(await btn.isDisabled()).toBe(true);

      // 空值按 Enter → 显示校验提示并关联密码字段
      await input.press("Enter");
      const err = page.locator("#login-password-error");
      await err.waitFor({ state: "visible" });
      expect(await err.textContent()).toContain("请输入密码");
      expect(await input.getAttribute("aria-invalid")).toBe("true");
      expect(await input.getAttribute("aria-describedby")).toBe("login-password-error");

      // 输入密码后提示清除、按钮可用；提交错误密码 → 错误仍关联密码字段
      await input.fill("wrong-demo-pass");
      expect(await btn.isDisabled()).toBe(false);
      expect(await err.count()).toBe(0);
      await btn.click();
      await err.waitFor({ state: "visible" });
      expect(await err.textContent()).toContain("密码不正确");
      expect(await input.getAttribute("aria-invalid")).toBe("true");
      expect(await input.getAttribute("aria-describedby")).toBe("login-password-error");
    });
  }, 60_000);

  it("M09: 建群首次提交后实时重算并清除旧错，保留 T2 放弃草稿确认", async () => {
    await withPage({ width: 1440, height: 900 }, async (page) => {
      await page.goto(`${server.url}/?mock=1&lang=zh-CN`, { waitUntil: "load" });
      await page.locator('button[title="新建助手或建群"]').click();
      await page.getByRole("menuitem", { name: "建群" }).click();

      const nameInput = page.locator("#gcreate-name");
      await nameInput.waitFor({ state: "visible" });

      // 空提交 → 群名错误紧跟群名输入，并聚焦群名框
      await page.locator(".gcreate-dialog, [role='dialog']").locator("button[type='submit']").click();
      await page.locator("#gcreate-name-error").waitFor({ state: "visible" });
      expect(await nameInput.getAttribute("aria-invalid")).toBe("true");
      expect(await nameInput.getAttribute("aria-describedby")).toBe("gcreate-name-error");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("gcreate-name");

      // 补填群名 → 群名错误立即消失
      await nameInput.fill("演示协作群");
      expect(await page.locator("#gcreate-name-error").count()).toBe(0);

      // 再次提交（未选成员）→ 成员错误紧跟成员标题出现
      await page.locator("[role='dialog'] button[type='submit']").click();
      await page.locator("#gcreate-members-error").waitFor({ state: "visible" });
      expect(await page.locator(".gcreate-members").getAttribute("aria-invalid")).toBe("true");

      // 选 2 位成员 → 成员错误立即消失
      await page.locator(".gcreate-members .gc-pick").nth(0).click();
      await page.locator(".gcreate-members .gc-pick").nth(1).click();
      expect(await page.locator("#gcreate-members-error").count()).toBe(0);

      // 验证 T2 防丢草稿确认未被破坏
      await page.keyboard.press("Escape");
      await page.locator(".gcreate-discard").waitFor({ state: "visible" });
      await page.getByRole("button", { name: "继续编辑" }).click();
      expect(await nameInput.inputValue()).toBe("演示协作群");
    });
  }, 60_000);

  it("M10: 邮箱和 5 类地址输入框具备 type=email / inputMode=url 语义属性", async () => {
    await withPage({ width: 1440, height: 900 }, async (page) => {
      // 1. 通知联系邮箱
      await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/push`, { waitUntil: "load" });
      const email = page.locator('input[placeholder="name@example.com"]');
      await email.waitFor({ state: "visible" });
      expect(await email.getAttribute("type")).toBe("email");
      expect(await email.getAttribute("autocomplete")).toBe("email");

      // 2. 兼容接口服务地址
      await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/providers`, { waitUntil: "load" });
      await page.getByRole("button", { name: "添加服务商" }).click();
      await page.getByRole("button", { name: /兼容接口/ }).first().click();
      const compatUrl = page.locator('input[placeholder="http://127.0.0.1:8080/v1"]');
      await compatUrl.waitFor({ state: "visible" });
      expect(await compatUrl.getAttribute("inputmode")).toBe("url");

      // 3. 知识库向量模型服务地址
      await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/knowledge`, { waitUntil: "load" });
      await page.getByRole("radio", { name: "OpenAI 兼容接口" }).click();
      const embedUrl = page.locator('input[placeholder="http://127.0.0.1:8080/v1"]');
      await embedUrl.waitFor({ state: "visible" });
      expect(await embedUrl.getAttribute("inputmode")).toBe("url");

      // 4. 图像生成服务地址
      await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/image`, { waitUntil: "load" });
      await page.getByRole("radio", { name: "OpenAI 兼容接口" }).click();
      const imageUrl = page.locator('input[placeholder="http://127.0.0.1:8080/v1"]');
      await imageUrl.waitFor({ state: "visible" });
      expect(await imageUrl.getAttribute("inputmode")).toBe("url");

      // 5. 联网搜索 SearXNG 服务地址
      await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/search`, { waitUntil: "load" });
      const addSearchBtn = page.getByRole("button", { name: /SearXNG/ });
      if ((await addSearchBtn.count()) > 0) {
        await addSearchBtn.first().click();
      } else {
        await page.locator("button", { hasText: "添加" }).first().click();
        await page.getByRole("button", { name: /SearXNG/ }).first().click();
      }
      const searchUrl = page.locator('input[placeholder="http://127.0.0.1:8888"]');
      await searchUrl.waitFor({ state: "visible" });
      expect(await searchUrl.getAttribute("inputmode")).toBe("url");
    });
  }, 60_000);
});
