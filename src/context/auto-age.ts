import type { SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";

import type { CacheState } from "./cache-state.js";
import { formatTokens } from "./planning.js";
import { type ContextItem, type ContextView, ELIDED_PREFIX } from "./view.js";

/** Minimum UTF-8 byte size for a tool result to become eligible for automatic aging. */
export const AUTO_AGE_THRESHOLD_BYTES = 10 * 1024;
/** Number of assistant requests that must have already seen a result before it auto-ages. */
export const AUTO_AGE_FULL_SENDS = 2;
/** Total head+tail preview budget kept inside an auto-aged stub. */
export const AUTO_AGE_EXCERPT_CHARS = 800;

const EVIDENCE_RECEIPT_MARKER = "pit_evidence_receipt_v1";

export interface AutoAgePlan {
  readonly drafts: SessionBoundaryDraft[];
  readonly agedIds: string[];
  readonly tokensFreed: number;
  readonly skippedReason?: "warm_cache_mid_run";
}

function itemRawText(item: ContextItem): string {
  const message = item.messages[0];
  if (!message || message.role !== "toolResult") return "";
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function autoAgedStub(item: ContextItem, text: string): string {
  const half = Math.floor(AUTO_AGE_EXCERPT_CHARS / 2);
  const head = text.slice(0, half).trimEnd();
  const tail = text.slice(-half).trimStart();
  const bytes = Buffer.byteLength(text, "utf8");
  return [
    `${ELIDED_PREFIX} (auto-aged) · ~${formatTokens(item.tokens)} tokens · ${bytes} bytes · original: session.inspectEntry("${item.id}")]`,
    head,
    "… [auto-aged middle omitted; call session.inspectEntry for exact bytes] …",
    tail,
  ].join("\n");
}

/**
 * Counts how many assistant turns appear strictly after each entry on the active branch.
 * That measures how many provider requests have already carried the tool result in full.
 */
function sendsSinceEntry(branch: readonly SessionEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  let assistantAfter = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry) continue;
    counts.set(entry.id, assistantAfter);
    if (entry.type === "message" && entry.message.role === "assistant") {
      assistantAfter += 1;
    }
  }
  return counts;
}

/**
 * Plans automatic aging of large, unedited tool results into compact head+tail stubs that point
 * to `session.inspectEntry(id)`.
 *
 * Unlike ObservationPack's unconditional projection rewrite, this only fires at `run_end` or when
 * the prompt cache is already `cold`, so it never busts a warm prompt cache mid-run.
 */
export function planAutoAgedResults(
  view: ContextView,
  branch: readonly SessionEntry[],
  options: {
    readonly boundary: "turn_end" | "run_end";
    readonly cache: Pick<CacheState, "state">;
    readonly thresholdBytes?: number;
    readonly fullSends?: number;
    readonly protectedIds?: ReadonlySet<string>;
  },
): AutoAgePlan {
  const allowed = options.boundary === "run_end" || options.cache.state === "cold";
  if (!allowed) {
    return { drafts: [], agedIds: [], tokensFreed: 0, skippedReason: "warm_cache_mid_run" };
  }

  const thresholdBytes = options.thresholdBytes ?? AUTO_AGE_THRESHOLD_BYTES;
  const fullSends = options.fullSends ?? AUTO_AGE_FULL_SENDS;
  const sends = sendsSinceEntry(branch);

  const drafts: SessionBoundaryDraft[] = [];
  const agedIds: string[] = [];
  let tokensFreed = 0;

  for (const item of view.items) {
    if (item.role !== "toolResult" || item.state !== "original" || item.protectedReason) continue;
    if (options.protectedIds?.has(item.id)) continue;
    const msg = item.messages[0];
    if (!msg || msg.role !== "toolResult" || msg.isError) continue;
    if ((sends.get(item.id) ?? 0) < fullSends) continue;

    const text = itemRawText(item);
    if (text.includes(EVIDENCE_RECEIPT_MARKER)) continue;
    if (Buffer.byteLength(text, "utf8") <= thresholdBytes) continue;

    const stub = autoAgedStub(item, text);
    const stubTokens = Math.ceil(stub.length / 4);
    if (stubTokens >= item.tokens) continue;

    drafts.push({
      type: "context_edit",
      targetId: item.id,
      replacement: { content: [{ type: "text", text: stub }] },
    });
    agedIds.push(item.id);
    tokensFreed += item.tokens - stubTokens;
  }

  return { drafts, agedIds, tokensFreed };
}

export { spillArchivePath, writeSpillArchive } from "../shared/spill-archive.js";
