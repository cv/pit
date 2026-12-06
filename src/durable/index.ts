import type { Extension, PromptInput } from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";

import { createCodemodeFunctionExecutor } from "../sandbox/codemode-executor.js";
import { NODE_HOST_PLATFORM } from "../shared/host-platform.js";
import { APPLY_STAGED_EDITS, createApplyEditsHook } from "./context/apply.js";
import { type CollapseOption, resolveCollapse } from "./context/collapse.js";
import { notesSection } from "./context/notes.js";
import { conversationCwd, type PitDurableLog, type PitDurableUi } from "./host.js";
import { hideFromModel, resolveHiddenTools } from "./loadout.js";
import { createCatalogSections, createGuidelinesSection, TOOLS_SECTION } from "./sections.js";
import { DurableFunctionStore } from "./state.js";
import { createDurableTypeScriptTool } from "./tool.js";

export type { PitDurableLog, PitDurableUi } from "./host.js";
export { PitDurableUnavailableError } from "./host.js";

export interface PitDurableOptions {
  /**
   * The working directory for programs, commands, and project functions. Default: the call's
   * execution environment's `cwd`, then the agent's, then the process's.
   */
  cwd?: string;
  /**
   * The agent directory for user functions and the user-wide `pit.json`. Default:
   * `PI_CODING_AGENT_DIR`, else `~/.pi/agent`, as on Pi.
   */
  agentDir?: string;
  /**
   * Whether to trust the project: load its `.pi/pit.json` and `.pi/functions`, and let programs
   * save project functions. Default `false`; set it only for repositories whose code you would
   * run anyway.
   */
  trustProject?: boolean;
  /**
   * Dialogs for `ui.*` and for confirming user-scope changes. Default: none, as on Pi without a
   * UI: `ui.*` throws and `context.get()` reports `hasUI: false`.
   */
  ui?: PitDurableUi;
  /** Receives warnings Pi would show as notifications, such as saved functions that failed to load. */
  log?: PitDurableLog;
  /**
   * Tools to stop offering to the model. `true` (default) hides pi-durable's coding tools: read,
   * write, edit, bash, powershell; Pit's `workspace` and `shell` globals do their work. An array
   * names the tools to hide instead. `false` hides none. `allowedTools` matches from `pit.json`
   * are always offered, and `typescript` and other orchestrators are never hidden.
   */
  hideTools?: boolean | readonly string[];
  /**
   * Prepares the images `workspace.viewImage` attaches: decodes, resizes, and converts them to fit
   * the model's limits, for example `await createNodePiImages()` from
   * `@earendil-works/pi-durable/images/pi-images/node`. Default: none; PNG, JPEG, GIF, and WebP images
   * within the byte limit attach as they are, and others fail, as with pi-durable's `read`.
   */
  images?: ImageProcessor;
  /**
   * Collapses the tool calls of finished runs to one line each after every run, so a follow-up
   * starts from a bounded context: each call's label, injected functions, outcome, size, and the
   * `session.inspectEntry` IDs of its originals. `keepRuns` (default 1) runs stay whole, counting
   * the one that just answered; `minTokens` (default 32,000) leaves conversations whose messages
   * stay within it verbatim. `false` turns it off.
   */
  collapse?: CollapseOption;
}

/**
 * Pit's `typescript` tool for hosts built on pi-durable: the tool, its usage guidelines, and the
 * user and project function catalogs as prompt sections. Session functions are conversation
 * entries, so they survive a reopened Harness and carry into forks.
 */
export function createPitDurableExtension(options: PitDurableOptions = {}): Extension {
  const agentDir = options.agentDir ?? NODE_HOST_PLATFORM.agentDir();
  const store = new DurableFunctionStore({
    agentDir,
    trustProject: options.trustProject ?? false,
  });
  const hidden = resolveHiddenTools({
    hideTools: options.hideTools,
    agentDir,
    cwd: options.cwd,
    trustProject: options.trustProject ?? false,
    log: options.log,
  });
  const cwdOf = (input: PromptInput) => conversationCwd(options.cwd, input.env, input.agent);
  const collapse = resolveCollapse(options.collapse);
  return {
    name: "pit",
    tools: [
      createDurableTypeScriptTool({
        store,
        functionExecutor: createCodemodeFunctionExecutor(),
        cwd: options.cwd,
        trustProject: options.trustProject ?? false,
        ui: options.ui,
        log: options.log,
        images: options.images,
      }),
    ],
    sections: [
      createGuidelinesSection({ collapse: collapse !== undefined }),
      TOOLS_SECTION,
      ...createCatalogSections(store, cwdOf),
      notesSection(),
    ],
    wraps: hidden.map(hideFromModel),
    tasks: [APPLY_STAGED_EDITS],
    hooks: [createApplyEditsHook(collapse)],
  };
}

/** The name hosts look up to load any package's pi-durable extension. */
export const createPiDurableExtension = createPitDurableExtension;
