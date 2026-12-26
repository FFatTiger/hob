// 主助手帮用户接电脑、接聊天渠道、改别人账号这类事时发的两种卡：
// - 接入卡（setup）：用户自己动手的那一步在卡上做，接好了卡自己变成完成，结果回到对话；
// - 确认卡（confirm）：助手要做的事先请用户点头，点了由服务端来做，助手只收到结果。
import { t } from "../../shared/i18n.ts";
import { CODING_AGENT_ACCESS, HOB_SIDE, SYSTEMS, type CodingAgentAccess, type ComputerSetup, type ComputerView } from "../../shared/computers.ts";
import type { Card, CardActionRequest, CardRecord, ChannelSetup, Place } from "../../shared/types.ts";
import { nextCardVersion } from "./app-cards.ts";
import { publicCardRecord } from "./cards.ts";
import { nodeTitle } from "./channels/binding.ts";
import { codingAgentSpec, type CodingAgentSpec } from "./computers/coding-agents.ts";
import { pickHobAddress } from "./hob-address.ts";
import { newId } from "./ids.ts";
import type { OwnerNode } from "./ownership.ts";
import { placeFields, placeOf, samePlace } from "./place.ts";
import type { HobRuntime } from "./runtime.ts";
import { sanitizeErrorSummary } from "./text.ts";
import { isRunningInContainer } from "./tailscale.ts";

type Answer = { status: number; body: unknown };

const button = (text: string, kind: string, type: "default" | "primary_filled" | "danger" = "default", more: Record<string, string> = {}) =>
  ({ tag: "button" as const, text, type, behaviors: [{ type: "callback" as const, value: { kind, ...more } }] });

const openCards = ({ store }: HobRuntime): CardRecord[] => store.cards().filter((card) => card.status === "open");

function save(runtime: HobRuntime, record: CardRecord, patch: Partial<CardRecord>): CardRecord {
  const next: CardRecord = { ...record, ...patch, version: nextCardVersion(record), updatedAt: new Date().toISOString() };
  runtime.store.saveCard(next);
  runtime.bus.emit({ type: "card", card: publicCardRecord(next) });
  return next;
}

/** 卡片到此为止，结果作为一条事件交给发卡的助手 */
async function finish(runtime: HobRuntime, record: CardRecord, reply: string, patch: Partial<CardRecord>): Promise<CardRecord> {
  const done = save(runtime, record, { ...patch, status: "done", feedback: patch.feedback, pendingDelivery: { id: newId("cev-"), text: reply, createdAt: new Date().toISOString() } });
  await runtime.router.deliverCardAnswer(done.id);
  return publicCardRecord(done);
}

// ---------- 确认卡 ----------

export interface ConfirmAsk {
  /** CONFIRMED 里的哪一件 */
  action: string;
  args: Record<string, unknown>;
  title: string;
  /** 写清同意以后会怎样，用户看的 */
  lines: string[];
  button: string;
  danger?: boolean;
  /** 同意有两种：另一个按钮，点了把 value 一起交给 CONFIRMED */
  other?: { text: string; value: Record<string, string> };
}

/** 用户同意以后做什么，pressed 是他点的那个按钮带的值。返回给助手看的结果；抛的错也给助手看。 */
const CONFIRMED: Record<string, (runtime: HobRuntime, args: any, pressed: Record<string, unknown>) => Promise<string> | string> = {
  "computers.pair": (runtime, { computers }: { computers: ComputerToPair[] }) => {
    const windows = computers.some(({ system }) => system === "windows");
    const { address, addresses } = pickHobAddress(runtime);
    const lines = computers.map(({ name, system }) => {
      const pairing = runtime.computers.startPairing(address, { minutes: 30, addresses });
      return `- ${name}（${system === "windows" ? "Windows，在 PowerShell 里运行" : "macOS / Linux"}）：\n${pairing[system].both}`;
    });
    const others = addresses.filter((item) => item.url !== address).map((item) => `${item.url}（${item.kind}）`);
    const addressHint = others.length
      ? `命令里使用的地址是 ${address}；如果目标电脑在别的网络里，可以把命令里的地址替换成：${others.join("、")}。`
      : `命令里使用的地址是 ${address}。`;
    return [
      "用户同意接入。在每台电脑上，以平时使用那台电脑的系统用户运行它自己的命令：下载连接程序、配对、设成自动连接一次做完。命令 30 分钟内有效，各用一次；那台电脑上要有 Node.js 22 或更高版本。",
      addressHint,
      ...lines,
      `运行完用 show_settings("computers") 看在不在线。${windows ? "Windows 上如果是通过 SSH 运行的，断开 SSH 以后后台程序会停，要等有人在那台电脑上登录才会再连。" : ""}`,
    ].join("\n");
  },
  "computers.remove": (runtime, { id, name }: { id: string; name: string }) =>
    (runtime.computers.remove(id) ? `用户同意，电脑「${name}」（${id}）已经移除，那台电脑上的文件没有动。` : `电脑 ${id} 已经不在列表里了。`),
  "computers.agent": async ({ computers }, { computer, agent }: { computer: string; agent: string }, pressed) => {
    const access: CodingAgentAccess = pressed.access === "ask" ? "ask" : "full";
    const view = await computers.patch(computer, { agents: { ...computers.allowedAgents(computer), [agent]: access } });
    if (!view) return `电脑 ${computer} 已经不在列表里了。`;
    return `用户开启了电脑「${view.name}」上的 ${codingAgentSpec(agent)!.name}，权限是「${CODING_AGENT_ACCESS[access]}」。接着用 start_job 把刚才那件事交给它，agent 填 ${agent}@${computer}。`;
  },
  "channels.remove": async ({ channels }, { id, name }: { id: string; name: string }) => {
    if (!channels.store.line(id)) return `线路 ${id} 已经不在了。`;
    await channels.deleteLine(id);
    return `用户同意，线路「${name}」（${id}）已经删除，凭据一起清掉了，对话都还在。`;
  },
  "channels.bind": ({ channels, store }, { id, node }: { id: string; node: OwnerNode }) => {
    const result = channels.bindLine(id, node, true);
    if (!result.ok) throw new Error(result.error);
    return `用户同意，线路 ${id} 已经改接「${nodeTitle(node, store)}」，它下面的话题一起跟着走。`;
  },
  "remote-access.set": async (runtime, { mode, url }: { mode: "off" | "funnel" | "manual"; url?: string }) => {
    const view = await runtime.tailscale.setMode(mode, url);
    if (view.problem) {
      const parts = [view.problem.text];
      if (view.problem.link) parts.push(`启用链接：${view.problem.link}`);
      if (view.problem.command) parts.push(`请运行：${view.problem.command}`);
      throw new Error(parts.join("\n"));
    }
    if (mode === "off") return "用户同意，远程访问已关闭。";
    if (mode === "manual") return `用户同意，远程访问地址已改为 ${view.url}。`;
    return `用户同意，公网远程访问已开启：${view.url ?? ""}。`;
  },
};

export async function askConfirm(runtime: HobRuntime, assistantId: string, place: Place | undefined, ask: ConfirmAsk): Promise<void> {
  const { action, args, title, lines } = ask;
  const same = JSON.stringify({ action, args });
  if (openCards(runtime).some((card) => card.confirm && JSON.stringify(card.confirm) === same && samePlace(placeOf(card), place))) {
    throw new Error("这件事已经有一张等用户确认的卡片，等他处理。");
  }
  const card: Card = {
    schema: "2.0",
    header: { title },
    body: { elements: [
      ...(lines.length ? [{ tag: "markdown" as const, content: lines.join("\n") }] : []),
      // 三个按钮是竖着排的，主要的放最上面；两个并排，主要的在右边
      ...(ask.other
        ? [button(ask.button, "confirm", "primary_filled"), button(ask.other.text, "confirm", "default", ask.other.value), button(t("取消"), "cancel")]
        : [button(t("取消"), "cancel"), button(ask.button, "confirm", ask.danger ? "danger" : "primary_filled")]),
    ] },
  };
  await runtime.router.addCard(assistantId, { id: newId("c-"), owner: { type: "assistant", assistantId }, confirm: { action, args }, ...placeFields(place), card, status: "open", createdAt: new Date().toISOString() }, place);
}

/** 用户点名的编程助手还没有开启：先看它在那台电脑上能不能用，能用才请用户本人开启。用不了就抛错，把原因说给助手 */
export async function askCodingAgent(runtime: HobRuntime, assistantId: string, place: Place | undefined, { computer, agent, title }: { computer: ComputerView; agent: CodingAgentSpec; title: string }): Promise<void> {
  const where = `电脑「${computer.name}」上的 ${agent.name}`;
  const next = "任务没有开始。把原因告诉用户，问他是处理好以后再交给它，换一个，还是由你来做，等他定了再动手。";
  let found;
  try { found = (await runtime.computers.detectAgents(computer.id))?.find(({ id }) => id === agent.id); }
  catch (error) { throw new Error(`${where} 还没有开启，现在也开不了：${error instanceof Error ? error.message : String(error)}${next}`); }
  if (!found) throw new Error(`${where} 用不了：${computer.id === HOB_SIDE && isRunningInContainer() ? "Hob 运行在容器里，本机就是这个容器，里面没有装它。用户装在自己电脑上的，要先用 connect_computer 把那台电脑接进来。" : "那台电脑上没有找到它，多半是没有安装。"}${next}`);
  if (found.problem) throw new Error(`${where} 用不了：${found.problem}${found.version ? `（现在是 ${found.version}）` : ""}。${next}`);
  await askConfirm(runtime, assistantId, place, {
    action: "computers.agent", args: { computer: computer.id, agent: agent.id },
    title: t("在「{computer}」上开启 {agent}", { computer: computer.name, agent: agent.name }),
    lines: [
      t("要交给它的任务：{title}", { title }),
      "",
      t("- **完全访问**：运行命令、修改文件时不再询问。\n- **需要批准**：运行命令、修改文件前，先在对话中询问。"),
      "",
      agent.adapter ? t("使用该电脑上已登录的账号和额度。首次开启会在该电脑上安装连接组件（约 90 MB）。") : t("使用该电脑上已有的账号、模型和额度。"),
    ],
    button: t("开启，完全访问"),
    other: { text: t("开启，需要批准"), value: { access: "ask" } },
  });
}

/** 要下载安装、一两分钟才做完的：先收起卡片，做完再告诉助手，免得手机上等到超时。 */
const IN_BACKGROUND = new Set(["computers.agent"]);

const running = new Set<string>();

export async function answerConfirmCard(runtime: HobRuntime, record: CardRecord, input: CardActionRequest): Promise<Answer> {
  const kind = (input.action as { kind?: unknown }).kind, title = record.card.header?.title ?? "";
  const buttonText = input.button_text || (kind === "confirm" ? t("确定") : t("取消")), result = { action: input.action, buttonText };
  if (kind === "cancel") return { status: 200, body: { card: await finish(runtime, record, `用户没有同意「${title}」，什么都没有做。`, { result }) } };
  if (kind !== "confirm") return { status: 400, body: { error: t("卡片操作无效") } };
  if (running.has(record.id)) return { status: 409, body: { error: t("这张卡片已操作") } };
  running.add(record.id);
  try {
    const { action, args } = record.confirm!;
    const settle = async (from: CardRecord): Promise<CardRecord> => {
      try {
        return await finish(runtime, from, await CONFIRMED[action]!(runtime, args, input.action as Record<string, unknown>), { result });
      } catch (error) {
        const reason = sanitizeErrorSummary(error, { fallback: t("操作失败，请稍后重试。") });
        return finish(runtime, from, `用户同意了「${title}」，但没有做成：${reason}`, { result, feedback: { toast: { type: "error", content: reason } } });
      }
    };
    if (!IN_BACKGROUND.has(action)) return { status: 200, body: { card: await settle(record) } };
    // ponytail: 做到一半 Hob 重启，助手收不到结果；开关没变，用户再说一声就行
    const closed = save(runtime, record, { status: "done", result });
    void settle(closed).catch((error: unknown) => console.error(`确认卡没有收尾：${error instanceof Error ? error.message : String(error)}`));
    return { status: 200, body: { card: publicCardRecord(closed) } };
  } finally { running.delete(record.id); }
}

// ---------- 接入电脑 ----------

export interface ComputerToPair { name: string; system: "unix" | "windows" }

/** 不认识接入卡的客户端看到的样子：同一条命令，加一个取消 */
function computerCard({ name, system, ...commands }: ComputerSetup): Card {
  return {
    schema: "2.0",
    header: { title: t("接入电脑：{name}", { name }) },
    body: { elements: [
      { tag: "markdown", content: `${system === "windows" ? t("在要接入的电脑上打开 PowerShell，运行以下命令：") : t("在要接入的电脑上打开终端，运行以下命令：")}\n\`\`\`\n${commands[system].both}\n\`\`\`` },
      button(t("取消"), "cancel"),
    ] },
  };
}

function computerSetup(runtime: HobRuntime, cardId: string, { name, system }: ComputerToPair, requestedAddress?: string): ComputerSetup {
  const { address, addresses } = pickHobAddress(runtime, undefined, requestedAddress);
  const { expiresAt, unix, windows } = runtime.computers.startPairing(address, { card: cardId, addresses });
  return { kind: "computer", name, system, unix, windows, expiresAt, address, addresses };
}

export async function askComputer(runtime: HobRuntime, assistantId: string, place: Place | undefined, computer: ComputerToPair): Promise<void> {
  // 用户说换一台、再发一次：旧的那张作废，免得留着两条能用的命令
  for (const card of openCards(runtime)) if (card.setup?.kind === "computer" && !card.setup.computer) {
    runtime.computers.cancelPairing(card.id);
    save(runtime, card, { status: "done", setup: { ...card.setup, outcome: "replaced" } });
  }
  const id = newId("c-"), setup = computerSetup(runtime, id, computer);
  await runtime.router.addCard(assistantId, { id, owner: { type: "assistant", assistantId }, setup, ...placeFields(place), card: computerCard(setup), status: "open", createdAt: new Date().toISOString() }, place);
}

export async function answerSetupCard(runtime: HobRuntime, record: CardRecord, input: CardActionRequest): Promise<Answer> {
  const kind = (input.action as { kind?: unknown }).kind, setup = record.setup!;
  if (kind === "renew" && setup.kind === "computer") {
    const rawAddress = (input.action as { address?: unknown }).address;
    if (rawAddress !== undefined && typeof rawAddress !== "string") {
      return { status: 400, body: { error: t("地址格式无效。") } };
    }
    try {
      const next = computerSetup(runtime, record.id, setup, rawAddress);
      return { status: 200, body: { card: publicCardRecord(save(runtime, record, { setup: next, card: computerCard(next) })) } };
    } catch (error) {
      return { status: 400, body: { error: sanitizeErrorSummary(error, { fallback: t("地址格式无效。") }) } };
    }
  }
  if (kind !== "cancel") return { status: 400, body: { error: t("卡片操作无效") } };
  const result = { action: input.action, buttonText: t("取消") };
  if (setup.kind === "channel") {
    // finish 要排在前面：卡先存成 done，删线路时才不会当成「线路在设置里被删了」
    const { logins, store } = runtime.channels;
    const [card] = await Promise.all([
      finish(runtime, record, `用户取消了接入${setup.platformName}，填过的凭据已经清掉。`, { setup: { ...setup, outcome: "cancelled" }, result }),
      logins.cancelCard(record.id),
      setup.line && store.line(setup.line) ? runtime.channels.deleteLine(setup.line) : undefined,
    ]);
    return { status: 200, body: { card } };
  }
  runtime.computers.cancelPairing(record.id);
  const reply = setup.computer
    ? `用户关掉了接入「${setup.name}」的卡片。那台电脑已经配对（${setup.computer}），但还没有连上。`
    : `用户取消了接入「${setup.name}」。`;
  return { status: 200, body: { card: await finish(runtime, record, reply, { setup: { ...setup, outcome: "cancelled" }, result }) } };
}

/** 电脑拿着卡上的命令来配对、连上来，卡跟着变。 */
export function watchComputers(runtime: HobRuntime): void {
  const { computers } = runtime;
  // 配对码只在内存里，重启以后卡上的命令已经不能用
  const now = new Date().toISOString();
  for (const card of openCards(runtime)) if (card.setup?.kind === "computer" && !card.setup.computer && card.setup.expiresAt > now) runtime.store.saveCard({ ...card, setup: { ...card.setup, expiresAt: now } });
  computers.onPaired = (cardId, computer) => {
    const card = runtime.store.card(cardId);
    if (card?.status === "open" && card.setup?.kind === "computer") save(runtime, card, { setup: { ...card.setup, computer: computer.id, name: computer.name } });
  };
  computers.onOnline = ({ id, name, platform }) => {
    for (const card of openCards(runtime)) if (card.setup?.kind === "computer" && card.setup.computer === id) {
      void finish(runtime, card, `「${name}」接好了，现在在线。它是一台 ${SYSTEMS[platform]} 电脑，在工具的 computer 参数里写 ${id}，以后开机或登录后会自动连接。`, { setup: { ...card.setup, outcome: "joined" } })
        .catch((error: unknown) => console.error(`接入电脑的卡片没有收尾：${error instanceof Error ? error.message : String(error)}`));
    }
  };
}

// ---------- 接入聊天渠道 ----------

/** 助手、群、话题的 id → 对话 */
export function nodeById({ store }: HobRuntime, id: string): OwnerNode | undefined {
  if (store.assistant(id)) return { kind: "assistant", assistantId: id };
  const group = store.group(id);
  if (group) return group.parentId ? { kind: "groupTopic", topicId: id } : { kind: "group", groupId: id };
  const owner = store.assistants().find((assistant) => store.assistantTopic(assistant.id, id));
  return owner && { kind: "assistantTopic", assistantId: owner.id, topicId: id };
}

/** 同一平台还开着的接入卡，一次最多一张 */
export const openChannelSetup = (runtime: HobRuntime, platform: string): ChannelSetup | undefined =>
  openCards(runtime).map((card) => card.setup).find((setup): setup is ChannelSetup => setup?.kind === "channel" && setup.platform === platform);

export async function askChannel(runtime: HobRuntime, assistantId: string, place: Place | undefined, { platform, node }: { platform: string; node: OwnerNode }): Promise<void> {
  const { channels, store } = runtime, platformName = channels.mustPlatform(platform).name;
  // 旧的作废；已经填好建出来的线路带到新卡上，不让用户重填凭据
  let line: string | undefined;
  for (const card of openCards(runtime)) if (card.setup?.kind === "channel" && card.setup.platform === platform) {
    save(runtime, card, { status: "done", setup: { ...card.setup, outcome: "replaced" } });
    if (card.setup.line && channels.store.line(card.setup.line)) line = card.setup.line;
    await channels.logins.cancelCard(card.id);
  }
  const setup: ChannelSetup = { kind: "channel", platform, platformName, node, nodeName: nodeTitle(node, store), ...(line ? { line } : {}) };
  const card: Card = {
    schema: "2.0",
    header: { title: t("接入渠道：{name}", { name: platformName }) },
    body: { elements: [{ tag: "markdown", content: t("请在 Hob 网页中扫码或填写凭据，完成接入。") }, button(t("取消"), "cancel")] },
  };
  await runtime.router.addCard(assistantId, { id: newId("c-"), owner: { type: "assistant", assistantId }, setup, ...placeFields(place), card, status: "open", createdAt: new Date().toISOString() }, place);
  if (line) {
    channels.bindLine(line, node);
    channels.changed();
  }
}

/** 线路建好、配对、连上，或者在设置里被删掉，卡跟着变。 */
export function watchChannels(runtime: HobRuntime): void {
  const { channels } = runtime;
  channels.onCardLine = (cardId, line) => {
    const card = runtime.store.card(cardId);
    if (card?.status === "open" && card.setup?.kind === "channel") save(runtime, card, { setup: { ...card.setup, line } });
  };
  const settle = (card: CardRecord, reply: string, setup: ChannelSetup) => void finish(runtime, card, reply, { setup })
    .catch((error: unknown) => console.error(`接入聊天渠道的卡片没有收尾：${error instanceof Error ? error.message : String(error)}`));
  runtime.bus.subscribe((event) => {
    if (event.type !== "channels") return;
    for (const card of openCards(runtime)) {
      const { setup } = card;
      if (setup?.kind !== "channel" || !setup.line) continue;
      const name = setup.platformName, line = channels.store.line(setup.line);
      if (!line) {
        settle(card, `接入${name}时，用户在设置里删掉了这条线路，没有接成。`, { ...setup, outcome: "removed" });
        continue;
      }
      if (!line.owner) continue;
      const { state, notes = [] } = channels.lineView(line.id).status;
      if (state !== "online") continue;
      const bot = `${name}接好了：机器人 ${line.botName}（线路 ${line.id}）`;
      const nodeName = line.node ? nodeTitle(line.node, runtime.store) : "";
      const reply = line.node
        ? [`${bot}，接着「${nodeName}」。用户现在可以在${name}里直接跟它说话。`, ...notes].join(" ")
        : `${bot}，但还没有接到「${setup.nodeName}」：它已经接着别的线路，或者已经不在了。用 update_settings 的 channels 把这条线路接到别的对话。`;
      settle(card, reply, { ...setup, ...(line.node ? { node: line.node } : {}), nodeName, outcome: "joined", ...(line.botName ? { botName: line.botName } : {}) });
    }
  });
}
