import { type ChildProcess, spawn } from "node:child_process";

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const BG_JOB_LAUNCH_TYPE = "pit.bg-job-launch";
export const BG_JOB_RESULT_TYPE = "pit.bg-job-result";
export const BG_JOB_DELIVERED_TYPE = "pit.bg-job-delivered";

const MAX_NOTICE_OUTPUT_CHARS = 4_000;
const OWN_PROCESS_GROUP = process.platform !== "win32";

export function clipHeadTail(text: string, maxChars = MAX_NOTICE_OUTPUT_CHARS): string {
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

function appendBounded(current: string, chunk: string, maxCapture: number): string {
  const next = current + chunk;
  return next.length <= maxCapture ? next : next.slice(-maxCapture);
}

function captureStreams(
  child: ChildProcess,
  maxCapture: number,
): () => { stdout: string; stderr: string } {
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout = appendBounded(stdout, chunk, maxCapture);
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr = appendBounded(stderr, chunk, maxCapture);
  });
  return () => ({ stdout, stderr });
}

function formatNotice(job: BackgroundJobRecord): string {
  if (job.status === "missing") {
    return (
      `[Background job #${job.jobId} result not captured: ${job.command}]\n` +
      "The previous process ended before this job completed. Rerun or inspect its artifacts."
    );
  }
  const secs = ((job.elapsedMs as number) / 1000).toFixed(1);
  return (
    `[Background job #${job.jobId} finished in ${secs}s (exit ${job.exitCode ?? "unknown"}): ${job.command}]\n` +
    clipHeadTail(job.output as string)
  );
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
      if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
      const data = entry.data as Record<string, unknown>;
      if (typeof data.jobId !== "number") continue;

      if (entry.customType === BG_JOB_LAUNCH_TYPE) {
        this.#nextJobId = Math.max(this.#nextJobId, data.jobId + 1);
        this.#jobs.set(data.jobId, {
          jobId: data.jobId,
          command: typeof data.command === "string" ? data.command : "(unknown command)",
          cwd: typeof data.cwd === "string" ? data.cwd : "",
          startedAt: typeof data.startedAt === "number" ? data.startedAt : 0,
          status: "missing",
          delivered: false,
        });
      } else if (entry.customType === BG_JOB_RESULT_TYPE) {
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
      } else if (entry.customType === BG_JOB_DELIVERED_TYPE) {
        const existing = this.#jobs.get(data.jobId);
        if (existing) this.#jobs.set(data.jobId, { ...existing, delivered: true });
      }
    }

    for (const job of this.#jobs.values()) {
      if (job.status !== "running" && !job.delivered) this.#pendingNotices.push(job.jobId);
    }
  }

  list(): BackgroundJobRecord[] {
    return [...this.#jobs.values()];
  }

  /** Formats and clears any undelivered completion or crash-recovery notices. */
  drainCompletedNotices(): string[] {
    const notices: string[] = [];
    for (const id of this.#pendingNotices.splice(0)) {
      const job = this.#jobs.get(id) as BackgroundJobRecord;
      this.#jobs.set(id, { ...job, delivered: true });
      this.#journal?.append(BG_JOB_DELIVERED_TYPE, { jobId: id });
      notices.push(formatNotice(job));
    }
    return notices;
  }

  #recordYield(command: string, cwd: string, startedAt: number): number {
    const jobId = this.#nextJobId++;
    this.#jobs.set(jobId, {
      jobId,
      command,
      cwd,
      startedAt,
      status: "running",
      delivered: false,
    });
    this.#journal?.append(BG_JOB_LAUNCH_TYPE, { jobId, command, cwd, startedAt });
    return jobId;
  }

  #recordCompletion(jobId: number, exitCode: number, elapsedMs: number, output: string): void {
    const bounded = clipHeadTail(output);
    const existing = this.#jobs.get(jobId);
    if (existing) {
      this.#jobs.set(jobId, {
        ...existing,
        status: "completed",
        exitCode,
        elapsedMs,
        output: bounded,
        delivered: false,
      });
    }
    this.#pendingNotices.push(jobId);
    this.#journal?.append(BG_JOB_RESULT_TYPE, { jobId, exitCode, elapsedMs, output: bounded });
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
    const command = input.displayCommand ?? [input.program, ...input.args].join(" ");
    const child = spawn(input.program, [...input.args], {
      cwd: input.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: OWN_PROCESS_GROUP,
    });
    const snapshot = captureStreams(child, input.maxCaptureChars ?? 64_000);

    return new Promise((resolve, reject) => {
      let settled = false;
      let yieldedJobId: number | undefined;

      const timer = setTimeout(() => {
        /* v8 ignore next -- timer is cleared on close/error before firing */
        if (settled) return;
        settled = true;
        yieldedJobId = this.#recordYield(command, input.cwd, startedAt);
        child.unref();
        const { stdout, stderr } = snapshot();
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
        if (settled) return;
        settled = true;
        reject(error);
      });

      child.on("close", (exitCode) => {
        clearTimeout(timer);
        const elapsedMs = Date.now() - startedAt;
        const { stdout, stderr } = snapshot();
        const code = exitCode ?? 1;
        if (!settled) {
          settled = true;
          resolve({ yielded: false, code, stdout, stderr, elapsedMs });
          return;
        }
        if (yieldedJobId !== undefined) {
          const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
          this.#recordCompletion(yieldedJobId, code, elapsedMs, combined);
        }
      });
    });
  }
}
