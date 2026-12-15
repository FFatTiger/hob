import { describe, expect, it } from "vitest";
import { clampDuty, isOAuthRefreshError, modelCallFailureText, oauthReloginHint } from "../src/text.ts";

describe("OAuth refresh failure formatting", () => {
  it("recognizes OAuth refresh errors and produces actionable relogin guidance without retry prompt", () => {
    expect(isOAuthRefreshError("OAuth refresh failed for openai-codex: OpenAI Codex token refresh failed (400): invalid_grant")).toBe(true);
    expect(isOAuthRefreshError("OAuth auth derivation failed for openai-codex")).toBe(true);
    expect(isOAuthRefreshError("rate limit exceeded")).toBe(false);

    const hint = oauthReloginHint("openai-codex");
    expect(hint).toContain("openai-codex");
    expect(hint).toContain("重新登录");
    expect(hint).toContain("从本机导入");

    const replyText = modelCallFailureText(
      "OAuth refresh failed for openai-codex: OpenAI Codex token refresh failed (400): invalid_grant",
      "GPT-5.3 Codex",
      true,
    );
    expect(replyText).toContain("GPT-5.3 Codex");
    expect(replyText).toContain("重新登录");
    expect(replyText).toContain("从本机导入");
    expect(replyText).not.toContain("可重新发送");

    const sharedHint = oauthReloginHint("google-ai-ultra", "shared");
    expect(sharedHint).toContain("google-ai-ultra");
    expect(sharedHint).toContain("本机 pi");
    expect(sharedHint).toContain("无需重新导入");

    const sharedReply = modelCallFailureText(
      "OAuth refresh failed for google-ai-ultra: shared local pi credential is expired",
      "Gemini Ultra",
      true,
    );
    expect(sharedReply).toContain("Gemini Ultra");
    expect(sharedReply).toContain("本机 pi");
    expect(sharedReply).toContain("自动生效");
    expect(sharedReply).not.toContain("从本机导入");
  });
});

describe("clampDuty", () => {
  it("collapses whitespace and keeps short duties unchanged", () => {
    expect(clampDuty("  安全\n  与逆向  ")).toBe("安全 与逆向");
    expect(clampDuty("")).toBe("");
  });

  it("truncates by Unicode code points without splitting surrogate pairs", () => {
    const clamped = clampDuty("1234567🔥extra", 8);
    expect(clamped).toBe("1234567🔥");
    expect(clamped.isWellFormed()).toBe(true);
    expect(clampDuty("🔥🚀✨🎉🌟💡🎯🛠️⚡", 8)).toBe("🔥🚀✨🎉🌟💡🎯🛠");
  });

  it("trims trailing whitespace introduced by truncation", () => {
    expect(clampDuty("abcdefg hijkl", 8)).toBe("abcdefg");
  });
});
