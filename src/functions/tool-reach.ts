import { comparableName, pendingNamespaceOf } from "@earendil-works/pi-codemode/names";

import { terminationError } from "../shared/termination-errors.js";
import { getFunctionDependencies } from "./dependencies.js";
import { PI_TOOLS_NAMESPACE, type PiToolNamespace, TOOL_INDEX_NAMESPACE } from "./pi-tools.js";

/** Maximum time to wait for a pending namespace's tools, matching Pi's codemode limit. */
const PENDING_NAMESPACE_WAIT_MS = 60_000;

/** A pending namespace entry as returned by Pi's `pi.getPendingNamespaces()`. */
export interface PendingNamespaceEntry {
  readonly namespace: PiToolNamespace;
  readonly ready: Promise<void>;
}

/** How waiting for one pending namespace ended. */
export type PendingNamespaceOutcome =
  | { status: "ready" }
  | { status: "failed"; reason: string }
  | { status: "timeout" };

/**
 * The Pi tools a `typescript` program may call, for Pi's `ToolDefinition.reachesTools` and pending
 * namespace waiting: the `tools` members it and the saved functions it injects declare, or `"all"`
 * when one of them injects `toolIndex`, which finds tools at run time, or the whole `tools`
 * namespace.
 *
 * A saved function is looked up in every layer, so a `$next` override also reaches the tools of
 * the definition it overrides. Sources that do not parse reach nothing; validation reports them.
 */
export function piToolReach(
  code: unknown,
  layers: readonly ReadonlyMap<string, string>[],
): "all" | string[] {
  if (typeof code !== "string") return [];
  const reached = new Set<string>();
  const visited = new Set<string>();
  const pending = [code];
  for (let source = pending.pop(); source !== undefined; source = pending.pop()) {
    let ids: string[];
    try {
      ids = getFunctionDependencies(source).dependencies.map(({ id }) => id);
    } catch {
      continue;
    }
    for (const id of ids) {
      const [namespace, method] = id.split(".");
      if (namespace === TOOL_INDEX_NAMESPACE) return "all";
      if (namespace === PI_TOOLS_NAMESPACE) {
        if (method === undefined) return "all";
        reached.add(method);
      } else if (!visited.has(id)) {
        visited.add(id);
        for (const layer of layers) {
          const saved = layer.get(id);
          if (saved !== undefined) pending.push(saved);
        }
      }
    }
  }
  return [...reached];
}

function namespaceAliases(namespace: PiToolNamespace): string[] {
  return [namespace.name, ...(namespace.aliases ?? [])];
}

function wordMatchesNamespace(word: string, namespace: PiToolNamespace): boolean {
  const aliases = namespaceAliases(namespace);
  if (pendingNamespaceOf(word, aliases) !== undefined) return true;
  const parts = word.split("__");
  if (parts.length < 2) return false;
  const prefixes: string[] = [];
  for (let index = 1; index < parts.length; index++) {
    prefixes.push(parts.slice(0, index).join("__"));
  }
  const normalizedPrefixes = new Set(
    prefixes.flatMap((prefix) => {
      const normalized = comparableName(prefix);
      const stripped = normalized.startsWith("mcp") ? normalized.slice(3) : "";
      return stripped ? [normalized, stripped] : [normalized];
    }),
  );
  return aliases.some((alias) => normalizedPrefixes.has(comparableName(alias)));
}

/** Pending namespaces that `reach` names, or all of them when `reach === "all"`. */
export function matchPendingNamespaces(
  reach: "all" | readonly string[],
  pending: readonly PendingNamespaceEntry[],
): PendingNamespaceEntry[] {
  if (pending.length === 0) return [];
  if (reach === "all") return [...pending];
  if (reach.length === 0) return [];
  return pending.filter((entry) =>
    reach.some((word) => wordMatchesNamespace(word, entry.namespace)),
  );
}

/** Waits until each pending namespace settles, up to `timeoutMs` or until `signal` aborts. */
export async function waitForPendingNamespaces(
  pending: readonly PendingNamespaceEntry[],
  signal?: AbortSignal,
  timeoutMs = PENDING_NAMESPACE_WAIT_MS,
): Promise<Map<string, PendingNamespaceOutcome>> {
  const outcomes = new Map<string, PendingNamespaceOutcome>();
  if (pending.length === 0) return outcomes;
  if (signal?.aborted) {
    throw terminationError("cancelled", "TypeScript execution cancelled");
  }
  const tracked = pending.map(async (entry) => {
    try {
      await entry.ready;
      outcomes.set(entry.namespace.name, { status: "ready" });
    } catch (error: unknown) {
      outcomes.set(entry.namespace.name, {
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const waiters: Promise<unknown>[] = [
    Promise.allSettled(tracked),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ];
  if (signal) {
    waiters.push(
      new Promise<void>((resolve) => {
        onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }
  try {
    await Promise.race(waiters);
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted) {
    throw terminationError("cancelled", "TypeScript execution cancelled");
  }
  for (const entry of pending) {
    if (!outcomes.has(entry.namespace.name)) {
      outcomes.set(entry.namespace.name, { status: "timeout" });
    }
  }
  return outcomes;
}

/** Explains why a specifically reached tool under a pending namespace is still missing after waiting. */
export function pendingNamespaceFailure(
  reach: "all" | readonly string[],
  pending: readonly PendingNamespaceEntry[],
  outcomes: ReadonlyMap<string, PendingNamespaceOutcome>,
  bindings: ReadonlyMap<string, unknown>,
): string | undefined {
  if (reach === "all" || pending.length === 0) return undefined;
  for (const word of reach) {
    if (bindings.has(word)) continue;
    const entry = pending.find((candidate) => wordMatchesNamespace(word, candidate.namespace));
    if (!entry) continue;
    const outcome = outcomes.get(entry.namespace.name);
    if (outcome?.status === "failed") {
      return `Tool "tools.${word}" is not available: ${entry.namespace.name} failed to connect: ${outcome.reason}`;
    }
    if (outcome?.status === "timeout") {
      return `Tool "tools.${word}" is not available: ${entry.namespace.name} is still connecting after a minute`;
    }
  }
  return undefined;
}
