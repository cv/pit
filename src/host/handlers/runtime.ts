import type { RecoverableCallStore } from "../../execution/completed-calls.js";
import type { BackgroundJobManager } from "../../process/background-jobs.js";
import { boundedIntegerValue, recordValue, stringValue } from "../../shared/argument-values.js";
import type { PiControlServices } from "./services.js";

type RuntimeHostHandler = (method: string, args: unknown[]) => unknown | Promise<unknown>;

export function createRuntimeHostHandler({
  ctx,
  recoverableCalls,
  backgroundJobs,
}: PiControlServices & {
  recoverableCalls?: RecoverableCallStore;
  backgroundJobs?: BackgroundJobManager;
}): RuntimeHostHandler {
  return (method, args) => {
    if (method === "status") {
      return {
        mode: ctx.mode,
        idle: ctx.isIdle(),
        pendingMessages: ctx.hasPendingMessages(),
      };
    }
    if (method === "completedCalls") {
      const toolCallId = stringValue(args[0], "toolCallId");
      const options = args[1] === undefined ? {} : recordValue(args[1], "options");
      const sequence =
        options.sequence === undefined
          ? undefined
          : boundedIntegerValue(options.sequence, "options.sequence", {
              maximum: Number.MAX_SAFE_INTEGER,
              fallback: 1,
            });
      /* v8 ignore next -- the TypeScript tool always provides the store. */
      if (!recoverableCalls) throw new Error("Recoverable calls are unavailable");
      return recoverableCalls.read(toolCallId, sequence);
    }
    if (method === "jobs") {
      const options = args[0] === undefined ? {} : recordValue(args[0], "options");
      const drainNotices = options.drainNotices ?? false;
      if (typeof drainNotices !== "boolean") {
        throw new Error("options.drainNotices must be a boolean");
      }
      return {
        jobs: backgroundJobs ? backgroundJobs.list() : [],
        notices: drainNotices && backgroundJobs ? backgroundJobs.drainCompletedNotices() : [],
      };
    }
  };
}
