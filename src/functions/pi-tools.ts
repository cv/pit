/**
 * The Pi tools a `typescript` call may run through `ctx.executeTool()`, bound as typed `tools.*`
 * functions, plus `toolIndex` search. The catalog is derived from the calling tool's context for
 * every call, so it lists only tools Pi lets that call use. Declarations come from Pi's codemode
 * package, so identifiers and types match what codemode shows for the same tools.
 */
import {
  renderToolSignature,
  toCodemodeIdentifier,
} from "@earendil-works/pi-codemode/declarations";

import { isRecord } from "../shared/records.js";
import { defineNativeFunction, type NativeFunctionDefinition } from "./global-definition.js";
import { mcpContentSchema } from "./mcp-result-schema.js";

export const PI_TOOLS_NAMESPACE = "tools";
export const TOOL_INDEX_NAMESPACE = "toolIndex";

/**
 * Tools Pit does not bind: itself, other orchestrators, and Pi's file and shell built-ins, which
 * Pit's `workspace` and `shell` functions supersede.
 */
const EXCLUDED_TOOLS = new Set([
  "typescript",
  "codemode",
  "tool_search",
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);
const TEXT_OUTPUT = { type: "string" };
const MAX_SUMMARY_CHARS = 160;
const MAX_CACHED_CATALOGS = 8;

export type JsonSchema = Record<string, unknown>;

/** A tool namespace from Pi or pi-durable, used for BM25 search and pending-namespace listings. */
export interface PiToolNamespace {
  readonly name: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly aliases?: readonly string[];
  readonly pending?: boolean;
}

/** The fields of Pi's tool definitions the catalog uses. */
interface PiToolInfo {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
  readonly outputSchema?: unknown;
  readonly namespace?: PiToolNamespace;
}

/** A tool's `promptGuidelines`, from Pi's tool loadout or `pi.getAllTools()`. */
export type ToolGuidelines = (name: string) => readonly string[];
/** A tool's namespace, from Pi's tool loadout, `pi.getAllTools()`, or pi-durable extensions. */
export type ToolNamespaceLookup = (name: string) => PiToolNamespace | undefined;

export interface PiToolCatalogOptions {
  readonly namespaceOf?: ToolNamespaceLookup;
  readonly pendingNamespaces?: readonly PiToolNamespace[];
}

const NO_GUIDELINES: ToolGuidelines = () => [];
const NO_NAMESPACE: ToolNamespaceLookup = () => undefined;

export interface PiToolBinding {
  /** Identifier under `tools`. */
  readonly method: string;
  readonly toolName: string;
  readonly summary: string;
  readonly description: string;
  readonly declaration: string;
  /** MCP tools wrap the server's result in a `CallToolResult`, which the call unwraps. */
  readonly mcp: boolean;
  /** Input parameter schema, used by BM25 search over parameter names and descriptions. */
  readonly parameters?: JsonSchema;
  /** Schema of the structured value the call returns. Without one, the call returns text. */
  readonly outputSchema?: JsonSchema;
  /** The tool's `promptGuidelines`, which Pi leaves out of the system prompt while Pit hides it. */
  readonly guidelines: readonly string[];
  /** Namespace grouping this tool, such as its MCP server. */
  readonly namespace?: PiToolNamespace;
  /** Set when this binding targets a pending namespace whose tools have not registered yet. */
  readonly pendingNamespace?: string;
}

export interface PiToolCatalog {
  readonly bindings: ReadonlyMap<string, PiToolBinding>;
  readonly definitions: readonly NativeFunctionDefinition[];
  /** Type-checking contract that adds `tools` and `toolIndex` to `PitGlobalFunctions`. */
  readonly declarations: string;
  /** Documented member declarations under `tools`, for extending the contract. */
  readonly members: readonly string[];
  /** Tools left unbound because an earlier tool maps to the same identifier. */
  readonly collisions: readonly string[];
  /** Tool namespaces known to this catalog, including pending ones. */
  readonly namespaces: readonly PiToolNamespace[];
  /** Pending namespaces with no callable tools registered yet (currently connecting). */
  readonly pendingNamespaces: readonly PiToolNamespace[];
}

const TOOL_INDEX_MEMBERS = [
  [
    "search",
    "search(query: string, limit?: number): Promise<Array<{ name: string; summary: string }>>;",
    "Search the injectable tools by name and description",
    1,
    2,
  ],
  [
    "describe",
    "describe(name: string): Promise<string | null>;",
    "Show a tool's description, guidelines, and TypeScript declaration",
    1,
    1,
  ],
] as const;

const catalogCache = new Map<string, PiToolCatalog>();

// Tool arguments and results cross a JSON boundary, so `unknown` there is always JSON, and Pit
// requires JSON-typed program results.
function jsonTyped(declaration: string): string {
  return declaration.replace(/\bunknown\b/g, "PitJsonValue");
}

export function firstSentence(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, " ");
  const end = collapsed.search(/[.!?](\s|$)/);
  const sentence = end < 0 ? collapsed : collapsed.slice(0, end + 1);
  return sentence.length > MAX_SUMMARY_CHARS
    ? `${sentence.slice(0, MAX_SUMMARY_CHARS - 1)}…`
    : sentence;
}

export function docComment(text: string, indent: string): string {
  return text ? `${indent}/** ${text.replaceAll("*/", "*\\/")} */\n` : "";
}

function isParameterless(schema: unknown): boolean {
  return (
    !isRecord(schema) || !isRecord(schema.properties) || !Object.keys(schema.properties).length
  );
}

function binding(
  tool: PiToolInfo,
  method: string,
  guidelines: readonly string[],
  namespace: PiToolNamespace | undefined,
): PiToolBinding {
  // MCP tools declare a CallToolResult wrapper; the call returns what it wraps.
  const wrapped = mcpContentSchema(tool.outputSchema);
  const mcp = wrapped !== undefined;
  const output = mcp ? wrapped : tool.outputSchema;
  const structured = isRecord(output) ? (output as JsonSchema) : undefined;
  const parameters = isRecord(tool.parameters) ? (tool.parameters as JsonSchema) : undefined;
  let declaration = jsonTyped(
    renderToolSignature({
      name: tool.name,
      inputSchema: (parameters ?? { type: "object" }) as never,
      outputSchema: (structured ?? TEXT_OUTPUT) as never,
    }),
  );
  // A schema without properties renders as an index signature, but the tool takes no arguments.
  if (isParameterless(tool.parameters)) {
    declaration = declaration.replace(/^([\w$]+)\(args: [^)]*\)/, "$1(args?: {})");
  }
  const description = (tool.description ?? "").trim();
  const summary = firstSentence(description);
  return {
    method,
    toolName: tool.name,
    summary,
    description,
    declaration,
    mcp,
    ...(parameters ? { parameters } : {}),
    ...(structured ? { outputSchema: structured } : {}),
    guidelines,
    ...(namespace ? { namespace } : {}),
  };
}

export function toolIndexDefinitions(): NativeFunctionDefinition[] {
  return TOOL_INDEX_MEMBERS.map(([method, declaration, summary, minimum, maximum]) =>
    defineNativeFunction(TOOL_INDEX_NAMESPACE, method, {
      declaration,
      summary,
      documentation: `${TOOL_INDEX_NAMESPACE}.${method} inspects the tools injectable from ${PI_TOOLS_NAMESPACE}`,
      minimumArguments: minimum,
      maximumArguments: maximum,
    }),
  );
}

function collectNamespaces(
  bindings: ReadonlyMap<string, PiToolBinding>,
  pending: readonly PiToolNamespace[],
): { namespaces: PiToolNamespace[]; pendingNamespaces: PiToolNamespace[] } {
  const namespaces = new Map<string, PiToolNamespace>();
  for (const entry of bindings.values()) {
    if (entry.namespace && !namespaces.has(entry.namespace.name)) {
      namespaces.set(entry.namespace.name, entry.namespace);
    }
  }
  for (const namespace of pending) {
    namespaces.set(namespace.name, {
      ...(namespaces.get(namespace.name) ?? namespace),
      pending: true,
    });
  }
  const all = [...namespaces.values()].sort((left, right) => left.name.localeCompare(right.name));
  const pendingNamespaces = all.filter((namespace) => {
    if (namespace.pending !== true) return false;
    const prefix = `${namespace.name}__`;
    for (const entry of bindings.values()) {
      if (entry.namespace?.name === namespace.name || entry.toolName.startsWith(prefix)) {
        return false;
      }
    }
    return true;
  });
  return { namespaces: all, pendingNamespaces };
}

function buildCatalog(
  tools: readonly PiToolInfo[],
  guidelinesOf: ToolGuidelines,
  namespaceOf: ToolNamespaceLookup,
  pending: readonly PiToolNamespace[],
): PiToolCatalog {
  const bindings = new Map<string, PiToolBinding>();
  const collisions: string[] = [];
  for (const tool of tools) {
    const method = toCodemodeIdentifier(tool.name);
    if (bindings.has(method)) {
      collisions.push(tool.name);
      continue;
    }
    const namespace = namespaceOf(tool.name) ?? tool.namespace;
    bindings.set(method, binding(tool, method, guidelinesOf(tool.name), namespace));
  }
  const { namespaces, pendingNamespaces } = collectNamespaces(bindings, pending);
  if (bindings.size === 0) {
    return {
      bindings,
      definitions: [],
      declarations: "",
      members: [],
      collisions,
      namespaces,
      pendingNamespaces,
    };
  }
  const definitions = [
    ...[...bindings.values()].map((entry) =>
      defineNativeFunction(PI_TOOLS_NAMESPACE, entry.method, {
        declaration: entry.declaration,
        summary: entry.summary || entry.toolName,
        documentation: `${PI_TOOLS_NAMESPACE}.${entry.method} runs the Pi tool ${entry.toolName}`,
        minimumArguments: 0,
        maximumArguments: 1,
      }),
    ),
    ...toolIndexDefinitions(),
  ];
  const members = [...bindings.values()].map(
    (entry) => `${docComment(entry.summary, "    ")}    ${entry.declaration}`,
  );
  return {
    bindings,
    definitions,
    declarations: renderDeclarations(members, true),
    members,
    collisions,
    namespaces,
    pendingNamespaces,
  };
}

export function renderDeclarations(members: readonly string[], toolIndex: boolean): string {
  const blocks = [
    ...(members.length ? [`  ${PI_TOOLS_NAMESPACE}: {\n${members.join("\n")}\n  };`] : []),
    ...(toolIndex
      ? [
          `  ${TOOL_INDEX_NAMESPACE}: {\n${TOOL_INDEX_MEMBERS.map(([, declaration]) => `    ${declaration}`).join("\n")}\n  };`,
        ]
      : []),
  ];
  return blocks.length ? `\ninterface PitGlobalFunctions {\n${blocks.join("\n")}\n}\n` : "";
}

/**
 * The catalog for the tools a call may use. Returns the same object for the same tools.
 *
 * @param guidelinesOf - Each tool's `promptGuidelines`. Pi's tool info omits them, and Pi leaves
 * them out of the system prompt for tools whose declarations Pit hides, so `toolIndex.describe`
 * shows them instead, as codemode shows them with its declarations.
 */
export function createPiToolCatalog(
  tools: readonly PiToolInfo[] | undefined,
  guidelinesOf: ToolGuidelines = NO_GUIDELINES,
  excluded: ReadonlySet<string> = EXCLUDED_TOOLS,
  options: PiToolCatalogOptions = {},
): PiToolCatalog {
  const usable = (tools ?? []).filter((tool) => !excluded.has(tool.name));
  const namespaceOf = options.namespaceOf ?? NO_NAMESPACE;
  const pending = options.pendingNamespaces ?? [];
  const fingerprint = JSON.stringify([
    usable.map((tool) => [
      tool.name,
      tool.description,
      tool.parameters,
      tool.outputSchema,
      guidelinesOf(tool.name),
      namespaceOf(tool.name) ?? tool.namespace,
    ]),
    pending,
  ]);
  const cached = catalogCache.get(fingerprint);
  if (cached) {
    catalogCache.delete(fingerprint);
    catalogCache.set(fingerprint, cached);
    return cached;
  }
  const catalog = buildCatalog(usable, guidelinesOf, namespaceOf, pending);
  catalogCache.set(fingerprint, catalog);
  /* v8 ignore next 3 -- defensive cache capacity bound. */
  if (catalogCache.size > MAX_CACHED_CATALOGS) {
    catalogCache.delete(catalogCache.keys().next().value as string);
  }
  return catalog;
}

export function isPiToolNamespace(namespace: string): boolean {
  return namespace === PI_TOOLS_NAMESPACE || namespace === TOOL_INDEX_NAMESPACE;
}
