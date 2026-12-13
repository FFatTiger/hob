import type { Frame, Page } from "playwright-core";
import type { HobRuntime } from "./runtime.ts";
import { desktopProfile, DesktopToolSession, pageFunction, rememberFilledSecret } from "./desktop-tools.ts";
import { assertScreenBelongsToAssistant, credentialCandidates, fillInputAt, hideSecrets, matchingCandidates, pageInfo, type LoginDesktopTarget } from "./login.ts";
import { credentialUriText, displayHostOf } from "./uri-match.ts";
import { encodeBase32, parseTotpSecret, totpCode } from "./totp.ts";

/** 这个助手能不能用「存两步验证密钥」：要有带 save 角色且开了「代填两步验证码」的密码管理插件。 */
export function totpSetupAvailable(runtime: HobRuntime, assistantId: string): boolean {
  const desktop = runtime.desktop.view();
  if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) return false;
  return runtime.plugins.credentialProviders(assistantId, "save").some((provider) => runtime.plugins.fillsTotp(provider.pluginId));
}

/** 工具说明只写做什么、参数怎么填（单聊、群和任务里同一句）。 */
export const SAVE_2FA_DESCRIPTION = "用户要在网站上开启两步验证（两步登录、2FA）时用：Hob 从云桌面浏览器当前页面读出网站显示的密钥（文字或 otpauth:// 链接；只显示二维码的页面读不了），存进密码管理器里这个网站的登录，再把当前的验证码填进页面上的验证码框。密钥和验证码不经过你：页面上显示的那串密钥不要读出来抄进任何参数或回复。先打开网站的两步验证设置页再调用；site 写网站网址或名称，不填就按当前页面的网址找；同一个网站存了几个账号时 account 写用户名。存好填好以后由你点确认按钮。";

/** 页面上一个像密钥的东西：原文和它周围的文字。判断在服务端做，页面上只收集。 */
export type TotpCandidate = { value: string; where: "link" | "input" | "text"; hint: string };

/**
 * 在页面里找显示出来的两步验证密钥：otpauth:// 链接、输入框里的值、文字里像 base32 的那串。
 * 这个函数经 pageFunction 送进页面执行，不能引用外面的东西；只返回候选，不判断哪个是。
 */
function collectInPage(): TotpCandidate[] {
  const out: TotpCandidate[] = [];
  for (const link of Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
    if (/^otpauth:\/\//i.test(link.href)) out.push({ value: link.href, where: "link", hint: (link.closest("p, li, dd, td, label, section, form, div") ?? link).textContent?.replace(/\s+/g, " ").trim().slice(0, 160) ?? "" });
  }
  for (const field of Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea"))) {
    if (field.type === "hidden" || field.type === "password") continue;
    const value = (field.value ?? "").trim();
    if (value && (/^otpauth:\/\//i.test(value) || (/^[A-Za-z2-7][A-Za-z2-7 -]{11,}$/.test(value) && /[2-7]/.test(value)))) out.push({ value, where: "input", hint: (field.closest("p, li, dd, td, label, section, form, div") ?? field).textContent?.replace(/\s+/g, " ").trim().slice(0, 160) ?? "" });
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const element = node.parentElement;
    if (!element || element.closest("script, style, noscript, option")) continue;
    const text = node.nodeValue ?? "";
    if (!/[A-Za-z2-7]{4}/.test(text)) continue;
    const hint = (element.closest("p, li, dd, td, label, section, form, div") ?? element).textContent?.replace(/\s+/g, " ").trim().slice(0, 160) ?? "";
    for (const match of text.matchAll(/otpauth:\/\/[^\s"'<>]+/gi)) out.push({ value: match[0], where: "text", hint });
    for (const match of text.matchAll(/\b[A-Za-z2-7]{4}(?:[ -][A-Za-z2-7]{4}){2,15}\b/g)) out.push({ value: match[0], where: "text", hint });
    for (const match of text.matchAll(/\b[A-Za-z2-7]{16,}\b/g)) out.push({ value: match[0], where: "text", hint });
  }
  return out;
}

/** 扫一个 frame；跳走或已卸载的 frame 当没有。 */
export async function scanTotpSecret(frame: Frame): Promise<TotpCandidate[]> {
  try { return await frame.evaluate(pageFunction(collectInPage)); } catch { return []; }
}

const HINT = /secret|key|密钥|密匙|手动|manual|totp|2fa|两步|验证器|authenticator|otpauth/i;

/**
 * 从候选里挑最像密钥的一个：解析得了才算；链接最可信，输入框次之；周围的文字像在讲密钥的排前面。
 * 文字里的候选要带至少一个数字（2–7）：密钥是随机的，几乎没有全字母的，而页面上大写的长单词很多。
 */
/** 页面上找到的密钥：存进密码管理器用的规范写法，加上页面上显示它的几种原样（链接、分组文字），后面快照里要抹掉。 */
export type PickedTotpSecret = { value: string; shown: string[] };

/** 同一个密钥的身份证：算法、位数、周期和密钥字节。 */
function keyId(secret: Extract<ReturnType<typeof parseTotpSecret>, { kind: "key" }>): string {
  return `${secret.algorithm}:${secret.digits}:${secret.period}:${secret.key.toString("hex")}`;
}

/** 存进密码管理器的写法：缺省参数（6 位、30 秒、SHA1）就只存 base32 密钥本身，别的参数照 otpauth:// 地址原样存。 */
export function canonicalTotp(secret: Extract<ReturnType<typeof parseTotpSecret>, { kind: "key" }>, original: string): string {
  return secret.digits === 6 && secret.period === 30 && secret.algorithm === "SHA1" ? encodeBase32(secret.key) : original;
}

/**
 * 从候选里挑最像密钥的一个：解析得了才算；链接最可信，输入框次之；周围的文字像在讲密钥的排前面。
 * 文字里的候选要带至少一个数字（2–7）：密钥是随机的，几乎没有全字母的，而页面上大写的长单词很多。
 * shown 是页面上显示同一个密钥的几种原样（otpauth:// 链接、分组的文字），用来从助手后面的快照里抹掉。
 */
export function pickTotpSecret(candidates: TotpCandidate[]): PickedTotpSecret | undefined {
  type Key = Extract<ReturnType<typeof parseTotpSecret>, { kind: "key" }>;
  const parsed: { key: Key; id: string; candidate: TotpCandidate }[] = [];
  for (const candidate of candidates) {
    if (candidate.where === "text" && !/[2-7]/.test(candidate.value)) continue;
    let secret: ReturnType<typeof parseTotpSecret>;
    try { secret = parseTotpSecret(candidate.value); } catch { continue; }
    if (secret.kind !== "key") continue;
    parsed.push({ key: secret, id: keyId(secret), candidate });
  }
  let best: { id: string; score: number } | undefined;
  const seen = new Set<string>();
  for (const { id, candidate } of parsed) {
    if (seen.has(id)) continue;
    seen.add(id);
    const score = (candidate.where === "link" ? 3 : candidate.where === "input" ? 2 : 0) + (HINT.test(candidate.hint) ? 2 : 0);
    if (!best || score > best.score) best = { id, score };
  }
  if (!best) return undefined;
  const chosen = parsed.find((entry) => entry.id === best.id)!;
  const shown = [...new Set(parsed.filter((entry) => entry.id === best.id).map((entry) => entry.candidate.value))];
  const value = canonicalTotp(chosen.key, chosen.candidate.value);
  return { value, shown: [...new Set([value, ...shown])] };
}

/** 当前页面（各 frame 里第一个找到的）上的密钥；找不到返回 undefined。 */
async function findSecretOnPage(page: Page): Promise<PickedTotpSecret | undefined> {
  const main = page.mainFrame();
  for (const frame of [main, ...page.frames().filter((frame) => frame !== main)]) {
    const found = pickTotpSecret(await scanTotpSecret(frame));
    if (found) return found;
  }
  return undefined;
}

/**
 * 用户让助手在网站上开启两步验证时用：Hob 从当前页面读出网站显示的密钥，存进密码管理器里这个网站的登录（其余字段保留原值），
 * 再把当前的验证码填进页面上的验证码框。密钥和验证码不经过模型：返回给模型的那句不带它们，报错里也不带。
 */
export async function saveTotpFromPage(
  runtime: HobRuntime,
  assistantId: string,
  site: string | undefined,
  account: string | undefined,
  target: LoginDesktopTarget = {},
): Promise<string> {
  const savers = runtime.plugins.credentialProviders(assistantId, "save");
  const providers = savers.filter((provider) => runtime.plugins.fillsTotp(provider.pluginId));
  if (!providers.length) {
    const names = [...new Set(savers.map((provider) => provider.providerName))].join("、");
    return names
      ? `${names}没开「代填两步验证码」，Hob 不能替用户存密钥、填验证码。告诉用户：要 Hob 代办，到「插件 → ${names}」打开「代填两步验证码」；不打开就请用户自己把密钥填进验证器应用。`
      : "没有能存登录的密码管理插件，Hob 存不了两步验证密钥。请用户自己把密钥填进验证器应用。";
  }
  const screenId = target.screenId ?? runtime.desktopScreens?.primaryScreenId(assistantId) ?? desktopProfile(assistantId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  target.assertScreenUnchanged?.();
  const session = new DesktopToolSession(
    runtime,
    assistantId,
    false,
    undefined,
    false,
    undefined,
    undefined,
    { screenId, ...(target.ownerJobId ? { ownerJobId: target.ownerJobId } : {}) },
  );
  const secrets: string[] = [];
  try {
    return await session.withCurrentPage(async (page) => {
      target.assertScreenUnchanged?.();
      const info = await pageInfo(page);
      const host = displayHostOf(info.url) ?? info.host;
      let candidates = await credentialCandidates(runtime, assistantId, (site ?? "").trim() || info.host, account, info.url);
      if (!candidates.length && info.frameUrl !== info.pageUrl) candidates = await credentialCandidates(runtime, assistantId, info.host, account, info.url);
      target.assertScreenUnchanged?.();
      const matched = matchingCandidates(candidates, info.url).filter((candidate) => providers.some((provider) => provider.pluginId === candidate.provider));
      if (!matched.length) throw new Error(`密码管理器里没有 ${host} 的登录，不知道把两步验证密钥存到哪一条。先用 login 的录入卡或密码管理插件的保存登录把账号存进去，再调一次。`);
      if (matched.length > 1) throw new Error(`密码管理器里有几条 ${host} 的登录（${[...new Set(matched.map((candidate) => candidate.username))].join("、")}），说不清是哪一条：account 写明用户名再调一次。`);
      const candidate = matched[0]!;
      const provider = providers.find((item) => item.pluginId === candidate.provider)!;
      // 其余字段要从密码管理器原样取回来再存（save 的 name / uris / password 都是必填）
      const reader = runtime.plugins.credentialProviders(assistantId, "secret").find((item) => item.pluginId === candidate.provider);
      if (!reader) throw new Error(`${provider.providerName} 的密码读取工具现在不可用。`);
      const secret = await runtime.plugins.callCredential(reader, { id: candidate.id });
      const password = typeof secret.password === "string" ? secret.password : "";
      if (!password) throw new Error(`${provider.providerName} 里这条登录没有存密码，存不回去。`);
      secrets.push(password);
      const totp = await findSecretOnPage(page);
      if (!totp) throw new Error(`当前页面（${info.url}）上没有找到文字或 otpauth:// 链接形式的密钥（只显示二维码的页面现在读不了）。请用户在网站上点「无法扫码／手动输入」把密钥显示成文字后再调一次，或者让用户自己把密钥填进验证器应用。`);
      target.assertScreenUnchanged?.();
      // 页面上显示这串密钥的几种原样（链接、分组文字）都记下：助手后面的快照里要抹掉；报错里也不带
      const shown = [...new Set(totp.shown.flatMap((value) => [value, value.replace(/[\s-]/g, "")]))];
      secrets.push(...shown);
      rememberFilledSecret(runtime, screenId, ...shown);
      await runtime.plugins.callCredential(provider, {
        id: candidate.id,
        name: candidate.name,
        uris: candidate.uris.map((entry) => credentialUriText(entry)),
        username: typeof secret.username === "string" && secret.username ? secret.username : candidate.username,
        password,
        ...(candidate.folder ? { folder: candidate.folder } : {}),
        ...(typeof secret.notes === "string" ? { notes: secret.notes } : {}),
        totp: totp.value,
      });
      // 存好以后网站一般要输一次当前验证码确认开启：Hob 算出来填进去
      target.assertScreenUnchanged?.();
      const after = await pageInfo(page);
      const saved = `已把 ${host} 的两步验证密钥存进 ${provider.providerName}（${candidate.name} · ${candidate.username}），其余信息不变`;
      if (after.otpIndex === undefined) return `${saved}。页面上没有验证码框；网站要输入一次当前验证码确认时，调 login 让 Hob 填。`;
      const code = (await totpCode(totp.value)).code;
      secrets.push(code);
      rememberFilledSecret(runtime, screenId, code);
      await fillInputAt(page, after, after.otpIndex, code);
      return `${saved}，并把当前的验证码填进了页面上的验证码框。接下来点确认按钮；网站说验证码不对就告诉用户，并让用户核对密码管理器里这条登录的两步验证密钥。`;
    }, site);
  } catch (error) {
    throw new Error(hideSecrets(error, secrets));
  } finally { await session.dispose(); }
}
