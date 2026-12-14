import { afterEach, describe, expect, it, vi } from "vitest";
import {
  base64ToBytes,
  canShowPushPrompt,
  closeReadNotifications,
  closeReadShownNotifications,
  closeShownNotificationsOf,
  currentSubscription,
  deviceLabel,
  isInChatView,
  pushSupportIssue,
  pushSupported,
  sameKey,
  subscribePush,
} from "../src/push.ts";
import { targetOfPushUrl } from "../../shared/push-target.ts";

describe("首次通知提示", () => {
  const base = {
    supported: true,
    subscribed: false,
    permission: "default" as NotificationPermission,
    dismissed: false,
    hasReply: true,
    inChat: true,
    sessionDismissed: false,
  };

  it("只在支持推送、没有订阅、未拒绝、未关闭、在对话页且本次未收起、已收到过助手回复时出现", () => {
    expect(canShowPushPrompt(base)).toBe(true);
    expect(canShowPushPrompt({ ...base, hasReply: false })).toBe(false);
    expect(canShowPushPrompt({ ...base, supported: false })).toBe(false);
    expect(canShowPushPrompt({ ...base, subscribed: true })).toBe(false);
    expect(canShowPushPrompt({ ...base, permission: "denied" })).toBe(false);
    expect(canShowPushPrompt({ ...base, dismissed: true })).toBe(false);
    expect(canShowPushPrompt({ ...base, inChat: false })).toBe(false);
    expect(canShowPushPrompt({ ...base, sessionDismissed: true })).toBe(false);
  });

  it("权限已经允许但浏览器里还没有订阅时仍提示打开", () => {
    expect(canShowPushPrompt({ ...base, permission: "granted" })).toBe(true);
  });

  it("判断当前是否停留在对话页（单聊、群、话题）", () => {
    expect(isInChatView({ page: "main", sel: "hob", gsel: null, mobile: "chat" }, false)).toBe(true);
    expect(isInChatView({ page: "main", sel: null, gsel: "g1", mobile: "chat" }, false)).toBe(true);
    expect(isInChatView({ page: "main", sel: null, gsel: null, mobile: "list" }, false)).toBe(false);
    expect(isInChatView({ page: "apps", sel: "hob", gsel: null, mobile: "chat" }, false)).toBe(false);
    expect(isInChatView({ page: "plugins", sel: "hob", gsel: null, mobile: "chat" }, false)).toBe(false);
    expect(isInChatView({ page: "main", sel: "hob", gsel: null, mobile: "chat" }, true)).toBe(true);
    expect(isInChatView({ page: "main", sel: "hob", gsel: null, mobile: "list" }, true)).toBe(false);
    expect(isInChatView({ page: "main", sel: null, gsel: "g1", mobile: "topics" }, true)).toBe(false);
  });
});

describe("推送环境", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("HTTP 页面即使暴露推送 API 也不判定为支持", async () => {
    vi.stubGlobal("navigator", { serviceWorker: {}, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
    vi.stubGlobal("window", { isSecureContext: false, PushManager: {}, Notification: {} });

    expect(pushSupportIssue()).toBe("insecure-context");
    expect(pushSupported()).toBe(false);
    expect(canShowPushPrompt({ supported: pushSupported(), subscribed: false, permission: "default", dismissed: false, hasReply: true })).toBe(false);
    expect(await subscribePush("APv_EA")).toEqual({ error: "推送需要 HTTPS，请使用 HTTPS 访问 Hob。" });
  });

  it("HTTP 页面未暴露推送 API 时仍判定为非安全上下文", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
    vi.stubGlobal("window", { isSecureContext: false });

    expect(pushSupportIssue()).toBe("insecure-context");
    expect(pushSupported()).toBe(false);
  });

  it("安全上下文缺少浏览器推送能力时判定为不支持", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
    vi.stubGlobal("window", { isSecureContext: true, Notification: {} });

    expect(pushSupportIssue()).toBe("unsupported");
    expect(pushSupported()).toBe(false);
  });

  it("iOS 安全上下文未从主屏幕打开时判定为 ios-standalone", () => {
    const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15";
    vi.stubGlobal("navigator", { serviceWorker: {}, userAgent: ua, standalone: false });
    vi.stubGlobal("window", {
      isSecureContext: true,
      PushManager: {},
      Notification: {},
      matchMedia: () => ({ matches: false }),
    });

    expect(pushSupportIssue()).toBe("ios-standalone");
    expect(pushSupported()).toBe(false);
  });

  it("iOS 从主屏幕打开且为安全上下文时判定为支持", () => {
    const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15";
    vi.stubGlobal("navigator", { serviceWorker: {}, userAgent: ua, standalone: true });
    vi.stubGlobal("window", {
      isSecureContext: true,
      PushManager: {},
      Notification: {},
      matchMedia: () => ({ matches: false }),
    });

    expect(pushSupportIssue()).toBeNull();
    expect(pushSupported()).toBe(true);
  });

  it("HTTPS 页面具备浏览器 API 时判定为支持", () => {
    vi.stubGlobal("navigator", { serviceWorker: {}, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
    vi.stubGlobal("window", { isSecureContext: true, PushManager: {}, Notification: {} });

    expect(pushSupportIssue()).toBeNull();
    expect(pushSupported()).toBe(true);
  });
});

describe("base64ToBytes", () => {
  it("base64 和 base64url 都解成同一串字节", () => {
    const standard = base64ToBytes("APv/EA==");
    const urlsafe = base64ToBytes("APv_EA");
    expect([...standard]).toEqual([0, 251, 255, 16]);
    expect([...urlsafe]).toEqual([0, 251, 255, 16]);
  });

  it("VAPID 公钥（65 字节、无填充的 base64url）解出来长度不变", () => {
    const key = "B".repeat(87); // 87 个字符 = 65 字节
    expect(base64ToBytes(key)).toHaveLength(65);
  });
});

describe("sameKey", () => {
  it("浏览器现有订阅的公钥和服务端的一致才算同一把；拿不到就当不是", () => {
    const key = base64ToBytes("APv_EA");
    expect(sameKey(new Uint8Array([0, 251, 255, 16]).buffer, key)).toBe(true);
    expect(sameKey(new Uint8Array([0, 251, 255, 17]).buffer, key)).toBe(false);
    expect(sameKey(new Uint8Array([0, 251, 255]).buffer, key)).toBe(false);
    expect(sameKey(null, key)).toBe(false);
  });
});

describe("deviceLabel", () => {
  it("按 UA 里的显眼标记给设备命名", () => {
    expect(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15")).toBe("iPhone");
    expect(deviceLabel("Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15")).toBe("iPad");
    expect(deviceLabel("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36")).toBe("Android");
    expect(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15")).toBe("Mac");
    expect(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")).toBe("Windows");
    expect(deviceLabel("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36")).toBe("Linux");
    expect(deviceLabel("curl/8.5.0")).toBe("浏览器");
  });
});

describe("推送只使用当前部署的 SW", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function browser(scope: string) {
    vi.stubEnv("BASE_URL", "./");
    const getSubscription = vi.fn(async (): Promise<PushSubscription | null> => null);
    const getNotifications = vi.fn(async () => []);
    const registration = { scope, active: {}, getNotifications, pushManager: { getSubscription } };
    vi.stubGlobal("location", { href: "https://hob.example/a/index.html", search: "", hash: "" });
    vi.stubGlobal("localStorage", { getItem: () => null });
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => registration } });
    vi.stubGlobal("window", { isSecureContext: true, PushManager: {}, Notification: {}, matchMedia: () => ({ matches: false, addEventListener() {} }) });
    vi.stubGlobal("Notification", { permission: "granted" });
    return { getSubscription, getNotifications };
  }

  it("没有本路径的注册时不读写父站推送和通知", async () => {
    const parent = browser("https://hob.example/");
    await currentSubscription();
    await closeReadShownNotifications(() => false);
    await closeShownNotificationsOf("group:g1");
    expect(await subscribePush("APv_EA")).toEqual({ error: "离线页面尚未就绪，请刷新后重试" });
    expect(parent.getSubscription).not.toHaveBeenCalled();
    expect(parent.getNotifications).not.toHaveBeenCalled();
  });

  it("本机没有订阅或退订失败时不删设备、不向其他设备发测试推送", async () => {
    const own = browser("https://hob.example/a/");
    const { disconnectPush, sendTestPush } = await import("../src/store.ts");
    const { realApi } = await import("../src/api.ts");
    const view = { devices: [{ endpoint: "other" }] } as never;
    vi.spyOn(realApi, "push").mockResolvedValue(view);
    const remove = vi.spyOn(realApi, "unsubscribePush").mockResolvedValue(view);
    const send = vi.spyOn(realApi, "testPush").mockResolvedValue({ sent: 1, removed: 0 });
    expect((await disconnectPush()).ok).toBe(false);
    expect((await sendTestPush()).ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
    const unsubscribe = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(true);
    own.getSubscription.mockResolvedValue({ endpoint: "own", unsubscribe } as unknown as PushSubscription);
    expect((await disconnectPush()).ok).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect((await disconnectPush()).ok).toBe(true);
    expect(remove).toHaveBeenCalledExactlyOnceWith("own");
  });
});

describe("通知中心里已经读完的对话", () => {
  afterEach(() => vi.unstubAllGlobals());

  const notification = (url: string) => ({ data: { url }, close: vi.fn() });

  it("通知里的地址按 pushTarget 的写法找回对话", () => {
    expect(targetOfPushUrl("/?a=hob")).toBe("assistant:hob");
    expect(targetOfPushUrl("https://hob.example/?a=hob")).toBe("assistant:hob");
    expect(targetOfPushUrl("/#/chat/writer/topic/t1")).toBe("assistant:writer@t1");
    expect(targetOfPushUrl("/#/chat/writer/jobs")).toBe("assistant:writer");
    expect(targetOfPushUrl("/#/group/g1")).toBe("group:g1");
    // 认不出对话的（首页、设置、测试通知）不动
    expect(targetOfPushUrl("/")).toBeNull();
    expect(targetOfPushUrl("/#/settings/push")).toBeNull();
  });

  it("回到前台只收掉已经读完的对话，未读的和认不出的留着", () => {
    const readGroup = notification("/#/group/g1");
    const unreadGroup = notification("/#/group/g2");
    const unreadTopic = notification("/#/chat/writer/topic/t1");
    const testNotice = notification("/");
    const closed = closeReadNotifications(
      [readGroup, unreadGroup, unreadTopic, testNotice],
      (target) => target === "group:g2" || target === "assistant:writer@t1",
    );
    expect(closed).toBe(1);
    expect(readGroup.close).toHaveBeenCalledTimes(1);
    expect(unreadTopic.close).not.toHaveBeenCalled();
    expect(unreadGroup.close).not.toHaveBeenCalled();
    expect(testNotice.close).not.toHaveBeenCalled();
  });

  it("打开一个对话时只收掉这个对话的通知", async () => {
    const same = notification("/#/group/g1");
    const other = notification("/#/group/g2");
    vi.stubGlobal("location", { href: "https://hob.example/" });
    vi.stubGlobal("navigator", {
      serviceWorker: { getRegistration: async () => ({ scope: "https://hob.example/", active: {}, getNotifications: async () => [same, other] }) },
    });
    await closeShownNotificationsOf("group:g1");
    expect(same.close).toHaveBeenCalledTimes(1);
    expect(other.close).not.toHaveBeenCalled();
  });

  it("没有 service worker 或通知权限时静默什么都不做", async () => {
    vi.stubGlobal("navigator", {});
    await expect(closeReadShownNotifications(() => false)).resolves.toBeUndefined();
    await expect(closeShownNotificationsOf("group:g1")).resolves.toBeUndefined();
  });
});
