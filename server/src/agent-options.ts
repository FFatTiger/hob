// 编程助手能选的模型和思考强度：把用户说的叫法（比如 sonnet）对到它认的那一个。
export interface AgentChoice { /** 它认的写法 */ value: string; name: string }
/** 这次会话按用户的要求换成了什么 */
export interface AgentPick { model?: AgentChoice; thinking?: AgentChoice }

const LISTED = 60;
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** 先找一样的，再找包含它的，只有一个才算数（同一个模型常有几个供应商）；对不上就抛错，写明能选哪些 */
export function pickAgentChoice(wanted: string, choices: readonly AgentChoice[], what: "模型" | "思考强度", agentName: string): AgentChoice {
  const want = plain(wanted);
  const by = (match: (text: string) => boolean) => choices.filter(({ value, name }) => match(plain(value)) || match(plain(name)));
  const same = want ? by((text) => text === want) : [];
  const near = same.length || !want ? same : by((text) => text.includes(want));
  if (near.length === 1) return near[0]!;
  if (!choices.length) throw new Error(`${agentName} 在这台电脑上没有可以选的${what}，去掉这一项就用它自己的设置。`);
  const from = near.length ? near : choices;
  const list = from.slice(0, LISTED).map(({ value, name }) => (plain(name) === plain(value) ? value : `${value}（${name}）`)).join("、");
  throw new Error(`${agentName} 的${what}里${near.length ? `，「${wanted}」对得上的不止一个` : `没有「${wanted}」`}。能选的：${list}${from.length > LISTED ? ` 等 ${from.length} 个` : ""}。`);
}
