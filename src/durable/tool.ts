import type { ToolRegistration } from "@earendil-works/pi-durable";

import { LIMITS } from "../shared/bounds.js";
import { omitNullArguments } from "../tool/input.js";
import {
  CODE_DESCRIPTION,
  createToolDescription,
  FUNCTION_ID_DESCRIPTION,
  LABEL_DESCRIPTION,
  PARAMS_DESCRIPTION,
  SAVE_ONLY_DESCRIPTION,
} from "../tool/metadata.js";
import { applySourceOptions } from "../tool/source-options.js";
import { conversationCwd, type PitDurableLog } from "./host.js";
import { TYPESCRIPT_PRESENTATION, type ToolPresentation } from "./present.js";
import { type ConversationFunctions, DurableEntryWrites } from "./state.js";
import {
  type DurableToolParams,
  type DurableToolServices,
  jsonValue,
  runDurableProgram,
} from "./tool-execution.js";

export type { DurableToolServices } from "./tool-execution.js";

/** The `typescript` parameters: the JSON Schema Pi's tool declares with TypeBox. */
const DURABLE_TOOL_PARAMETERS = {
  type: "object",
  required: ["code"],
  properties: {
    label: { type: "string", description: LABEL_DESCRIPTION },
    code: { type: "string", description: CODE_DESCRIPTION },
    functionId: { type: "string", description: FUNCTION_ID_DESCRIPTION },
    // Each branch declares a JSON type. With an untyped schema, some models send every value
    // as a JSON-encoded string.
    params: {
      anyOf: [
        { type: "object", properties: {}, additionalProperties: true },
        { type: "array", items: {} },
        { type: "string" },
        { type: "number" },
        { type: "boolean" },
        { type: "null" },
      ],
      description: PARAMS_DESCRIPTION,
    },
    saveOnly: { type: "boolean", description: SAVE_ONLY_DESCRIPTION },
    timeoutMs: {
      type: "integer",
      minimum: 1,
      maximum: 300_000,
      description: "Invocation timeout in ms: 1–300000; default 30000.",
    },
  },
} as const;

const HOST_NOTES = [
  "",
  "ON PI-DURABLE",
  "Commands and host effects run in the host process, in the conversation's working directory. session.getName, session.setName, session.compact, commands.*, models.set, and model requests are unavailable and throw.",
].join("\n");

const SHOWN_LOAD_ERRORS = 3;

/**
 * Problems loading saved functions, reported once per conversation: to the host's log, and as
 * warnings on the call's result. Pi shows the same messages as UI notifications.
 */
function takeLoadWarnings(functions: ConversationFunctions, log: PitDurableLog | undefined) {
  const messages = functions.configErrors.splice(0);
  const errors = functions.loadErrors.splice(0);
  if (errors.length > 0) {
    const shown = errors.slice(0, SHOWN_LOAD_ERRORS).join("; ");
    const omitted =
      errors.length > SHOWN_LOAD_ERRORS ? `; … ${errors.length - SHOWN_LOAD_ERRORS} more` : "";
    messages.push(`Some saved functions could not be loaded: ${shown}${omitted}`);
  }
  for (const notice of functions.notices.splice(0)) log?.info(notice);
  for (const message of messages) log?.warning(message);
  return messages.map((message) => ({ severity: "warn" as const, message }));
}

/** Pit's `typescript` tool as a pi-durable tool registration. */
export function createDurableTypeScriptTool(
  services: DurableToolServices,
): ToolRegistration<typeof DURABLE_TOOL_PARAMETERS> & { present: ToolPresentation } {
  return {
    name: "typescript",
    // How hosts such as pi-action show the calls in their logs; pi-durable ignores it.
    present: TYPESCRIPT_PRESENTATION,
    description: `${createToolDescription(LIMITS.result.maxBytes)}\n${HOST_NOTES}`,
    parameters: DURABLE_TOOL_PARAMETERS,
    // The Harness validates the prepared arguments against the parameters afterwards.
    prepareArguments: (args) =>
      omitNullArguments(applySourceOptions(args)) as DurableToolParams as never,
    // Pit orchestrates the other tools and must not be callable from them.
    callers: ["model"],
    async execute(args, api, context) {
      const agent = await api.agent(context);
      const cwd = conversationCwd(services.cwd, api.env, agent);
      const functions = await services.store.forCall(api, context, cwd);
      const conversation = await api.conversation(api.conversationId, context);
      /* v8 ignore next -- a running call's own conversation exists. */
      if (!conversation) throw new Error(`Conversation ${api.conversationId} is unavailable`);
      const writes = new DurableEntryWrites((kind, data) =>
        conversation.submit({ type: "write", entry: { kind, data: jsonValue(data) } }, context),
      );
      const diagnostics = takeLoadWarnings(functions, services.log);
      const result = await functions.withWrites(writes, () =>
        runDurableProgram({
          services,
          params: args as DurableToolParams,
          api,
          context,
          cwd,
          functions,
          writes,
        }),
      );
      return diagnostics.length > 0 ? { ...result, diagnostics } : result;
    },
  };
}
