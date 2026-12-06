import {
  type HostCallTrace,
  type HostCallTraceStatus,
  type FunctionExecutionContext,
  finishHostCallTrace,
  startHostCallTrace,
} from "../execution/host-call-trace.js";
import type { HostCallMessage, HostCallResponse } from "./wire.js";

export interface HostCallRequest {
  namespace: string;
  method: string;
  args: unknown[];
  signal: AbortSignal;
  functionContext?: FunctionExecutionContext;
  /** Host-assigned identity, never supplied by guest code. */
  traceSequence?: number;
}

export type HostCallHandler = (request: HostCallRequest) => unknown | Promise<unknown>;

interface HostCallDispatcherOptions {
  handler: HostCallHandler;
  signal: AbortSignal;
  maximumCalls: number;
  maximumConcurrentCalls: number;
  allowedCalls?: ReadonlySet<string>;
  send(message: HostCallResponse): boolean;
  parseFunctionContext(value: unknown): FunctionExecutionContext | undefined;
  onTrace?(trace: HostCallTrace): void;
}

/** A call that rejects after its program ended was stopped by it, not failed on its own. */
function stoppedStatus(signal: AbortSignal | undefined): "cancelled" | "timed out" | undefined {
  if (!signal?.aborted) return undefined;
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === "TimeoutError" ? "timed out" : "cancelled";
}

export class HostCallDispatcher {
  readonly #inFlight = new Set<Promise<void>>();
  // Calls received while the concurrency limit was reached, in arrival order.
  readonly #waiting: HostCallMessage[] = [];
  #callCount = 0;
  #activeCalls = 0;

  private readonly options: HostCallDispatcherOptions;

  constructor(options: HostCallDispatcherOptions) {
    this.options = options;
  }

  pending(): Promise<void>[] {
    return [...this.#inFlight];
  }

  /** Dispatches a call, or queues it until a running call finishes when the limit is reached. */
  handle(message: HostCallMessage): void {
    if (this.#activeCalls >= this.options.maximumConcurrentCalls) {
      this.#waiting.push(message);
      return;
    }
    this.#dispatch(message);
  }

  #rejectIfDisallowed(
    message: HostCallMessage,
    finishTrace: (status: Exclude<HostCallTraceStatus, "running">) => void,
  ): boolean {
    const { id, namespace, method } = message;
    const call = `${namespace}.${method}`;
    if (
      namespace !== "__pit" &&
      this.options.allowedCalls &&
      !this.options.allowedCalls.has(call)
    ) {
      this.options.send({ type: "response", id, error: `Function grant does not allow ${call}` });
      finishTrace("rejected");
      return true;
    }
    if (this.#callCount > this.options.maximumCalls) {
      this.options.send({
        type: "response",
        id,
        error: `RPC call limit exceeded (${this.options.maximumCalls})`,
      });
      finishTrace("rejected");
      return true;
    }
    // A queued call that outlived its program never reaches its handler.
    const stopped = stoppedStatus(this.options.signal);
    if (stopped) {
      this.options.send({ type: "response", id, error: `TypeScript execution ${stopped}` });
      finishTrace(stopped);
      return true;
    }
    return false;
  }

  #dispatch(message: HostCallMessage): void {
    const { id, namespace, method, args } = message;
    this.#callCount++;
    const functionContext = this.options.parseFunctionContext(message.functionContext);
    const trace = startHostCallTrace({
      id,
      sequence: this.#callCount,
      namespace,
      method,
      args,
      startedAt: Date.now(),
      ...(functionContext ? { functionContext } : {}),
    });
    this.#report(trace);
    const finishTrace = (status: Exclude<HostCallTraceStatus, "running">) =>
      this.#report(finishHostCallTrace(trace, status));
    if (this.#rejectIfDisallowed(message, finishTrace)) return;

    this.#activeCalls++;
    let task: Promise<void>;
    task = Promise.resolve()
      .then(() =>
        this.options.handler({
          namespace,
          method,
          args,
          signal: this.options.signal,
          traceSequence: trace.sequence,
          ...(trace.function ? { functionContext: trace.function } : {}),
        }),
      )
      .then(
        (value) => {
          const endedBy = stoppedStatus(this.options.signal);
          if (this.options.send({ type: "response", id, value })) {
            finishTrace("succeeded");
          } else if (endedBy) {
            // The program stopped while this call ran, so its answer had nowhere to go.
            finishTrace(endedBy);
          } else {
            this.options.send({
              type: "response",
              id,
              error: "Host call response exceeds RPC limit",
            });
            finishTrace("failed");
          }
          return undefined;
        },
        (error) => {
          this.options.send({
            type: "response",
            id,
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof Error && error.name !== "Error"
              ? { errorName: error.name.slice(0, 100) }
              : {}),
          });
          finishTrace(stoppedStatus(this.options.signal) ?? "failed");
          return undefined;
        },
      )
      .finally(() => {
        this.#activeCalls--;
        this.#inFlight.delete(task);
        const next = this.#waiting.shift();
        if (next) this.#dispatch(next);
      });
    this.#inFlight.add(task);
  }

  #report(trace: HostCallTrace): void {
    try {
      this.options.onTrace?.(trace);
    } catch {
      // Tracing is observational and must not affect host-call execution.
    }
  }
}
