import { t } from "../../shared/i18n.ts";
// 浏览器这边的推送：VAPID 公钥转字节、订阅 / 退订、设备名、收起已经读过的通知。纯函数单独拿出来方便测。
import { targetOfPushUrl } from "../../shared/push-target.ts";
import type { PushSubscriptionJson } from "../../shared/types.ts";

export const PUSH_PROMPT_DISMISSED = "hob.push-prompt-dismissed";

export interface PushPromptConditions {
  supported: boolean;
  subscribed: boolean;
  permission: NotificationPermission;
  dismissed: boolean;
  hasReply: boolean;
  inChat?: boolean;
  sessionDismissed?: boolean;
}

export function canShowPushPrompt(conditions: PushPromptConditions): boolean {
  return (
    conditions.supported &&
    !conditions.subscribed &&
    conditions.permission !== "denied" &&
    !conditions.dismissed &&
    !conditions.sessionDismissed &&
    conditions.hasReply &&
    conditions.inChat !== false
  );
}

/** 当前是否停留在单聊、群或话题对话页（电脑看 sel/gsel，手机还要在 chat 页）。 */
export function isInChatView(view: { page: string; sel: string | null; gsel: string | null; mobile?: string }, narrow: boolean): boolean {
  return view.page === "main" && Boolean(view.sel || view.gsel) && (!narrow || view.mobile === "chat");
}

/** 设备名：设置页靠它区分几台设备，只看 UA 里的显眼标记，不做指纹。 */
export function deviceLabel(userAgent: string): string {
  if (/iPhone/i.test(userAgent)) return "iPhone";
  if (/iPad/i.test(userAgent)) return "iPad";
  if (/Android/i.test(userAgent)) return "Android";
  if (/Macintosh|Mac OS X/i.test(userAgent)) return "Mac";
  if (/Windows/i.test(userAgent)) return "Windows";
  if (/Linux/i.test(userAgent)) return "Linux";
  return t("浏览器");
}

/** VAPID 公钥是 base64url，PushManager 要 Uint8Array。 */
export function base64ToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** 页面里能不能用推送（iOS 上要先把 Hob 加到主屏幕，从主屏幕打开才有 PushManager）。 */
export type PushSupportIssue = "insecure-context" | "unsupported" | "ios-standalone";

export function pushSupportIssue(): PushSupportIssue | null {
  if (
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator) ||
    typeof window === "undefined" ||
    !window.isSecureContext ||
    !("PushManager" in window) ||
    !("Notification" in window)
  ) {
    if (typeof window !== "undefined" && !window.isSecureContext) return "insecure-context";
    return "unsupported";
  }
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (!ios) return null;
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true;
  return standalone ? null : "ios-standalone";
}

export function pushSupported(): boolean {
  return pushSupportIssue() === null;
}

/** 现有订阅用的是不是这把公钥（拿不到就当不是，重订一次没坏处） */
export function sameKey(current: ArrayBuffer | null | undefined, expected: Uint8Array): boolean {
  if (!current || current.byteLength !== expected.length) return false;
  const bytes = new Uint8Array(current);
  return bytes.every((byte, i) => byte === expected[i]);
}

export function subscriptionJson(subscription: PushSubscription): PushSubscriptionJson | null {
  const json = subscription.toJSON();
  const p256dh = json.keys?.p256dh ?? "";
  const auth = json.keys?.auth ?? "";
  if (!json.endpoint || !p256dh || !auth) return null;
  return { endpoint: json.endpoint, keys: { p256dh, auth } };
}

/** 这台设备现在的订阅（没有就是 null）。 */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** 通知中心里已经显示的通知（Notification 够用的一部分）。 */
export interface ShownNotification {
  data?: { url?: string } | null;
  close(): void;
}

/**
 * 关掉已经读过的对话留下的通知：按通知里的地址找到对应的对话，没有未读就收掉。
 * 认不出对话的（比如「发送测试通知」）和还有未读的留着。返回关了几条。
 */
export function closeReadNotifications(
  items: readonly ShownNotification[],
  hasUnread: (target: string) => boolean,
): number {
  let closed = 0;
  for (const item of items) {
    const target = targetOfPushUrl(item.data?.url ?? "");
    if (!target || hasUnread(target)) continue;
    item.close();
    closed += 1;
  }
  return closed;
}

/** 页面在浏览器里注册的那份 service worker；不支持或没注册就是 null。 */
async function currentRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    return (await navigator.serviceWorker.getRegistration()) ?? null;
  } catch {
    return null;
  }
}

async function shownNotifications(): Promise<ShownNotification[]> {
  const registration = await currentRegistration();
  if (!registration?.getNotifications) return [];
  try {
    return await registration.getNotifications();
  } catch {
    return [];
  }
}

/** 页面回到前台（启动、切回来）：在这个设备上把已经读完的对话通知收掉（iOS 不能远程撤回，只能这样补）。 */
export async function closeReadShownNotifications(hasUnread: (target: string) => boolean): Promise<void> {
  closeReadNotifications(await shownNotifications(), hasUnread);
}

/** 用户打开了这个对话：它的通知不用再留在通知中心里。 */
export async function closeShownNotificationsOf(target: string): Promise<void> {
  for (const item of await shownNotifications()) {
    if (targetOfPushUrl(item.data?.url ?? "") === target) item.close();
  }
}

/** 申请权限并订阅；被拒绝时把原因交给调用方显示。 */
export async function subscribePush(publicKey: string): Promise<{ subscription: PushSubscriptionJson } | { error: string }> {
  const issue = pushSupportIssue();
  if (issue === "insecure-context") return { error: t("推送需要 HTTPS，请使用 HTTPS 访问 Hob。") };
  if (issue !== null) return { error: t("这个浏览器不支持推送") };
  let permission = Notification.permission;
  if (permission === "default") {
    try {
      permission = await Notification.requestPermission();
    } catch {
      return { error: t("浏览器拒绝授予通知权限") };
    }
  }
  if (permission !== "granted") return { error: t("浏览器未授予通知权限") };
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return { error: t("离线页面尚未就绪，请刷新后重试") };
  const key = base64ToBytes(publicKey);
  let subscription = await registration.pushManager.getSubscription();
  // 浏览器里留着的订阅可能是旧密钥订的（服务端重置过）：推送服务会拒收，退掉重订
  if (subscription && !sameKey(subscription.options.applicationServerKey, key)) {
    try {
      await subscription.unsubscribe();
    } catch {
      // 退不掉的话，下面重订会报错
    }
    subscription = null;
  }
  if (!subscription) {
    try {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key.buffer as ArrayBuffer,
      });
    } catch (error) {
      // 无痕窗口、浏览器没连上推送服务都在这里失败
      return { error: t("浏览器订阅推送失败：{error}", { error: error instanceof Error ? error.message : String(error) }) };
    }
  }
  const json = subscriptionJson(subscription);
  if (!json) return { error: t("浏览器返回的订阅信息不完整") };
  return { subscription: json };
}
