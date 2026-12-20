import { createHash } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Place, Approval } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";
import { credentialDeclaration, pluginToolName } from "./plugin-host.ts";
import { newId } from "./ids.ts";
import { t } from "../../shared/i18n.ts";

const READ_ONLY = new Set([
  "read", "read_tool_output", "search_history", "show_assistant", "show_group", "overview", "check_job",
  "show_app", "show_app_env", "show_settings", "show_webhook", "search_knowledge", "find_knowledge",
  "tool_search", "web_search", "web_fetch", "search_market_apps", "search_plugins", "desktop_screenshot",
]);
// set_rule 只新增用户明确给的规则；修改/删除已有规则不属于这组。
const INTERNAL = new Set(["react", "rename_topic", "update_todos", "set_rule"]);
const CONTACT = new Set(["ask_user", "show_page", "send_file", "request_secret", "request_app_secrets", "install_market_app", "login", "fill_new_password", "save_2fa_secret", "add_passkey"]);
const TASK_WORK = new Set(["bash", "run-code", "desktop_exec", "report"]);
// 给答复后的即时续跑留出工具查找/重试时间，又短于最短 30 分钟的下一节拍。
export const PROACTIVE_APPROVAL_MS = 5 * 60_000;

export function proactiveContactReason(runtime: HobRuntime, assistantId: string, place?: Place, jobId?: string): string | undefined {
  const active = jobId ? runtime.store.job(jobId)?.origin === "proactive" : runtime.router.turnOrigin(assistantId, place).proactive;
  if (active && !runtime.proactive.canSpeak()) return "今天主动联系额度已用完；本轮不再出卡或发送文件，保留准备结果，等用户发起或后续有额度时再联系。";
}

function recentAnswer(approval: Approval): boolean {
  const at = Date.parse(approval.answeredAt ?? "");
  const age = Date.now() - at;
  return Number.isFinite(age) && age >= 0 && age < PROACTIVE_APPROVAL_MS;
}

/** Unknown plugin operations are treated as writes; readOnlyHint is a provider assertion, not a sandbox. */
export function proactiveReadOnly(name: string, args: Record<string, unknown>, annotations?: ToolDefinition["annotations"]): boolean {
  if (READ_ONLY.has(name)) return true;
  if (name === "desktop_window" || name === "desktop_screen") return args.action === "list";
  if (name === "desktop_files") return ["list", "read", "stat"].includes(String(args.action));
  if (name === "desktop_browser_ui") return ["inspect", "status"].includes(String(args.action));
  return annotations?.readOnlyHint === true && annotations?.destructiveHint !== true;
}

function signature(name: string, args: unknown): string {
  const stable = (value: any): any => Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;
  return createHash("sha256").update(JSON.stringify([name, stable(args)])).digest("hex");
}

/** One shared boundary for direct calls and the script tool bridge. */
export async function proactiveToolGate(runtime: HobRuntime, assistantId: string, place: Place | undefined, jobId: string | undefined, name: string, args: Record<string, unknown>, annotations?: ToolDefinition["annotations"], signal?: AbortSignal): Promise<{ reason: string; waiting?: true } | undefined> {
  const active = jobId ? runtime.store.job(jobId)?.origin === "proactive" : runtime.router.turnOrigin(assistantId, place).proactive;
  if (!active) return;
  const contactReason = proactiveContactReason(runtime, assistantId, place, jobId);
  if (contactReason && CONTACT.has(name)) return { reason: contactReason };
  // 脚本含义无法可靠静态分类；任务约束其生命周期，提示词按实际后果判断。
  if (TASK_WORK.has(name)) return jobId ? undefined : { reason: "这轮主动做的工作请用 start_job 开始；任务会负责计数、限时，并把结果交到动态。" };
  if (INTERNAL.has(name) || ["ask_user", "show_page", "send_file"].includes(name)) return;
  if (name === "start_job" && !jobId) return;
  // Relay would lose the source or escape the single-job budget, so keep work in this job.
  if (["message_assistant", "message_group", "open_topic", "reply_job", "review_job"].includes(name)) return { reason: "主动做的工作用 start_job 开始并留在本次任务内；把需要的资料交给新任务，新的转交、续做和定时请等用户发起。" };
  const declaredWrite = runtime.plugins.store.list().some((plugin) => runtime.plugins.states(plugin.id).some((state) => state.tools.some((tool) => {
    if (pluginToolName(plugin.id, tool.name) !== name) return false;
    const meta = tool._meta as Record<string, unknown> | undefined;
    const role = credentialDeclaration(meta?.["hob/credentials"])?.role;
    return role === "save" || role === "delete" || ["start", "poll", "logout"].includes(String(meta?.["hob/login"]));
  })));
  if (!declaredWrite && proactiveReadOnly(name, args, annotations)) return;
  const key = signature(name, args);
  const previous = runtime.store.approvals().find((approval) => approval.assistantId === assistantId && approval.jobId === jobId && approval.groupId === place?.groupId && approval.topicId === place?.topicId && approval.proactiveTool?.signature === key && !approval.proactiveTool.used && (approval.status === "pending" || (approval.status === "answered" && recentAnswer(approval))));
  if (previous?.status === "answered") {
    runtime.store.saveApproval({ ...previous, proactiveTool: { signature: key, used: true } });
    if (previous.chosen === "A") return;
    return { reason: "用户没有批准这次操作。" };
  }
  if (contactReason) return { reason: contactReason };
  if (previous?.status === "pending") return { reason: "这次操作正在等用户批准，尚未执行。", waiting: true };
  const preview = JSON.stringify(args, (field, value) => /password|secret|token|credential|authorization|api.?key/i.test(field) ? "[已隐藏]" : value, 2);
  const input = {
    title: t("批准这次主动操作？"),
    detail: `${t("工具：{name}。这次操作可能改变外部状态或你的设置、数据，批准仅对这一次调用有效，答复后 5 分钟内可用。", { name })}\n${preview}`,
    options: [{ key: "A" as const, label: t("批准这一次") }, { key: "B" as const, label: t("暂不执行") }],
    proactiveTool: { signature: key },
  };
  if (jobId) {
    await runtime.jobs.askQuestion(jobId, input, signal);
    const answered = runtime.store.approvals().find((approval) => approval.jobId === jobId && approval.proactiveTool?.signature === key && !approval.proactiveTool.used && approval.status === "answered" && recentAnswer(approval));
    if (answered) {
      runtime.store.saveApproval({ ...answered, proactiveTool: { signature: key, used: true } });
      if (answered.chosen === "A") return;
    }
    return { reason: "用户没有批准这次操作，工具没有执行。" };
  }
  const approval: Approval = { ...input, id: newId("q-"), assistantId, ...place, source: "router", status: "pending", createdAt: new Date().toISOString() };
  runtime.store.saveApproval(approval);
  runtime.bus.emit({ type: "approval", approval });
  await runtime.router.addItem(assistantId, { kind: "question", approvalId: approval.id }, place);
  return { reason: "操作尚未执行，批准卡已显示给用户。", waiting: true };
}

export function guardProactiveTools(runtime: HobRuntime, assistantId: string, place: Place | undefined, jobId: string | undefined, tools: ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => ({ ...tool, execute: async (id, args, signal, ...rest) => {
    const reason = await proactiveToolGate(runtime, assistantId, place, jobId, tool.name, args as Record<string, unknown>, tool.annotations, signal);
    if (reason) return { content: [{ type: "text", text: reason.reason }], details: undefined, ...(reason.waiting ? { terminate: true } : { isError: true }) };
    return tool.execute(id, args, signal, ...rest);
  } }));
}
