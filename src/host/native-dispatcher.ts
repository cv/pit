import { AsyncLocalStorage } from "node:async_hooks";

import type { CompletedCallJournal } from "../execution/completed-calls.js";
import type { HostShellProgressEvent, ShellProgressEvent } from "../execution/types.js";
import { type FunctionActivity, functionRunScope } from "../functions/core.js";
import {
  globalFunctionDefinitions,
  type NativeMethod,
  type NativeNamespace,
  validateNativeCall,
} from "../functions/globals.js";
import { createFunctionHostHandler } from "../functions/host-handler.js";
import { isPiToolNamespace } from "../functions/pi-tools.js";
import type { FunctionState, FunctionStateCommit } from "../functions/state.js";
import type { BackgroundJobManager } from "../process/background-jobs.js";
import { createProcessRunner, formatProcessCommand } from "../process/runner.js";
import type { HostCallHandler } from "../sandbox/dispatcher.js";
import {
  boundedIntegerValue as boundedInteger,
  recordValue as object,
  stringValue as string,
  stringArrayValue as stringArray,
} from "../shared/argument-values.js";
import { completeUtf8Length, LIMITS } from "../shared/bounds.js";
import { handleWorkspace } from "../workspace/host-handler.js";
import type { ImageCollector } from "../workspace/view-image.js";
import type { PitHostApi, PitHostContext } from "./context.js";

// One storage instance; each host dispatch owns its async scope, including overlapping tools.
const processTraceContext = new AsyncLocalStorage<number | undefined>();

export type NativeFunctionHandler = (
  method: string,
  args: unknown[],
  signal: AbortSignal,
) => unknown | Promise<unknown>;

type HostMethodHandler = (args: unknown[], signal: AbortSignal) => unknown | Promise<unknown>;

async function readHttpBody(
  response: Response,
  maxBytes: number,
): Promise<{ body: string; truncated: boolean }> {
  if (!response.body) {
    return { body: "", truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const remaining = maxBytes - bytes;
    if (value.byteLength > remaining) {
      chunks.push(Buffer.from(value.subarray(0, remaining)));
      bytes += Math.max(0, remaining);
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(Buffer.from(value));
    bytes += value.byteLength;
    if (bytes === maxBytes) {
      const next = await reader.read();
      if (!next.done) {
        truncated = true;
        await reader.cancel();
      }
      break;
    }
  }
  const body = Buffer.concat(chunks, bytes);
  // A byte cut can end inside a character; return only complete characters.
  const complete = truncated ? body.subarray(0, completeUtf8Length(body)) : body;
  return { body: complete.toString("utf8"), truncated };
}

const PROMOTION_SUGGESTION_RUNS = 5;
const TEMPORARY_FUNCTION_NAME = /(?:smoke|scratch|temp|tmp|debug|test)/i;

/** A `tools.*` or `toolIndex.*` call from a program. */
export interface HostToolCall {
  namespace: string;
  method: string;
  args: unknown[];
  signal: AbortSignal;
}

/**
 * The namespaces whose behavior belongs to one host: Pi implements them over its session, commands,
 * and model registry; pi-durable over its conversation.
 */
export interface HostNamespaceHandlers {
  session: NativeFunctionHandler;
  commands: NativeFunctionHandler;
  models: NativeFunctionHandler;
  runtime: NativeFunctionHandler;
  /** Replaces `context.get`, which otherwise describes `ctx` and the saved functions. */
  context?: NativeFunctionHandler;
  /** Runs `tools.*` and `toolIndex.*` calls; absent when the call has no callable tools. */
  tools?: (call: HostToolCall) => unknown;
}

export interface NativeHostServices {
  pi: PitHostApi;
  ctx: PitHostContext;
  functionState: FunctionState;
  commitFunctionState: FunctionStateCommit;
  activity: FunctionActivity[];
  onShellProgress?: (event: ShellProgressEvent) => void;
  promotionSuggestions: string[];
  /** Collects the images this invocation's workspace.viewImage calls attach to its result. */
  images: ImageCollector;
  /** Records the results of this program's completed calls, kept if the program fails. */
  completedCalls?: CompletedCallJournal;
  /** Asks the host's UI before `functions.*` writes or removes project function files. */
  confirmProjectWrites?: boolean;
  /** Added to a project promotion's result, such as where the host keeps the new file. */
  projectPromotionNote?: string;
  /** Session-scoped background job manager for `options.yieldAfterMs` shell commands. */
  backgroundJobs?: BackgroundJobManager;
}

interface ProcessCommand {
  program: string;
  args: string[];
  /** How progress and errors show the command; defaults to the quoted program and arguments. */
  command?: string;
}

interface ProcessHostHandlers {
  withTrace<T>(sequence: number | undefined, operation: () => T): T;
  shell: Record<NativeMethod<"shell">, HostMethodHandler>;
}

function createProcessHostHandlers(input: {
  pi: Pick<PitHostApi, "exec">;
  cwd: string;
  onShellProgress?: (event: ShellProgressEvent) => void;
  backgroundJobs?: BackgroundJobManager;
}): ProcessHostHandlers {
  const processRunner = createProcessRunner(input.pi, input.cwd, input.backgroundJobs);
  let nextShellProgressId = 1;
  const progressFor = (command: string) => {
    const id = nextShellProgressId++;
    const traceSequence = processTraceContext.getStore();
    return input.onShellProgress
      ? (event: HostShellProgressEvent) =>
          input.onShellProgress?.({
            id,
            command,
            ...event,
            ...(traceSequence === undefined ? {} : { traceSequence }),
          })
      : undefined;
  };
  const run = (
    { program, args, command = formatProcessCommand(program, args) }: ProcessCommand,
    options: Record<string, unknown>,
    signal: AbortSignal,
  ) => {
    const progress = progressFor(command);
    return processRunner.run({
      program,
      args,
      displayCommand: command,
      options,
      ...(progress ? { onProgress: progress } : {}),
      signal,
    });
  };
  return {
    withTrace: (sequence, operation) => processTraceContext.run(sequence, operation),
    shell: {
      exec: (args, signal) => {
        const command = string(args[0], "command");
        const options = args[1] === undefined ? {} : object(args[1], "options");
        return run({ program: "/bin/sh", args: ["-lc", command], command }, options, signal);
      },
      execFile: (args, signal) => {
        const program = string(args[0], "program");
        const processArgs = stringArray(args[1], "args");
        const options = args[2] === undefined ? {} : object(args[2], "options");
        return run({ program, args: processArgs }, options, signal);
      },
    },
  };
}

/**
 * A program's dialogs end with its call: the call's signal dismisses them on cancellation, at the
 * deadline, or on a session change.
 */
function createUiHandlers(ctx: PitHostContext): Record<NativeMethod<"ui">, HostMethodHandler> {
  return {
    confirm: (args, signal) =>
      ctx.ui.confirm(string(args[0], "title"), string(args[1], "message"), { signal }),
    input: (args, signal) =>
      ctx.ui.input(
        string(args[0], "title"),
        args[1] === undefined ? undefined : string(args[1], "placeholder"),
        { signal },
      ),
    select: (args, signal) => {
      if (!Array.isArray(args[1])) {
        throw new Error("options must be an array");
      }
      return ctx.ui.select(string(args[0], "title"), args[1].map(String), { signal });
    },
    notify: (args) => {
      ctx.ui.notify(
        string(args[0], "message"),
        (args[1] as "info" | "warning" | "error" | undefined) ?? "info",
      );
      return null;
    },
  };
}

async function handleHttp(args: unknown[], signal: AbortSignal) {
  const url = string(args[0], "url");
  const options = args[1] === undefined ? {} : object(args[1], "options");
  const maxBytes = boundedInteger(options.maxBytes, "options.maxBytes", {
    maximum: LIMITS.httpBody.maxBytes,
    fallback: LIMITS.httpBody.maxBytes,
  });
  const response = await fetch(url, {
    ...(options.method === undefined ? {} : { method: string(options.method, "method") }),
    ...(options.headers === undefined
      ? {}
      : { headers: options.headers as Record<string, string> }),
    ...(options.body === undefined ? {} : { body: string(options.body, "body") }),
    signal,
  });
  const body = await readHttpBody(response, maxBytes);
  return {
    status: response.status,
    ok: response.ok,
    headers: Object.fromEntries(response.headers),
    body: body.body,
    truncated: body.truncated,
  };
}

export function describeContext(ctx: PitHostContext, functionState: FunctionState) {
  return {
    cwd: ctx.cwd,
    mode: ctx.mode,
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
    thinkingLevel: ctx.thinkingLevel,
    sessionFile: ctx.sessionManager.getSessionFile(),
    savedFunctions: [...functionState.effective.keys()].sort(),
    globalFunctions: globalFunctionDefinitions()
      .map((definition) => definition.id)
      .sort(),
    userFunctions: [...functionState.user.keys()].sort(),
    projectFunctions: [...functionState.project.keys()].sort(),
    sessionFunctions: [...functionState.session.keys()].sort(),
  };
}

/** Records a saved-function run and suggests promoting a session function used repeatedly. */
function recordSavedFunctionRun(
  name: string,
  callerScope: Parameters<typeof functionRunScope>[2],
  { functionState, activity, promotionSuggestions }: NativeHostServices,
): void {
  if (!functionState.effective.has(name)) {
    throw new Error(`Saved function "${name}" is unavailable`);
  }
  const scope = functionRunScope(
    name,
    { user: functionState.user, project: functionState.project, session: functionState.session },
    callerScope,
  );
  activity.push({ action: "run", name, scope });
  const promotable =
    scope === "session" &&
    !functionState.project.has(name) &&
    !functionState.user.has(name) &&
    !TEMPORARY_FUNCTION_NAME.test(name);
  if (!promotable) return;
  const runs = (functionState.sessionRunCounts.get(name) ?? 0) + 1;
  functionState.sessionRunCounts.set(name, runs);
  if (runs >= PROMOTION_SUGGESTION_RUNS && !functionState.promotionSuggested.has(name)) {
    functionState.promotionSuggested.add(name);
    promotionSuggestions.push(name);
  }
}

/**
 * Dispatches a program's host calls: the host-independent namespaces here, and the host's own
 * namespaces through `hosted`.
 */
export function createNativeHostDispatcher(
  services: NativeHostServices,
  hosted: HostNamespaceHandlers,
): HostCallHandler {
  const {
    pi,
    ctx,
    functionState,
    commitFunctionState,
    activity,
    onShellProgress,
    images,
    completedCalls,
  } = services;
  const processHandlers = createProcessHostHandlers({
    pi,
    cwd: ctx.cwd,
    ...(onShellProgress ? { onShellProgress } : {}),
    ...(services.backgroundJobs ? { backgroundJobs: services.backgroundJobs } : {}),
  });
  const shellHandlers = processHandlers.shell;

  const uiHandlers = createUiHandlers(ctx);

  const publicHandlers: Record<NativeNamespace, NativeFunctionHandler> = {
    workspace: (method, args, signal) =>
      handleWorkspace({ cwd: ctx.cwd, images }, method, args, signal),
    shell: (method, args, signal) => shellHandlers[method as NativeMethod<"shell">](args, signal),
    http: (_method, args, signal) => handleHttp(args, signal),
    ui: (method, args, signal) => {
      if (!ctx.hasUI) {
        throw new Error("UI is not available in this mode");
      }
      return uiHandlers[method as NativeMethod<"ui">](args, signal);
    },
    context: hosted.context ?? (() => describeContext(ctx, functionState)),
    functions: createFunctionHostHandler({
      pi,
      ctx,
      functionState,
      commitFunctionState,
      activity,
      ...(services.confirmProjectWrites ? { confirmProjectWrites: true } : {}),
      ...(services.projectPromotionNote
        ? { projectPromotionNote: services.projectPromotionNote }
        : {}),
    }),
    session: hosted.session,
    commands: hosted.commands,
    models: hosted.models,
    runtime: hosted.runtime,
  };

  const dispatch = (namespace: string, method: string, args: unknown[], signal: AbortSignal) => {
    if (isPiToolNamespace(namespace)) {
      /* v8 ignore next -- validation rejects tools.* when the call has no callable tools. */
      if (!hosted.tools) throw new Error(`Unknown host function: ${namespace}.${method}`);
      return hosted.tools({ namespace, method, args, signal });
    }
    validateNativeCall(namespace, method, args);
    return publicHandlers[namespace as NativeNamespace](method, args, signal);
  };

  return ({ namespace, method, args, signal, functionContext, traceSequence }) =>
    processHandlers.withTrace(traceSequence, () => {
      if (namespace === "__pit" && method === "savedFunctionRun") {
        recordSavedFunctionRun(
          string(args[0], "saved function name"),
          functionContext?.scope,
          services,
        );
        return null;
      }
      const result = dispatch(namespace, method, args, signal);
      if (!completedCalls) return result;
      return Promise.resolve(result).then((value) => {
        // A call that settles after its program was cancelled or timed out was interrupted, not
        // completed: the process runner, for example, reports an aborted command as exit 130.
        if (!signal.aborted) completedCalls.record(traceSequence, `${namespace}.${method}`, value);
        return value;
      });
    });
}
