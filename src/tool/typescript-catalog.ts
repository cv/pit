import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolLoadout,
  ToolLoadoutChanges,
} from "@earendil-works/pi-coding-agent";

import { createPiToolCatalog, type PiToolCatalog } from "../functions/pi-tools.js";
import type { FunctionState } from "../functions/state.js";
import { pitLoadout, type PitToolSelection } from "../functions/tool-loadout.js";
import {
  matchPendingNamespaces,
  pendingNamespaceFailure,
  piToolReach,
  waitForPendingNamespaces,
} from "../functions/tool-reach.js";
import type { ModelUsageRecord } from "../host/handlers/model-requests.js";
import type { PiToolCallServices } from "../host/handlers/pi-tools.js";
import type { ImageCollector } from "../workspace/view-image.js";

/** Builds the live callable tool catalog for one `typescript` invocation. */
function buildLivePiToolCatalog(input: {
  pi: ExtensionAPI;
  ctx: ExtensionToolContext;
  functionState: FunctionState;
}): PiToolCatalog {
  const allTools = new Map(
    (input.pi.getAllTools?.() ?? []).map((entry) => [entry.name, entry] as const),
  );
  const pending = (input.pi.getPendingNamespaces?.() ?? []).map(({ namespace }) => namespace);
  return createPiToolCatalog(
    input.ctx.tools,
    (name) =>
      allTools.get(name)?.promptGuidelines ?? input.functionState.toolGuidelines?.get(name) ?? [],
    undefined,
    {
      namespaceOf: (name) => allTools.get(name)?.namespace,
      pendingNamespaces: pending,
    },
  );
}

/**
 * Waits for any pending namespaces reached by `source`, builds the fresh callable catalog from
 * live `ctx.tools` and `pi.getAllTools()`, records it on `functionState`, and fails with the
 * namespace's connection error if a reached pending tool is still missing.
 */
export async function resolveExecutionCatalog(
  request: {
    pi: ExtensionAPI;
    ctx: ExtensionToolContext;
    functionState: FunctionState;
    signal?: AbortSignal;
  },
  source: string,
): Promise<PiToolCatalog> {
  const pending = request.pi.getPendingNamespaces?.() ?? [];
  const reach =
    pending.length > 0
      ? piToolReach(source, [
          request.functionState.user,
          request.functionState.project,
          request.functionState.session,
        ])
      : [];
  const matchedPending = matchPendingNamespaces(reach, pending);
  const pendingOutcomes =
    matchedPending.length > 0
      ? await waitForPendingNamespaces(matchedPending, request.signal)
      : new Map();
  // Only the tools Pi lets this call use; rebuilt per call after any pending namespaces settle.
  const catalog = buildLivePiToolCatalog(request);
  // Saving and committing check saved functions against the tools this call can use.
  request.functionState.toolCatalog = catalog;
  const missingPending = pendingNamespaceFailure(
    reach,
    matchedPending,
    pendingOutcomes,
    catalog.bindings,
  );
  if (missingPending) throw new Error(missingPending);
  return catalog;
}

/** Updates Pit's cached tool catalog and returns loadout changes for Pi's `prepareLoadout`. */
export function prepareTypeScriptLoadout(
  services: {
    pi: ExtensionAPI;
    functionState: FunctionState;
    toolSelection: PitToolSelection;
  },
  loadout: ToolLoadout,
): ToolLoadoutChanges {
  const { pi, functionState, toolSelection } = services;
  // Pi reruns this whenever tools register, so the session catalog follows MCP connections.
  const guidelines = new Map(
    loadout.callable.map(({ name }) => [name, loadout.getPromptGuidelines(name)] as const),
  );
  functionState.toolGuidelines = guidelines;
  const catalog = createPiToolCatalog(
    loadout.callable,
    (name) => guidelines.get(name) ?? [],
    undefined,
    {
      namespaceOf: (name) => loadout.getNamespace(name),
      pendingNamespaces: (pi.getPendingNamespaces?.() ?? []).map(({ namespace }) => namespace),
    },
  );
  functionState.toolCatalog = catalog;
  return pitLoadout(loadout, toolSelection, catalog);
}

/** Wires nested `tools.*` execution services when the catalog has callable tools. */
export function createPiToolCalls(
  ctx: ExtensionToolContext,
  catalog: PiToolCatalog,
  images: ImageCollector,
  onTerminate: () => void,
): PiToolCallServices | undefined {
  if (catalog.bindings.size === 0) return undefined;
  return {
    ctx,
    catalog,
    onTerminate,
    attachImage: (image, imageSource) => images.attachBlock(image, imageSource),
  };
}

/** Records spend of model requests made by a `typescript` call that later failed. */
export function logFailedModelUsage(pi: ExtensionAPI, records: readonly ModelUsageRecord[]): void {
  for (const record of records) {
    pi.appendUsage?.({
      kind: `pit:${record.kind}`,
      provider: record.provider,
      model: record.model,
      usage: record.usage,
    });
  }
}
