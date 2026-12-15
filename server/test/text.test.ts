import { describe, expect, it } from "vitest";
import {
  briefModelError,
  clampDuty,
  classifyOAuthFailure,
  isOAuthRefreshError,
  modelCallFailureText,
  oauthFailureErrorCode,
  oauthReloginHint,
  sanitizeErrorSummary,
  sanitizeModelErrorMessage,
} from "../src/text.ts";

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
  });

  it("distinguishes revoked, missing_fields, network, expired_no_refresh, and expired OAuth failures", () => {
    expect(classifyOAuthFailure("OAuth refresh failed: invalid_grant")).toBe("revoked");
    expect(oauthFailureErrorCode("revoked")).toBe("refresh_revoked");
    expect(oauthReloginHint("openai", "revoked")).toContain("被撤销");

    expect(classifyOAuthFailure("OAuth refresh failed: credential does not contain an issued client ID")).toBe("missing_fields");
    expect(oauthFailureErrorCode("missing_fields")).toBe("refresh_missing_fields");
    expect(oauthReloginHint("openai", "missing_fields")).toContain("缺少刷新所需字段");

    expect(classifyOAuthFailure("OAuth refresh failed: ECONNREFUSED")).toBe("network");
    expect(oauthFailureErrorCode("network")).toBe("refresh_network");
    expect(oauthReloginHint("openai", "network")).toContain("网络故障");

    expect(classifyOAuthFailure("OAuth 凭据不支持自动刷新，距到期 5 分钟起不可用")).toBe("expired_no_refresh");
    expect(oauthFailureErrorCode("expired_no_refresh")).toBe("expired_no_refresh");
    expect(oauthReloginHint("custom-p", "expired_no_refresh")).toContain("无法在 Hob 自动刷新");

    expect(classifyOAuthFailure("OAuth refresh failed for openai")).toBe("expired");
    expect(oauthFailureErrorCode("expired")).toBe("refresh_failed");
    expect(oauthReloginHint("openai", "expired")).toContain("尝试刷新失败");

    // 分类器对已生成的受控提示幂等
    expect(classifyOAuthFailure(oauthReloginHint("openai", "revoked"))).toBe("revoked");
    expect(classifyOAuthFailure(oauthReloginHint("openai", "network"))).toBe("network");
  });

  it("redacts canary secrets, auth headers, URL credentials/query params, and disk paths across error formatters", () => {
    const canary = "canary-secret-xyz-987654";
    const err401 = `upstream (401): {"error":"rejected Authorization: Bearer ${canary} at /Users/alice/.hob/system/secrets.json"}`;
    const safe401 = sanitizeModelErrorMessage(err401, { knownSecrets: [canary] });
    expect(safe401).toContain("401");
    expect(safe401).not.toContain(canary);
    expect(safe401).not.toContain("/Users/alice");
    expect(safe401).not.toContain("Authorization");

    const brief403 = briefModelError(`proxy (403): invalid key=${canary}`, [canary]);
    expect(brief403).toContain("403");
    expect(brief403).not.toContain(canary);

    const summary = sanitizeErrorSummary(
      new Error(`failed calling https://user:${canary}@api.example.com/v1?X-Amz-Signature=${canary} from /home/bob/secrets.json`),
      { knownSecrets: [canary] },
    );
    expect(summary).not.toContain(canary);
    expect(summary).not.toContain("/home/bob");
    expect(summary).not.toContain("X-Amz-Signature");

    // 安全报错保留中文标点与源地址
    expect(sanitizeErrorSummary(new Error("无法连接 http://127.0.0.1:1：连接被拒绝。"))).toBe(
      "无法连接 http://127.0.0.1:1：连接被拒绝。",
    );

    // B7 回归：JSON 带引号的无特征 OAuth access_token / refresh_token / api_key 在 400/429/500 与 sanitizeErrorSummary 中全部脱敏
    const opaqueAccess = "opaque_no_prefix_token_9f8e7d6c5b4a";
    const opaqueRefresh = "opaque_refresh_val_1a2b3c4d5e6f";
    for (const status of ["400", "401", "403", "429", "500"]) {
      const jsonErr = `HTTP ${status} error: {"error":{"message":"bad","access_token":"${opaqueAccess}","refresh_token":"${opaqueRefresh}"}}`;
      const safeModel = sanitizeModelErrorMessage(jsonErr);
      expect(safeModel, `model ${status}`).not.toContain(opaqueAccess);
      expect(safeModel, `model ${status}`).not.toContain(opaqueRefresh);
      const safeSummary = sanitizeErrorSummary(new Error(jsonErr));
      expect(safeSummary, `summary ${status}`).not.toContain(opaqueAccess);
      expect(safeSummary, `summary ${status}`).not.toContain(opaqueRefresh);
    }
    // 429 区分临时限流与不可重试额度/计费耗尽（保留 SDK retry 识别语义同时不泄密）
    const rateLimit = sanitizeModelErrorMessage(`429 Too Many Requests {"access_token":"${opaqueAccess}"}`);
    expect(rateLimit).toContain("429");
    expect(rateLimit).not.toContain(opaqueAccess);
    const quotaLimit = sanitizeModelErrorMessage(`429 insufficient_quota billing limit {"access_token":"${opaqueAccess}"}`);
    expect(quotaLimit).toContain("quota exceeded");
    expect(quotaLimit).not.toContain(opaqueAccess);

    // 5xx 标准 HTTP 原因短语白名单（幂等保留标准短语，拒绝任意自由文本，含敏感片段一律收敛）
    const badGw = sanitizeModelErrorMessage('my-gateway API error (502): {"message":"Bad Gateway"}');
    expect(badGw).toBe("模型服务返回 502：Bad Gateway");
    expect(sanitizeModelErrorMessage(badGw)).toBe("模型服务返回 502：Bad Gateway");
    expect(sanitizeModelErrorMessage("503 Service Unavailable")).toBe("模型服务返回 503：Service Unavailable");
    expect(sanitizeModelErrorMessage('my-gateway API error (502): {"message":"internal db host 10.0.0.9 trace"}')).toBe(
      "模型服务返回 502：上游服务暂时不可用，请稍后重试。",
    );
    const badGwLeaky = sanitizeModelErrorMessage(`502 Bad Gateway {"access_token":"${opaqueAccess}"}`);
    expect(badGwLeaky).toBe("模型服务返回 502：上游服务暂时不可用，请稍后重试。");
    expect(badGwLeaky).not.toContain(opaqueAccess);

    // sanitizeErrorSummary 429 限流与 quota/billing 额度耗尽受控分类
    const summary429Rate = sanitizeErrorSummary(new Error("HTTP 429 Too Many Requests from upstream"));
    expect(summary429Rate).toContain("429");
    expect(summary429Rate).toContain("请求过于频繁");
    const summary429Quota = sanitizeErrorSummary(
      new Error(`429 insufficient_quota billing hard limit reached {"access_token":"${opaqueAccess}"}`),
    );
    expect(summary429Quota).toContain("429");
    expect(summary429Quota).toContain("quota exceeded");
    expect(summary429Quota).not.toContain(opaqueAccess);
    const summaryPlainQuota = sanitizeErrorSummary(new Error("Monthly usage limit reached for org acct_xyz"));
    expect(summaryPlainQuota).toContain("quota exceeded");
    expect(summaryPlainQuota).not.toContain("acct_xyz");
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
