import type {
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";

import { CompletedCallJournal } from "../execution/completed-calls.js";
import type { HostCallTrace } from "../execution/host-call-trace.js";
import { ExecutionProgressController } from "../execution/progress.js";
import { ExecutionTimingRecorder } from "../execution/timings.js";
import type { ShellProgressEvent } from "../execution/types.js";
import type { FunctionActivity } from "../functions/core.js";
import { withPendingPiTools } from "../functions/pi-tool-placeholders.js";
import type { PreparedSavedFunctionExecution } from "../functions/preparation.js";
import { piToolReach } from "../functions/tool-reach.js";
import { createNativeHostDispatcher, describeContext } from "../host/native-dispatcher.js";
import { ExecutionDeadline } from "../sandbox/deadline.js";
import type { FunctionExecutor } from "../sandbox/executor.js";
import { runWithFunctionExecutor } from "../sandbox/run.js";
import {
  captureTypeScriptFailure,
  recoverableNotice,
  recoverableSummary,
} from "../tool/failure-context.js";
import { resolveToolInput } from "../tool/input.js";
import { appliedEditDetails, buildToolResult } from "../tool/result.js";
import { formatTypeScriptSource } from "../tool/source-formatter.js";
import { StagedContextChanges } from "./context/staging.js";
import { createDurableModelsHandler, createDurableRuntimeHandler } from "./handlers.js";
import {
  answersDialogs,
  askingDialogs,
  createDurableHostApi,
  createDurableHostContext,
  pauseWhileAsking,
  type PitDurableLog,
  type PitDurableUi,
  unavailableNamespace,
} from "./host.js";
import { createDurableImageCollector } from "./images.js";
import { DurableQuestions, type QuestionPosted } from "./questions.js";
import { createDurableSessionHandler } from "./session.js";
import type { ConversationFunctions, DurableEntryWrites, DurableFunctionStore } from "./state.js";
import { callDurableTool, createDurableToolCatalog } from "./tools.js";

export type DurableToolContext = Parameters<ToolRegistration["execute"]>[2];
type JsonValue = Exclude<ToolExecutionResult["details"], undefined>;

export interface DurableToolParams {
  code: string;
  functionId?: string;
  params?: unknown;
  saveOnly?: boolean;
  timeoutMs?: number;
}

export interface DurableToolServices {
  store: DurableFunctionStore;
  functionExecutor: FunctionExecutor;
  /** Overrides the working directory the host's environment or agent reports. */
  cwd: string | undefined;
  trustProject: boolean;
  ui: PitDurableUi | undefined;
  log: PitDurableLog | undefined;
  /** Prepares the images `workspace.viewImage` attaches; without one, they pass as they are. */
  images: ImageProcessor | undefined;
}

export interface DurableCall {
  services: DurableToolServices;
  params: DurableToolParams;
  api: ToolExecutionApi;
  context: DurableToolContext;
  cwd: string;
  functions: ConversationFunctions;
  writes: DurableEntryWrites;
}

export function jsonValue(value: unknown): JsonValue {
  // Details travel through durable storage, which keeps JSON only.
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/**
 * What a call needs from its host: the agent and model, the deadline, the dialogs, and the images. A question
 * posted to an asynchronous host stops the program through `stop`; the answer comes in a later run.
 */
async function prepareHost(call: DurableCall) {
  const { api, context, params } = call;
  // A person may take minutes to answer a blocking dialog; that wait does not count.
  const deadline = new ExecutionDeadline(params.timeoutMs ?? 30_000);
  const stop = new AbortController();
  const ui = call.services.ui;
  const questions = ui?.ask
    ? new DurableQuestions({
        api,
        context,
        ask: ui.ask.bind(ui),
        onPosted: (posted) => stop.abort(posted),
      })
    : undefined;
  const agent = await api.agent(context);
  /* v8 ignore next 3 -- a conversation that generates, and so calls tools, has a model. */
  const model = agent.model
    ? api.models.getModel(agent.model.provider, agent.model.modelId)
    : undefined;
  const ctx = createDurableHostContext({
    cwd: call.cwd,
    model,
    thinkingLevel: agent.thinkingLevel,
    projectTrusted: call.services.trustProject,
    ui: !answersDialogs(ui)
      ? undefined
      : questions
        ? askingDialogs(questions, ui)
        : pauseWhileAsking(ui, deadline),
  });
  // The images the program attaches, prepared for this conversation's model.
  const images = createDurableImageCollector({
    cwd: call.cwd,
    model,
    processor: call.services.images,
  });
  return { deadline, stop, questions, ctx, agent, model, images };
}

type PreparedDurableHost = Awaited<ReturnType<typeof prepareHost>>;

function executeDurableSandbox(input: {
  call: DurableCall;
  host: PreparedDurableHost;
  prepared: PreparedSavedFunctionExecution;
  programInput: unknown;
  catalog: ReturnType<typeof createDurableToolCatalog>;
  staging: StagedContextChanges;
  completedCalls: CompletedCallJournal;
  functionActivity: FunctionActivity[];
  promotionSuggestions: string[];
  timings: ExecutionTimingRecorder;
  executionProgress: ExecutionProgressController;
}): Promise<unknown> {
  const {
    call,
    host: { deadline, stop, ctx, model, images },
    prepared,
    programInput,
    catalog,
    staging,
    completedCalls,
    functionActivity,
    promotionSuggestions,
    timings,
    executionProgress,
  } = input;
  const { api, context, params, functions } = call;
  const { functionState, commitFunctionState, recoverableCalls } = functions;
  const handler = createNativeHostDispatcher(
    {
      pi: createDurableHostApi(functions.appendEntry),
      ctx,
      functionState,
      commitFunctionState,
      activity: functionActivity,
      promotionSuggestions,
      onShellProgress: (event: ShellProgressEvent) => {
        executionProgress.recordShell(event);
        // Running output for the host's observers; the result replaces it.
        if (event.phase === "output") api.output(event.chunk);
      },
      images,
      completedCalls,
      // Hosts such as pi-action run unattended on shared repositories: project files ask first.
      confirmProjectWrites: true,
      projectPromotionNote:
        "Written to .pi/functions in this host's working tree; commit it, or a host that checks the repository out again will not have it.",
    },
    {
      session: createDurableSessionHandler({
        api,
        context,
        contextWindow: model?.contextWindow,
        staging,
      }),
      commands: unavailableNamespace("commands", "the host has no slash commands"),
      models: createDurableModelsHandler({ models: api.models, current: model }),
      runtime: createDurableRuntimeHandler(recoverableCalls),
      // Hosts choose whether to answer dialogs, so programs can check before asking.
      context: () => ({ ...describeContext(ctx, functionState), hasUI: ctx.hasUI }),
      ...(catalog.bindings.size > 0
        ? { tools: (toolCall) => callDurableTool({ api, context, catalog, images }, toolCall) }
        : {}),
    },
  );
  return runWithFunctionExecutor(
    prepared.source,
    handler,
    {
      timings,
      // The Harness's cancellation, and the stop a posted question sends.
      signal: AbortSignal.any(
        [context.abortSignal, stop.signal].filter((signal) => signal !== undefined),
      ),
      timeoutMs: params.timeoutMs ?? 30_000,
      deadline,
      ...(prepared.name
        ? {
            // The tool saves to the session; functions.promote saves to other scopes.
            definition: { id: prepared.name, layer: "session" as const },
          }
        : {}),
      invalidDefinitions: new Map([...functionState.invalidUser, ...functionState.invalidProject]),
      userFunctions: prepared.userFunctions,
      projectFunctions: prepared.projectFunctions,
      sessionFunctions: prepared.sessionFunctions,
      toolCatalog: catalog,
      ...(programInput === undefined ? {} : { input: programInput }),
      onHostCallTrace: (trace: HostCallTrace) => executionProgress.recordTrace(trace),
    },
    call.services.functionExecutor,
  );
}

/**
 * The result of a program that asked a question: not an error, but the end of the turn. The run
 * ends after this tool round, and the answer arrives as a later message.
 */
function questionResult(
  posted: QuestionPosted,
  input: { toolCallId: string; calls: number; details: object },
) {
  const where = posted.url ? ` (${posted.url})` : "";
  const recovery =
    input.calls > 0
      ? ` Calls this program completed before asking keep their effects; read their results with runtime.completedCalls("${input.toolCallId}").`
      : "";
  const { key, kind, title } = posted.question;
  return {
    output: [
      {
        type: "text" as const,
        text: `Question posted: ${title}${where}. The answer will arrive as a later message; end your turn now.${recovery}`,
      },
    ],
    details: jsonValue({
      ...input.details,
      question: { key, kind, title, ...(posted.url ? { url: posted.url } : {}) },
    }),
    control: { terminate: true },
  };
}

function buildDurableFailureResult(input: {
  error: unknown;
  api: ToolExecutionApi;
  questions: DurableQuestions | undefined;
  completedCalls: CompletedCallJournal;
  functionActivity: FunctionActivity[];
  executionProgress: ExecutionProgressController;
  timings: ExecutionTimingRecorder;
  recoverableCalls: ConversationFunctions["recoverableCalls"];
}) {
  const {
    error,
    api,
    questions,
    completedCalls,
    functionActivity,
    executionProgress,
    timings,
    recoverableCalls,
  } = input;
  // A later program can recover what this one consumed before failing or asking.
  recoverableCalls.retain(api.callId, completedCalls);
  if (questions?.posted) {
    return questionResult(questions.posted, {
      toolCallId: api.callId,
      calls: completedCalls.size,
      details: { ...executionProgress.snapshot(), timings: timings.finish() },
    });
  }
  const details = captureTypeScriptFailure(
    error,
    functionActivity,
    { ...executionProgress.snapshot(), timings: timings.finish() },
    recoverableSummary(api.callId, completedCalls),
  );
  const text = details.recoverable
    ? `${details.failure.rootError}\n${recoverableNotice(details.recoverable)}`
    : details.failure.rootError;
  return {
    isError: true,
    output: [{ type: "text" as const, text }],
    details: jsonValue(details),
  };
}

export async function runDurableProgram(call: DurableCall) {
  const { api, context, params, functions } = call;
  const { functionState, savedFunctionService, recoverableCalls } = functions;
  const completedCalls = new CompletedCallJournal();
  const functionActivity: FunctionActivity[] = [];
  const promotionSuggestions: string[] = [];
  const timings = new ExecutionTimingRecorder();
  const executionProgress = new ExecutionProgressController();
  const host = await prepareHost(call);
  const { questions, ctx, agent, model, images } = host;
  // Context edits and notes wait here, as on Pi, until the program succeeds.
  const staging = new StagedContextChanges();
  // Only the tools this call may run; rebuilt per call, so a changed tool set never leaks.
  const baseCatalog = createDurableToolCatalog(agent);
  functionState.toolCatalog = baseCatalog;
  try {
    const source = await formatTypeScriptSource(params.code);
    const catalog =
      baseCatalog.pendingNamespaces.length > 0
        ? withPendingPiTools(
            baseCatalog,
            piToolReach(source, [functionState.user, functionState.project, functionState.session]),
          )
        : baseCatalog;
    functionState.toolCatalog = catalog;
    const programInput = resolveToolInput(source, params.params);
    timings.enter("preparation");
    const prepared = savedFunctionService.prepare({
      source,
      ...(params.functionId === undefined ? {} : { functionId: params.functionId }),
      ...(programInput === undefined ? {} : { input: programInput }),
      ...(params.saveOnly ? { saveOnly: true } : {}),
      context: ctx,
    });
    const value = params.saveOnly
      ? { savedFunction: prepared.name, executed: false }
      : await executeDurableSandbox({
          call,
          host,
          prepared,
          programInput,
          catalog,
          staging,
          completedCalls,
          functionActivity,
          promotionSuggestions,
          timings,
          executionProgress,
        });
    timings.enter("commit");
    await savedFunctionService.commit(prepared, ctx, functionActivity);
    // The conversation records the saved-function changes before the call reports them.
    await call.writes.settle();
    await staging.apply(api, context, model?.contextWindow);
    await questions?.recordConsumed();
    timings.enter("result");
    // One snapshot keeps the image notes in the text aligned with the attached blocks.
    const attached = images.attached();
    const result = await buildToolResult({
      value,
      cwd: call.cwd,
      ...(prepared.name ? { namedFunction: prepared.name } : {}),
      projectFunction: false,
      saveOnly: params.saveOnly === true,
      functionState,
      functionActivity,
      imageMetadata: attached.map(({ info }) => info),
      imageOmissions: images.omissions(),
      promotionSuggestions,
      executionProgress,
    });
    return {
      output: [...result.content, ...attached.map(({ image }) => image)],
      details: jsonValue({
        ...result.details,
        timings: timings.finish(),
        ...appliedEditDetails(completedCalls),
      }),
    };
  } catch (error) {
    return buildDurableFailureResult({
      error,
      api,
      questions,
      completedCalls,
      functionActivity,
      executionProgress,
      timings,
      recoverableCalls,
    });
  } finally {
    executionProgress.dispose();
  }
}
