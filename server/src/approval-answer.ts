import type { Approval } from "../../shared/types.ts";
import { jobStatusText } from "./job-view.ts";
import { placeOf } from "./place.ts";
import type { HobRuntime } from "./runtime.ts";

/**
 * 转交回合里提的审批：答完之前先把这次转交标成还在办（turnFinished 清掉），
 * 免得后面推审批事件时被当成已经办完、提前回流。返回转交 id，不在转交里就是 undefined。
 */
export function resumeApprovalDelegation(runtime: HobRuntime, approval: Approval): string | undefined {
  if (approval.source === "job") return undefined;
  const delegation = runtime.store.delegations().find((item) => item.approvalIds?.includes(approval.id));
  return delegation && runtime.delegations.resume(delegation.id) ? delegation.id : undefined;
}

/**
 * 用户在界面上答完一张审批以后，把「用户选了什么、Hob 做了什么」交给发起它的地方，叫醒那边接着做。
 *
 * 去向和别的提问卡一样，看这张卡是在哪提的：
 * - 任务里问的（source 是 job）：先叫醒等着的任务。任务已经不在了（Hob 重启后任务不会自己接着跑，或者它已经停下），
 *   就把答复交回助手在的那个会话 —— 这样用户答了不会白答，助手还知道下一步该做什么。
 * - 其余：单聊、助手话题、群或群话题回到那个会话；转交回合里提的回到发起转交的助手。
 *
 * deliveryId 让同一张审批的答复只进会话一次：重复点击、重启恢复时重新投递都不会多出一条。
 * jobReply 只在交给任务时用（任务要的那句可能和给助手看的事件不一样）。
 */
export async function deliverApprovalAnswer(
  runtime: HobRuntime,
  approval: Approval,
  answered: Approval,
  reply: string,
  options: { deliveryId?: string; jobReply?: string; delegationId?: string } = {},
): Promise<boolean> {
  const deliveryId = options.deliveryId ?? `approval-answer:${approval.id}`;
  const jobId = approval.source === "job" ? approval.jobId : undefined;
  if (jobId) {
    if (runtime.jobs.resolveAsk(answered, options.jobReply ?? reply)) return true;
    const job = runtime.store.job(jobId);
    const where = job
      ? `任务「${job.title}」（${job.id}）现在${jobStatusText(job.status)}，接不了这个答复，交给你：`
      : "提这个问题的任务已经不在了，答复交给你：";
    return await runtime.router.answerEvent(approval.assistantId, `${where}\n${reply}`, placeOf(approval), deliveryId);
  }
  if (approval.proactiveTool) {
    return await runtime.router.event(approval.assistantId, reply, { proactive: true, userInitiated: true, workDone: false, deliveryId }, placeOf(approval));
  }
  const delegationId = options.delegationId ?? resumeApprovalDelegation(runtime, approval);
  if (delegationId) {
    // 转交回合：答案回到发起转交的助手，它接着办完才回流（不等它这一轮跑完，和以前一样）
    void runtime.router
      .relay(approval.assistantId, reply, delegationId, { userInitiated: true, deliveryId })
      .catch(() => runtime.delegations.turnEnded(delegationId, "目标助手处理失败", true));
    return true;
  }
  return await runtime.router.answerEvent(approval.assistantId, reply, placeOf(approval), deliveryId);
}
