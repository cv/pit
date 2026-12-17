import { spawn } from "node:child_process";

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const BG_JOB_LAUNCH_TYPE = "pit.bg-job-launch";
export const BG_JOB_RESULT_TYPE = "pit.bg-job-result";

const MAX_NOTICE_OUTPUT_CHARS = 4_000;
const OWN_PROCESS_GROUP = process.platform !== "win32";

function clipHeadTail(text: string, maxChars = MAX_NOTICE_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor((maxChars - 48) / 2);
  return `${text.slice(0, half)}\n[... ${text.length - half * 2} chars omitted ...]\n${text.slice(-half)}`;
}

export interface BackgroundJobRecord {
  readonly jobId: number;
  readonly command: string;
  readonly cwd: string;
  readonly startedAt: number;
  readonly status: "running" | "completed" | "missing";
  readonly exitCode?: number | null;
  readonly elapsedMs?: number;
  readonly output?: string;
  readonly delivered?: boolean;
}

export interface YieldableCommandResult {
  readonly yielded: boolean;
  readonly jobId?: number;
  readonly code?: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly elapsedMs: number;
}

export interface SessionJournalSink {
  append(customType: string, data: Record<string, unknown>): void;
}

/**
 * Manages long-running commands that yield into session-tracked background jobs after a
 * configurable threshold (`yieldAfterMs`), delivering bounded head+tail completion notices
 * on subsequent tool results and surviving process restarts without silent loss.
 */
export class BackgroundJobManager {
  readonly #jobs = new Map<number, BackgroundJobRecord>();
  readonly #pendingNotices: number[] = [];
  readonly #journal: SessionJournalSink | undefined;
  #nextJobId = 1;

  constructor(journal?: SessionJournalSink) {
    this.#journal = journal;
  }

  /**
   * Rebuilds job state from session entries after a restart. Any launched job without a matching
   * result entry is explicitly flagged `status: "missing"` so the model knows its output was not
   * captured when the earlier process exited.
   */
  restoreFromBranch(entries: readonly SessionEntry[]): void {
    this.#jobs.clear();
    this.#pendingNotices.length = 0;

    for (const entry of entries) {
      if (entry.type !== "custom") continue;
      const data = entry.data as Record<string, unknown> | undefined;
      if (!data) continue;

      if (entry.customType === BG_JOB_LAUNCH_TYPE && typeof data.jobId === "number") {
        this.#nextJobId = Math.max(this.#nextJobId, data.jobId + 1);
        this.#jobs.set(data.jobId, {
          jobId: data.jobId,
          command: typeof data.command === "string" ? data.command : "(unknown command)",
          cwd: typeof data.cwd === "string" ? data.cwd : "",
          startedAt: typeof data.startedAt === "number" ? data.startedAt : 0,
          status: "missing",
          delivered: false,
        });
      } else if (entry.customType === BG_JOB_RESULT_TYPE && typeof data.jobId === "number") {
        const existing = this.#jobs.get(data.jobId);
        if (!existing) continue;
        this.#jobs.set(data.jobId, {
          ...existing,
          status: "completed",
          exitCode: typeof data.exitCode === "number" ? data.exitCode : null,
          elapsedMs: typeof data.elapsedMs === "number" ? data.elapsedMs : 0,
          output: typeof data.output === "string" ? data.output : "",
          delivered: data.delivered === true,
        });
      }
    }

    for (const job of this.#jobs.values()) {
      if (job.status !== "running" && !job.delivered) {
        this.#pendingNotices.push(job.jobId);
      }
    }
  }

  list(): BackgroundJobRecord[] {
    return [...this.#jobs.values()];
  }

  /** Formats and clears any undelivered completion or crash-recovery notices. */
  drainCompletedNotices(): string[] {
    const notices: string[] = [];
    while (this.#pendingNotices.length > 0) {
      const id = this.#pendingNotices.shift();
      if (id === undefined) continue;
      const job = this.#jobs.get(id);
      if (!job || job.delivered) continue;
      this.#jobs.set(id, { ...job, delivered: true });
      if (job.status === "missing") {
        notices.push(
          `[Background job #${job.jobId} result not captured: ${job.command}]\n` +
            "The previous process ended before this job completed. Rerun or inspect its artifacts.",
        );
      } else {
        const secs = ((job.elapsedMs ?? 0) / 1000).toFixed(1);
        notices.push(
          `[Background job #${job.jobId} finished in ${secs}s (exit ${job.exitCode ?? "unknown"}): ${job.command}]\n` +
            clipHeadTail(job.output ?? ""),
        );
      }
    }
    return notices;
  }

  /**
   * Runs `program args` synchronously up to `yieldAfterMs`. If the process finishes first,
   * returns `{ yielded: false, code, stdout, stderr }`. If it is still running at `yieldAfterMs`,
   * yields immediately with `{ yielded: true, jobId }` and records its eventual result when done.
   */
  runYieldable(input: {
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly yieldAfterMs: number;
    readonly displayCommand?: string;
    readonly maxCaptureChars?: number;
  }): Promise<YieldableCommandResult> {
    const startedAt = Date.now();
    const maxCapture = input.maxCaptureChars ?? 64_000;
    const command = input.displayCommand ?? [input.program, ...input.args].join(" ");

    return new Promise((resolve, reject) => {
      const child = spawn(input.program, [...input.args], {
        cwd: input.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: OWN_PROCESS_GROUP,
      });

      let stdout = "";
      let stderr = "";
      let settled = false;
      let yieldedJobId: number | undefined;

      const append = (current: string, chunk: string): string => {
        const next = current + chunk;
        return next.length <= maxCapture ? next : next.slice(-maxCapture);
      };

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout = append(stdout, chunk);
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr = append(stderr, chunk);
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        yieldedJobId = this.#nextJobId++;
        this.#jobs.set(yieldedJobId, {
          jobId: yieldedJobId,
          command,
          cwd: input.cwd,
          startedAt,
          status: "running",
          delivered: false,
        });
        this.#journal?.append(BG_JOB_LAUNCH_TYPE, {
          jobId: yieldedJobId,
          command,
          cwd: input.cwd,
          startedAt,
        });
        // Detach so Node can exit cleanly if the session closes before the job completes.
        child.unref();
        resolve({
          yielded: true,
          jobId: yieldedJobId,
          stdout: clipHeadTail(stdout, 1_500),
          stderr: clipHeadTail(stderr, 1_500),
          elapsedMs: Date.now() - startedAt,
        });
      }, input.yieldAfterMs);

      child.on("error", (error) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(error);
        }
      });

      child.on("close", (exitCode) => {
        clearTimeout(timer);
        const elapsedMs = Date.now() - startedAt;
        if (!settled) {
          settled = true;
          resolve({
            yielded: false,
            code: exitCode ?? 1,
            stdout,
            stderr,
            elapsedMs,
          });
          return;
        }
        if (yieldedJobId !== undefined) {
          const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
          const bounded = clipHeadTail(combined);
          const existing = this.#jobs.get(yieldedJobId);
          if (existing) {
            this.#jobs.set(yieldedJobId, {
              ...existing,
              status: "completed",
              exitCode: exitCode ?? 1,
              elapsedMs,
              output: bounded,
              delivered: false,
            });
          }
          this.#pendingNotices.push(yieldedJobId);
          this.#journal?.append(BG_JOB_RESULT_TYPE, {
            jobId: yieldedJobId,
            exitCode: exitCode ?? 1,
            elapsedMs,
            output: bounded,
          });
        }
      });
    });
  }
}
