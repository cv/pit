import type {
  ExtensionAPI,
  ToolLoadout,
  ToolLoadoutChanges,
} from "@earendil-works/pi-coding-agent";

import { piToolPrompt } from "./pi-tool-discovery.js";
import { createPiToolCatalog, type PiToolCatalog } from "./pi-tools.js";

const PIT_TOOL_NAME = "typescript";

/** Tool selection resolved at session start from the user's and a trusted project's `pit.json`. */
export interface PitToolSelection {
  /** Tools declared to the model alongside `typescript` (`allowedTools`). */
  allowedTools: RegExp[];
}

export function createPitToolSelection(): PitToolSelection {
  return { allowedTools: [] };
}

/** Whole-name, case-sensitive patterns in which `*` matches any sequence. */
export function compileToolPatterns(patterns: readonly string[]): RegExp[] {
  return patterns.map(
    (pattern) =>
      new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`),
  );
}

export function isToolAllowed(selection: PitToolSelection, name: string): boolean {
  return selection.allowedTools.some((pattern) => pattern.test(name));
}

/**
 * Adds `typescript` and the registered `allowedTools` matches to the active tools. Tools other
 * extensions activated stay active, so MCP tools and orchestrators such as `codemode` remain
 * callable; {@link pitLoadout} hides their declarations instead.
 */
export function activatePitTools(pi: ExtensionAPI, selection: PitToolSelection): void {
  const exceptions = selection.allowedTools.length
    ? pi
        .getAllTools()
        .map(({ name }) => name)
        .filter((name) => isToolAllowed(selection, name))
    : [];
  pi.setActiveTools([...new Set([PIT_TOOL_NAME, ...pi.getActiveTools(), ...exceptions])]);
}

/**
 * Hides the declarations of tools the model would otherwise see beside `typescript`. They stay
 * active and callable. Declared: `typescript`, `allowedTools` matches, MCP tools configured with
 * `direct` exposure, and tools that are declared only because a tool such as `tool_search`
 * loaded them (`codemode` or `deferred` exposure). `typescript`'s description lists the callable
 * tools a program can inject from `tools`; Pi passes the original description every time.
 */
export function pitLoadout(
  loadout: ToolLoadout,
  selection: PitToolSelection,
  catalog: PiToolCatalog = createPiToolCatalog(loadout.callable, (name) =>
    loadout.getPromptGuidelines(name),
  ),
): ToolLoadoutChanges {
  const own = loadout.declared.find(({ name }) => name === PIT_TOOL_NAME);
  const prompt = piToolPrompt(catalog);
  return {
    ...(own && prompt ? { descriptions: { [PIT_TOOL_NAME]: own.description + prompt } } : {}),
    hiddenDeclarations: loadout.declared
      .map(({ name }) => name)
      .filter(
        (name) =>
          name !== PIT_TOOL_NAME &&
          !isToolAllowed(selection, name) &&
          hiddenByDefault(loadout, name),
      ),
  };
}

function hiddenByDefault(loadout: ToolLoadout, name: string): boolean {
  switch (loadout.getExposure(name)) {
    case "model-only":
      return true;
    case "direct":
      // MCP's default exposure is `codemode`, so a `direct` MCP tool is an explicit user choice.
      return !loadout.getNamespace(name)?.name.startsWith("mcp__");
    default:
      return false;
  }
}

const HIDDEN_BUILTIN_HINTS: Record<string, string> = {
  read: "Tool read is hidden while typescript is active: call it via typescript using ({ workspace: { read } }) => read(...)",
  edit: "Tool edit is hidden while typescript is active: call it via typescript using ({ workspace: { edit } }) => edit(...)",
  write:
    'Tool write is hidden while typescript is active: create or replace files via typescript using ({ workspace: { edit } }) => edit(file, { revision: null, changes: [{ kind: "replaceFile", content }] })',
  grep: "Tool grep is hidden while typescript is active: call it via typescript using ({ workspace: { search } }) => search(...)",
  find: "Tool find is hidden while typescript is active: call it via typescript using ({ workspace: { glob } }) => glob(...)",
  ls: "Tool ls is hidden while typescript is active: call it via typescript using ({ workspace: { list } }) => list(...)",
  bash: "Tool bash is hidden while typescript is active: use typed git/npm/gh globals or ({ shell: { execFile } }) (shell.exec for shell syntax) via typescript",
  powershell:
    "Tool powershell is hidden while typescript is active: use typed git/npm/gh globals or ({ shell: { execFile } }) (shell.exec for shell syntax) via typescript",
};

/**
 * Pi 1.11+ `ToolDefinition.directCallError`: explains how to reach a hidden built-in or wrapped
 * Pi/MCP tool from `typescript` instead of letting the loop answer `Tool <name> not found`.
 * Returns `undefined` for tools that are currently declared to the model (including tools
 * activated mid-turn by `tool_search`) or tools Pit does not know how to reach.
 */
export function pitDirectCallError(
  toolName: string,
  loadout: ToolLoadout,
  selection: PitToolSelection,
  catalog: PiToolCatalog = createPiToolCatalog(loadout.callable),
): string | undefined {
  const isDeclaredAndVisible =
    loadout.declared.some(({ name }) => name === toolName) &&
    (toolName === PIT_TOOL_NAME ||
      isToolAllowed(selection, toolName) ||
      !hiddenByDefault(loadout, toolName));
  if (isDeclaredAndVisible) return undefined;

  const builtinHint = HIDDEN_BUILTIN_HINTS[toolName];
  if (builtinHint && loadout.registered.some(({ name }) => name === toolName)) {
    return builtinHint;
  }

  for (const binding of catalog.bindings.values()) {
    if (binding.toolName === toolName) {
      return `Tool ${toolName} is not available as a direct tool call: call it from typescript by injecting ({ tools: { ${binding.method} } }) => ${binding.method}(args)`;
    }
  }
  return undefined;
}
