// hob approve：在终端查看并回复待确认审批卡片，免去切换浏览器。
import { createInterface } from "node:readline/promises";
import type { AnswerApprovalBody, Approval, ApprovalOption, Bootstrap } from "../../shared/types.ts";
import { formatAuthRequired, isAuthError, resolveCliConnection, type CliClient, type CliClientOptions } from "./cli-client.ts";
import { createStyler, supportsColor } from "./cli-sprite.ts";

export interface RunApproveOptions {
  home: string;
  homeExplicit?: boolean;
  url?: string;
  approvalId?: string;
  choiceKey?: string;
  text?: string;
  json: boolean;
  interactive?: boolean;
  color?: boolean;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  stdinIsTTY?: boolean;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  promptLine?: (question: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  clientFactory?: (opts: CliClientOptions) => CliClient;
}

function isSimpleChoiceApproval(approval: Approval): boolean {
  return !approval.login && !approval.browserHandoff && !approval.questions?.length && !approval.appRelease && approval.options.length > 0;
}

function formatApprovalCard(
  approval: Approval,
  assistantName: string,
  index: number,
  color: boolean,
): string {
  const s = createStyler(color);
  const lines: string[] = [
    `${s.accent(`${index}.`)} ${s.bold(approval.title)} ${s.dim(`[${assistantName} · ${approval.id}]`)}`,
  ];
  if (approval.detail) lines.push(`   ${s.muted(approval.detail)}`);
  if (approval.browserHandoff) {
    lines.push(`   ${s.muted(`浏览器交接卡（${approval.browserHandoff.task}），请在浏览器中完成。`)}`);
  } else if (approval.login) {
    lines.push(`   ${s.muted(`登录确认卡（${approval.login.site}），请在浏览器中完成。`)}`);
  } else if (approval.questions?.length) {
    lines.push(`   ${s.muted(`包含 ${approval.questions.length} 个问题的表单卡，请在浏览器中填写提交。`)}`);
  } else if (approval.appRelease) {
    const label = approval.appRelease.version
      ? `${approval.appRelease.appName} v${approval.appRelease.version}`
      : approval.appRelease.appName;
    lines.push(`   ${s.muted(`应用发布确认卡（${label}），请在浏览器中查看完整审查详情后确认。`)}`);
  } else {
    for (const opt of approval.options) {
      const rec = approval.recommended === opt.key ? ` ${s.ok("（推荐）")}` : "";
      const rule = opt.always ? ` ${s.dim("（将记入规则）")}` : "";
      lines.push(`   ${s.bold(opt.key)}. ${opt.label}${rec}${rule}`);
    }
  }
  return lines.join("\n");
}

function resolveOptionKey(approval: Approval, rawKey: string): ApprovalOption["key"] | undefined {
  const upper = rawKey.trim().toUpperCase();
  const matched = approval.options.find((opt) => opt.key.toUpperCase() === upper);
  return matched?.key;
}

async function defaultPromptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export async function runApprove(options: RunApproveOptions): Promise<number> {
  if (options.text !== undefined && !options.approvalId) {
    options.stderr("使用 --text 时必须指定审批 ID。用法：hob approve <审批 id> --text <答复内容>\n");
    return 1;
  }
  if (options.choiceKey !== undefined && options.text !== undefined) {
    options.stderr("不能同时指定选项键和 --text，请二选一。\n");
    return 1;
  }
  if (options.text !== undefined && !options.text.trim()) {
    options.stderr("--text 答复内容不能为空。\n");
    return 1;
  }

  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
  const stdinIsTTY = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const color = options.color ?? supportsColor(env, isTTY);
  const s = createStyler(color);

  const conn = resolveCliConnection({
    home: options.home,
    homeExplicit: options.homeExplicit,
    url: options.url,
    env,
    fetchImpl: options.fetchImpl,
    clientFactory: options.clientFactory,
  });
  const targetUrl = conn.url;
  const client = conn.client;

  let bootstrap: Bootstrap;
  try {
    bootstrap = await client.getJson<Bootstrap>("/api/bootstrap");
  } catch (error) {
    options.stderr(
      isAuthError(error)
        ? `${formatAuthRequired(targetUrl, conn.usedSavedToken)}\n`
        : `无法连接 Hob 服务（${targetUrl}）：${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }

  const names = new Map(bootstrap.assistants.map((item) => [item.id, item.name]));
  const pending = bootstrap.approvals.filter((item) => item.status === "pending");

  const submitAnswer = async (approval: Approval, body: AnswerApprovalBody): Promise<number> => {
    try {
      const result = await client.postJson<Record<string, unknown>>(`/api/approvals/${encodeURIComponent(approval.id)}`, body);
      if (options.json) {
        options.stdout(`${JSON.stringify(result)}\n`);
      } else {
        const chosenText = body.key
          ? `${body.key}（${approval.options.find((o) => o.key === body.key)?.label ?? body.key}）`
          : (body.text ?? "");
        options.stdout(`${s.ok("已提交确认")}：${approval.title} -> ${chosenText}\n`);
      }
      return 0;
    } catch (error) {
      options.stderr(
        isAuthError(error)
          ? `${formatAuthRequired(targetUrl, conn.usedSavedToken)}\n`
          : `提交确认失败：${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
  };

  // 直接指定审批 id 回复
  if (options.approvalId) {
    let target = pending.find((item) => item.id === options.approvalId);
    // 前缀至少 5 个字符：只有一条待确认时，「q」「q-」或脚本里截短成空的变量不该批掉它
    if (!target && options.approvalId.length < 5) {
      options.stderr(`审批 ID「${options.approvalId}」太短，至少写 5 个字符（完整 ID 运行 hob approve 查看）。\n`);
      return 1;
    }
    if (!target) {
      const matches = pending.filter((item) => item.id.startsWith(options.approvalId!));
      if (matches.length === 1) {
        target = matches[0];
      } else if (matches.length > 1) {
        const list = matches.map((item) => `  - ${item.id}（${item.title}）`).join("\n");
        options.stderr(`审批 ID 前缀「${options.approvalId}」匹配到多个待确认项，请指定更完整的 ID：\n${list}\n`);
        return 1;
      }
    }
    if (!target) {
      options.stderr(`未找到待确认审批「${options.approvalId}」。运行 hob approve 查看当前列表。\n`);
      return 1;
    }
    if (!isSimpleChoiceApproval(target)) {
      const kind = target.appRelease
        ? "应用发布确认卡"
        : target.login
          ? "登录卡"
          : target.questions?.length
            ? "多题表单"
            : "复杂确认卡";
      options.stderr(`审批「${target.id}」为${kind}，请在浏览器访问 ${targetUrl} 查看完整信息后完成确认。\n`);
      return 1;
    }
    if (options.text?.trim()) {
      return await submitAnswer(target, { text: options.text.trim() });
    }
    if (options.choiceKey) {
      const validKey = resolveOptionKey(target, options.choiceKey);
      if (!validKey) {
        const allowed = target.options.map((o) => o.key).join(" / ");
        options.stderr(`选项无效：${options.choiceKey}。可选值为 ${allowed}。\n`);
        return 1;
      }
      return await submitAnswer(target, { key: validKey });
    }
    options.stderr(`请指定选项（如 hob approve ${target.id} A）或使用 --text 填写答复。\n`);
    return 1;
  }

  // 无参数：展示待确认列表
  if (options.json) {
    options.stdout(`${JSON.stringify({ approvals: pending }, null, 2)}\n`);
    return 0;
  }

  if (pending.length === 0) {
    options.stdout(`${s.ok("当前没有待确认事项。")}\n`);
    return 0;
  }

  options.stdout(`${s.bold(`待确认事项（共 ${pending.length} 项）`)}\n\n`);
  pending.forEach((approval, idx) => {
    const name = names.get(approval.assistantId) ?? approval.assistantId;
    options.stdout(`${formatApprovalCard(approval, name, idx + 1, color)}\n\n`);
  });

  const canPrompt = options.interactive ?? (isTTY && stdinIsTTY);
  const simple = pending.filter(isSimpleChoiceApproval);
  if (!canPrompt || simple.length === 0) {
    if (simple.length > 0) {
      options.stdout(s.dim(`用法：hob approve <审批 id> <选项>（例如 hob approve ${simple[0]!.id} ${simple[0]!.options[0]!.key}）\n`));
    }
    return 0;
  }

  const promptLine = options.promptLine ?? defaultPromptLine;
  let target: Approval | undefined = simple.length === 1 ? simple[0] : undefined;
  if (!target) {
    const picked = (await promptLine(`输入序号（1-${pending.length}）选择要处理的项，直接回车退出：`)).trim();
    if (!picked) return 0;
    const num = Number.parseInt(picked, 10);
    if (!Number.isInteger(num) || num < 1 || num > pending.length) {
      options.stderr("序号无效，已取消。\n");
      return 1;
    }
    target = pending[num - 1];
    if (!target || !isSimpleChoiceApproval(target)) {
      options.stderr(`该项需要在浏览器访问 ${targetUrl} 处理。\n`);
      return 1;
    }
  } else {
    options.stdout(`${s.dim("正在处理：")}${s.bold(target.title)} ${s.dim(`[${target.id}]`)}\n`);
  }

  const keys = target.options.map((o) => o.key).join("/");
  const answer = (await promptLine(`请选择 [${keys}]，或输入文字答复（直接回车取消）：`)).trim();
  if (!answer) return 0;
  const matchedKey = resolveOptionKey(target, answer);
  return matchedKey
    ? await submitAnswer(target, { key: matchedKey })
    : await submitAnswer(target, { text: answer });
}
