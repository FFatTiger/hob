// 排空后重启：停止触发新的后台活，等当前进行中的对话与任务全部结束后正常退出（码 0）；超时则恢复正常并记录谁在忙。
import { resolveDrainTimeoutMs } from "./config.ts";
import type { HobRuntime } from "./runtime.ts";

const DEFAULT_POLL_MS = 200;

export function isRuntimeIdle(runtime: HobRuntime): boolean {
  return (
    !runtime.router.hasActiveWork() &&
    !runtime.groups.hasActiveWork() &&
    !runtime.jobs.hasActiveWork() &&
    !runtime.delegations.hasActiveWork() &&
    !runtime.routines.isBusy() &&
    !runtime.feed.isBusy() &&
    !runtime.homeSuggestions.isBusy() &&
    !runtime.backup.isBusy() &&
    !runtime.cleanup.isCleaning() &&
    !runtime.assistantLook.isBusy() &&
    !runtime.avatarGen.isBusy()
  );
}

export function collectBusyReasons(runtime: HobRuntime): string[] {
  const reasons: string[] = [
    ...runtime.router.busyDetails(),
    ...runtime.groups.busyDetails(),
    ...runtime.jobs.busyDetails(),
  ];
  if (runtime.delegations.hasActiveWork()) reasons.push("助手转交结果投递中");
  if (runtime.routines.isBusy()) reasons.push("定时任务检查/交付中");
  if (runtime.feed.isBusy()) reasons.push("动态巡查/判断中");
  if (runtime.homeSuggestions.isBusy()) reasons.push("首页推荐生成中");
  if (runtime.backup.isBusy()) reasons.push("定期备份进行中");
  if (runtime.cleanup.isCleaning()) reasons.push("存储清理进行中");
  if (runtime.assistantLook.isBusy()) reasons.push("助手头像特征生成中");
  if (runtime.avatarGen.isBusy()) reasons.push("头像生图进行中");
  return reasons;
}

export interface DrainLog {
  info: (message: string) => void;
  warn: (message: string) => void;
}

export class DrainController {
  private pollTimer?: NodeJS.Timeout;
  private timeoutTimer?: NodeJS.Timeout;
  private exiting = false;

  constructor(
    private readonly runtime: HobRuntime,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly log: DrainLog = {
      info: (message) => console.log(message),
      warn: (message) => console.warn(message),
    },
  ) {}

  requestDrain(onReadyToExit: () => void, options: { timeoutMs?: number; pollMs?: number } = {}): boolean {
    if (this.exiting || this.runtime.draining) return false;
    this.runtime.draining = true;
    const timeoutMs = resolveDrainTimeoutMs(this.runtime.config, this.env, options.timeoutMs);
    this.log.info(`[drain] 收到排空请求，不再启动新后台任务，等待进行中的对话与任务结束（超时 ${Math.round(timeoutMs / 1000)} 秒）…`);

    if (isRuntimeIdle(this.runtime)) {
      this.finish(onReadyToExit);
      return true;
    }

    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.pollTimer = setInterval(() => {
      if (isRuntimeIdle(this.runtime)) {
        this.finish(onReadyToExit);
      }
    }, pollMs);
    this.pollTimer.unref?.();

    this.timeoutTimer = setTimeout(() => {
      this.onTimeout(timeoutMs);
    }, timeoutMs);
    this.timeoutTimer.unref?.();
    return true;
  }

  private clearTimers(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = undefined;
    }
  }

  private finish(onReadyToExit: () => void): void {
    this.clearTimers();
    this.exiting = true;
    this.log.info("[drain] 进行中的对话与任务已全部结束，正在退出…");
    onReadyToExit();
  }

  private onTimeout(timeoutMs: number): void {
    this.clearTimers();
    const reasons = collectBusyReasons(this.runtime);
    this.runtime.draining = false;
    const waitLabel = timeoutMs >= 60_000
      ? `${(timeoutMs / 60_000).toFixed(timeoutMs % 60_000 === 0 ? 0 : 1)} 分钟`
      : `${Math.round(timeoutMs / 1000)} 秒`;
    this.log.warn(`[drain] 等待排空超时（${waitLabel}），放弃排空并恢复正常。仍在忙：${reasons.join("；") || "未知活动"}`);
    void this.runtime.proactive.releaseDeferred().catch((error) => console.error("恢复排空推迟的定时任务失败：", error));
  }

  stop(): void {
    this.clearTimers();
  }
}
