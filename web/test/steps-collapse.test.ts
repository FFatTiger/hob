import { describe, expect, it } from "vitest";
import type { Job } from "../../shared/types.ts";
import { jobDetailRounds } from "../src/steps.ts";

it("前几轮不沿用任务最后的停止原因", () => {
  const job = { id: "t", title: "t", status: "stopped", statusReason: "你叫停了", createdAt: "2026-11-05", rounds: [{ status: "done", endedAt: "2026-11-05" }] } as unknown as Job;
  const [first, last] = jobDetailRounds(job, undefined);
  expect(first.job.status).toBe("done");
  expect(first.job.statusReason).toBeUndefined();
  expect(last.job.statusReason).toBe("你叫停了");
});
