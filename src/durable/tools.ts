import type {
  Agent,
  Extension,
  ToolExecutionApi,
  ToolRegistration,
} from "@earendil-works/pi-durable";

import { describePiTool, searchPiTools } from "../functions/pi-tool-discovery.js";
import {
  createPiToolCatalog,
  type PiToolCatalog,
  type PiToolNamespace,
  TOOL_INDEX_NAMESPACE,
} from "../functions/pi-tools.js";
import type { HostToolCall } from "../host/native-dispatcher.js";
import { stringValue as string } from "../shared/argument-values.js";
import { isRecord } from "../shared/records.js";
import type { ImageBlock, ImageCollector } from "../workspace/view-image.js";

type ToolContext = Parameters<ToolRegistration["execute"]>[2];

/** Pit's own tool and other orchestrators, which Pit never binds or hides. */
export const ORCHESTRATORS: ReadonlySet<string> = new Set([
  "typescript",
  "codemode",
  "tool_search",
]);

/**
 * Mirrors pi-durable's namespace resolution without runtime-importing pi-durable: first
 * declaration of a namespace name wins across extension.namespace, extension.namespaces, and
 * tool.namespace, and a tool's own namespace overrides its extension's.
 */
function collectDurableNamespaces(
  extensions: readonly Extension[],
  callable: readonly ToolRegistration[],
): { byTool: ReadonlyMap<string, PiToolNamespace>; pending: PiToolNamespace[] } {
  const declared = new Map<string, PiToolNamespace>();
  const register = (namespace: PiToolNamespace | undefined) => {
    if (namespace && !declared.has(namespace.name)) declared.set(namespace.name, namespace);
  };
  const toolNamespace = new Map<string, PiToolNamespace>();
  for (const extension of extensions) {
    register(extension.namespace);
    for (const namespace of extension.namespaces ?? []) register(namespace);
    for (const tool of extension.tools ?? []) {
      register(tool.namespace);
      const effective = tool.namespace ?? extension.namespace;
      if (effective && !toolNamespace.has(tool.name)) {
        toolNamespace.set(tool.name, declared.get(effective.name) ?? effective);
      }
    }
  }
  for (const tool of callable) {
    register(tool.namespace);
    if (tool.namespace && !toolNamespace.has(tool.name)) {
      toolNamespace.set(tool.name, declared.get(tool.namespace.name) ?? tool.namespace);
    }
  }
  const pending = [...declared.values()].filter((namespace) => namespace.pending === true);
  return { byTool: toolNamespace, pending };
}

/**
 * The host tools a call may run through `tools.*`: the agent's tools other callers may use, except
 * orchestrators and, as on Pi, the file and shell tools that Pit's `workspace` and `shell` globals
 * supersede, so programs get one way to read a file or run a command.
 */
export function createDurableToolCatalog(
  agent: Pick<Agent, "callable" | "extensions">,
): PiToolCatalog {
  const { byTool, pending } = collectDurableNamespaces(agent.extensions, agent.callable);
  return createPiToolCatalog(
    agent.callable.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.structuredOutputSchema === undefined
        ? {}
        : { outputSchema: tool.structuredOutputSchema }),
    })),
    undefined,
    undefined,
    {
      namespaceOf: (name) => byTool.get(name),
      pendingNamespaces: pending,
    },
  );
}

const MAX_LISTED_TOOLS = 40;

function formatConnectingNamespace(namespace: PiToolNamespace): string {
  const description = namespace.description?.trim().replace(/\s+/g, " ");
  return description ? `${namespace.name} (${description})` : namespace.name;
}

/** Tells the model which host tools `tools.*` reaches, as Pi's tool description does. */
export function durableToolsPrompt(catalog: PiToolCatalog): string | undefined {
  const names = [...catalog.bindings.keys()];
  const pending = catalog.pendingNamespaces;
  if (names.length === 0 && pending.length === 0) return undefined;
  const listed = names.slice(0, MAX_LISTED_TOOLS).join(", ");
  const more =
    names.length > MAX_LISTED_TOOLS
      ? `, … ${names.length - MAX_LISTED_TOOLS} more (find them with toolIndex.search)`
      : "";
  const connecting = pending.length
    ? [
        `Connecting namespaces (calling \`tools.<namespace>__<tool>\` waits for them): ${pending.map(formatConnectingNamespace).join(", ")}.`,
      ]
    : [];
  const intro =
    names.length > 0
      ? `The host's other tools are injectable from \`tools\`: ${listed}${more}.`
      : "The host has connecting tool namespaces; call their tools from `tools` once you know their names.";
  return [
    intro,
    ...connecting,
    "Before calling one, inject `toolIndex: { search, describe }`: describe(name) returns its declaration. Then call it, for example `async ({ tools: { NAME } }) => NAME({ ... })`.",
    "Calls run through the host like direct tool calls, in the host's environment. A call returns the tool's declared structured value, otherwise its text. A failed call throws.",
  ].join("\n");
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  const blocks = Array.isArray(value) ? value : [value];
  return blocks
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
}

function imagesOf(value: unknown): ImageBlock[] {
  const blocks = Array.isArray(value) ? value : [value];
  return blocks.flatMap((block) =>
    isRecord(block) &&
    block.type === "image" &&
    typeof block.data === "string" &&
    typeof block.mimeType === "string"
      ? [{ type: "image" as const, data: block.data, mimeType: block.mimeType }]
      : [],
  );
}

export interface DurableToolCallServices {
  api: Pick<ToolExecutionApi, "executeTool">;
  context: ToolContext;
  catalog: PiToolCatalog;
  images: ImageCollector;
}

/**
 * Runs one `tools.*` or `toolIndex.*` call. Tool calls go through `executeTool()`, so the host's
 * argument validation and tool hooks apply as for model calls, and the Harness validates a
 * declared structured output.
 */
export async function callDurableTool(
  services: DurableToolCallServices,
  { namespace, method, args }: HostToolCall,
): Promise<unknown> {
  const { catalog } = services;
  if (namespace === TOOL_INDEX_NAMESPACE) {
    if (method === "search") {
      const limit = typeof args[1] === "number" ? args[1] : undefined;
      return searchPiTools(catalog, string(args[0], "query"), limit);
    }
    return describePiTool(catalog, string(args[0], "name"));
  }
  const entry = catalog.bindings.get(method);
  /* v8 ignore next -- validation binds only the catalog's tools. */
  if (!entry) throw new Error(`Unknown host function: ${namespace}.${method}`);
  if (args.length > 1) {
    throw new Error(`${namespace}.${method} expects 0-1 argument(s); received ${args.length}`);
  }
  const input = args[0] ?? {};
  if (!isRecord(input)) throw new Error(`${namespace}.${method} expects an arguments object`);
  const result = entry.pendingNamespace
    ? await services.api.executeTool(
        entry.toolName,
        input as Parameters<ToolExecutionApi["executeTool"]>[1],
        services.context,
        { namespace: entry.pendingNamespace },
      )
    : await services.api.executeTool(
        entry.toolName,
        input as Parameters<ToolExecutionApi["executeTool"]>[1],
        services.context,
      );
  if (result.isError) {
    const text =
      textOf(result.structuredOutput) ||
      result.diagnostics
        .filter((diagnostic) => diagnostic.severity === "error")
        .map((diagnostic) => diagnostic.message)
        .join("; ");
    throw new Error(text ? `${entry.toolName} failed: ${text}` : `${entry.toolName} failed`);
  }
  if (entry.outputSchema) {
    /* v8 ignore next 3 -- the Harness rejects a declared schema's missing structured output. */
    if (result.structuredOutput === undefined) {
      throw new Error(`${entry.toolName} returned no structured result despite declaring one`);
    }
  }
  // A declared schema's value may itself carry images, as pi-durable's `read` of an image does.
  for (const image of imagesOf(result.structuredOutput)) {
    services.images.attachBlock(image, entry.toolName);
  }
  const isStructured = result.structured === true || entry.outputSchema !== undefined;
  return isStructured ? result.structuredOutput : textOf(result.structuredOutput);
}
