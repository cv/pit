/**
 * Model-facing prompt listings and `toolIndex` discovery (`search`, `describe`) over a
 * {@link PiToolCatalog}, backed by `@earendil-works/pi-codemode`'s BM25 ranker and loose name
 * resolution.
 */
import { toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import { type DiscoveryCatalog, searchCatalog } from "@earendil-works/pi-codemode/discovery";
import { findToolNamed } from "@earendil-works/pi-codemode/names";

import {
  firstSentence,
  PI_TOOLS_NAMESPACE,
  type PiToolCatalog,
  type PiToolNamespace,
  TOOL_INDEX_NAMESPACE,
} from "./pi-tools.js";

const TEXT_OUTPUT = { type: "string" };
const MAX_LISTED_NAME_CHARS = 6000;
const MCP_TEXT_NOTE = "Returns the server's text, often JSON: parse it with JSON.parse.";

interface PiToolSearchResult {
  name: string;
  summary: string;
}

const discoveryCache = new WeakMap<PiToolCatalog, DiscoveryCatalog>();

function discoveryCatalog(catalog: PiToolCatalog): DiscoveryCatalog {
  const cached = discoveryCache.get(catalog);
  if (cached) return cached;
  const tools: DiscoveryCatalog["tools"] = [...catalog.bindings.values()]
    .filter((entry) => entry.pendingNamespace === undefined)
    .map((entry) => {
      const item = {
        name: entry.method,
        description: entry.description,
        inputSchema: (entry.parameters ?? { type: "object" }) as never,
        outputSchema: (entry.outputSchema ?? TEXT_OUTPUT) as never,
      };
      return entry.namespace ? Object.assign(item, { namespace: entry.namespace.name }) : item;
    });
  const built: DiscoveryCatalog = { tools, namespaces: catalog.namespaces };
  discoveryCache.set(catalog, built);
  return built;
}

function formatPendingNamespace(namespace: PiToolNamespace): string {
  const summary = namespace.description ? firstSentence(namespace.description) : "";
  return summary ? `${namespace.name} (${summary})` : namespace.name;
}

/** Guidance appended to `typescript`'s description while other tools or pending namespaces exist. */
export function piToolPrompt(catalog: PiToolCatalog): string {
  if (catalog.bindings.size === 0 && catalog.pendingNamespaces.length === 0) return "";
  const names: string[] = [];
  let length = 0;
  for (const method of catalog.bindings.keys()) {
    if (length + method.length + 2 > MAX_LISTED_NAME_CHARS) break;
    names.push(method);
    length += method.length + 2;
  }
  const omitted = catalog.bindings.size - names.length;
  const listed = `${names.join(", ")}${omitted > 0 ? `, … ${omitted} more (find them with toolIndex.search)` : ""}`;
  const collisions = catalog.collisions.length
    ? [
        `Not injectable because their identifiers collide with another tool's: ${catalog.collisions.join(", ")}.`,
      ]
    : [];
  const connecting = catalog.pendingNamespaces.length
    ? [
        `Connecting namespaces (calling one of their tools waits for them): ${catalog.pendingNamespaces.map(formatPendingNamespace).join(", ")}.`,
      ]
    : [];
  const intro =
    catalog.bindings.size > 0
      ? `TOOLS: ${catalog.bindings.size} other Pi tools are injectable from \`${PI_TOOLS_NAMESPACE}\`: ${listed}.`
      : "TOOLS: Pi tool namespaces are connecting; inject their tools from `tools` or inspect them with `toolIndex` once connected.";
  return [
    "",
    "",
    intro,
    ...collisions,
    ...connecting,
    `Before calling one, inject \`${TOOL_INDEX_NAMESPACE}: { search, describe }\`: search(query) ranks tools by name, description, parameters, and namespace; describe(name) returns its declaration and any usage guidelines. Then call it, for example \`async ({ ${PI_TOOLS_NAMESPACE}: { NAME } }) => NAME({ ... })\`.`,
    "Calls run through Pi like direct tool calls. A call returns the tool's declared structured value, otherwise its text (MCP text is often JSON: parse it with JSON.parse). A failed call throws.",
    "When one of these tools covers a service, use it instead of Pit's workspace, gh, http, or shell functions: those act on this machine and the user's own accounts, not on the configured servers.",
  ].join("\n");
}

export function searchPiTools(
  catalog: PiToolCatalog,
  query: string,
  limit = 8,
): PiToolSearchResult[] {
  const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 20) : 8;
  return searchCatalog(discoveryCatalog(catalog), query, bounded).map((tool) => ({
    name: tool.name,
    summary: (catalog.bindings.get(tool.name) as { summary: string }).summary,
  }));
}

export function describePiTool(catalog: PiToolCatalog, name: string): string | null {
  const entry =
    catalog.bindings.get(name) ??
    catalog.bindings.get(toCodemodeIdentifier(name)) ??
    findToolNamed(
      [...catalog.bindings.values()].map((bindingEntry) => ({
        name: bindingEntry.method,
        bindingEntry,
      })),
      name,
    )?.bindingEntry;
  if (!entry) return null;
  const note = entry.mcp && !entry.outputSchema ? `\n${MCP_TEXT_NOTE}` : "";
  const guidelines = entry.guidelines.length
    ? `\n\nGuidelines:\n${entry.guidelines.map((line) => `- ${line}`).join("\n")}`
    : "";
  const instructions = entry.namespace?.instructions?.trim()
    ? `\n\nNamespace (${entry.namespace.name}):\n${entry.namespace.instructions.trim()}`
    : "";
  return `${entry.description}${note}${guidelines}${instructions}\n\n${entry.declaration}`.trim();
}
