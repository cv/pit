/**
 * Synthetic `tools.*` catalog extensions: loose callable bindings for pending namespaces whose
 * tools have not arrived yet (pi-durable), and unavailable placeholders for disconnected tools
 * referenced by saved functions.
 */
import { pendingNamespaceOf } from "@earendil-works/pi-codemode/names";

import { defineNativeFunction } from "./global-definition.js";
import {
  docComment,
  PI_TOOLS_NAMESPACE,
  type PiToolBinding,
  type PiToolCatalog,
  renderDeclarations,
  TOOL_INDEX_NAMESPACE,
  toolIndexDefinitions,
} from "./pi-tools.js";

const EMPTY_CATALOG: PiToolCatalog = {
  bindings: new Map(),
  definitions: [],
  declarations: "",
  members: [],
  collisions: [],
  namespaces: [],
  pendingNamespaces: [],
};

/**
 * Extends a catalog with loose callable bindings for `tools.<namespace>__<tool>` references under
 * a pending namespace whose tools have not arrived yet (used on pi-durable, where `executeTool()`
 * with `{ namespace }` waits for the tool to register).
 */
export function withPendingPiTools(
  catalog: PiToolCatalog,
  reached: "all" | readonly string[],
): PiToolCatalog {
  if (reached === "all" || catalog.pendingNamespaces.length === 0) return catalog;
  const pendingNames = catalog.pendingNamespaces.map((namespace) => namespace.name);
  const added: PiToolBinding[] = [];
  for (const method of reached) {
    if (catalog.bindings.has(method)) continue;
    const namespace = pendingNamespaceOf(method, pendingNames);
    if (!namespace) continue;
    added.push({
      method,
      toolName: method,
      summary: `Pending tool in ${namespace}`,
      description: "",
      declaration: `${method}(args?: { [key: string]: PitJsonValue }): Promise<PitJsonValue>;`,
      mcp: false,
      guidelines: [],
      pendingNamespace: namespace,
    });
  }
  if (added.length === 0) return catalog;
  const bindings = new Map(catalog.bindings);
  for (const entry of added) bindings.set(entry.method, entry);
  const newDefinitions = added.map((entry) =>
    defineNativeFunction(PI_TOOLS_NAMESPACE, entry.method, {
      declaration: entry.declaration,
      summary: entry.summary,
      documentation: `${PI_TOOLS_NAMESPACE}.${entry.method} waits for pending namespace ${entry.pendingNamespace}`,
      minimumArguments: 0,
      maximumArguments: 1,
    }),
  );
  const hadTools = catalog.bindings.size > 0;
  const definitions = [
    ...catalog.definitions,
    ...newDefinitions,
    ...(hadTools ? [] : toolIndexDefinitions()),
  ];
  const members = [
    ...catalog.members,
    ...added.map((entry) => `${docComment(entry.summary, "    ")}    ${entry.declaration}`),
  ];
  return {
    ...catalog,
    bindings,
    definitions,
    declarations: renderDeclarations(members, true),
    members,
  };
}

/**
 * Extends a catalog with placeholders for tools that saved functions inject but Pi does not offer
 * now, for example while an MCP server is disconnected. A placeholder type-checks loosely and
 * resolves as unavailable, so the saved function is kept and works again when the tool returns.
 */
export function withMissingPiTools(
  catalog: PiToolCatalog | undefined,
  dependencyIds: Iterable<string>,
): PiToolCatalog | undefined {
  const base = catalog ?? EMPTY_CATALOG;
  const tools = new Set<string>();
  let toolIndex = false;
  for (const id of dependencyIds) {
    const [namespace, method, ...rest] = id.split(".");
    /* v8 ignore next -- dependency ids under a namespace name one member; others fail validation. */
    if (!method || rest.length > 0) continue;
    if (namespace === PI_TOOLS_NAMESPACE && !base.bindings.has(method)) tools.add(method);
    if (namespace === TOOL_INDEX_NAMESPACE && base.bindings.size === 0) toolIndex = true;
  }
  if (tools.size === 0 && !toolIndex) return catalog;
  const missing = [...tools].sort((left, right) => left.localeCompare(right));
  const placeholders = missing.map((method) => {
    const reason = `${PI_TOOLS_NAMESPACE}.${method} is not a tool Pi can call now; the extension or MCP server that provides it may not be loaded`;
    return {
      member: `${docComment("Not callable now.", "    ")}    ${method}(args?: { [key: string]: PitJsonValue }): Promise<PitJsonValue>;`,
      definition: {
        ...defineNativeFunction(PI_TOOLS_NAMESPACE, method, {
          declaration: `${method}(args?: { [key: string]: PitJsonValue }): Promise<PitJsonValue>;`,
          summary: "Not callable now",
          documentation: reason,
          minimumArguments: 0,
          maximumArguments: 1,
        }),
        unavailable: reason,
      },
    };
  });
  const indexPlaceholders = toolIndex
    ? toolIndexDefinitions().map((definition) =>
        Object.assign({}, definition, {
          unavailable: `${definition.id} is unavailable because no other Pi tools are callable now`,
        }),
      )
    : [];
  const members = [...base.members, ...placeholders.map(({ member }) => member)];
  return {
    ...base,
    definitions: [
      ...base.definitions,
      ...placeholders.map(({ definition }) => definition),
      ...indexPlaceholders,
    ],
    declarations: renderDeclarations(members, base.bindings.size > 0 || toolIndex),
    members,
  };
}
