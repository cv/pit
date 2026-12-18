import { defineNativeFunction } from "../global-definition.js";

export const runtimeFunctions = [
  defineNativeFunction("runtime", "status", {
    summary: "Inspect Pi runtime status",
    declaration: "status(): Promise<{ mode: string; idle: boolean; pendingMessages: boolean }>;",
    documentation: "runtime.status() reports mode, idle state, and pending messages",
    minimumArguments: 0,
    maximumArguments: 0,
  }),
  defineNativeFunction("runtime", "completedCalls", {
    summary: "Recover a failed program's completed calls",
    declaration: `completedCalls(
  toolCallId: string,
  options?: { sequence?: number },
): Promise<{
  toolCallId: string;
  calls: Array<{ sequence: number; call: string; value: PitJsonValue }>;
  omitted: number;
}>;`,
    documentation:
      "runtime.completedCalls(toolCallId, { sequence? }) returns results of calls a failed program completed, so they need not be repeated",
    minimumArguments: 1,
    maximumArguments: 2,
  }),
  defineNativeFunction("runtime", "jobs", {
    summary: "List session background jobs",
    declaration: `jobs(options?: { drainNotices?: boolean }): Promise<{
  jobs: PitBackgroundJob[];
  notices: string[];
}>;`,
    documentation:
      "runtime.jobs({ drainNotices? }) lists commands yielded to background via options.yieldAfterMs and optionally drains undelivered completion or crash-recovery notices",
    minimumArguments: 0,
    maximumArguments: 1,
  }),
] as const;
