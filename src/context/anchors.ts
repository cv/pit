import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import {
  type ModelCostConfig,
  modelPrices,
  type SessionRunStats,
  sessionRunStats,
  type TokenPrices,
} from "./economics.js";
import type { AssistantMessage, ContextItem, ContextView } from "./view.js";

export interface PlanAnchor {
  readonly id: string;
  readonly thinkingChars: number;
  readonly toolCallIds: readonly string[];
}

function thinkingCharsOf(message: AssistantMessage): number {
  let total = 0;
  for (const block of message.content) {
    if (block.type === "thinking" && typeof block.thinking === "string") {
      total += block.thinking.length;
    }
  }
  return total;
}

/**
 * Locates the active plan anchor: the assistant tool-calling turn with the largest thinking
 * footprint after the most recent user message. Dropping this turn during summarization or
 * compaction causes frontier reasoning models to re-plan on every subsequent request.
 */
export function findPlanAnchor(view: ContextView): PlanAnchor | undefined {
  let afterUserIndex = -1;
  for (let i = view.items.length - 1; i >= 0; i--) {
    if (view.items[i]?.role === "user") {
      afterUserIndex = i;
      break;
    }
  }

  let best: { item: ContextItem; thinkingChars: number } | undefined;
  for (let i = afterUserIndex + 1; i < view.items.length; i++) {
    const item = view.items[i];
    if (!item || item.role !== "assistant" || item.toolCallIds.length === 0) continue;
    const chars = thinkingCharsOf(item.messages[0] as AssistantMessage);
    if (chars > 0 && (!best || chars >= best.thinkingChars)) {
      best = { item, thinkingChars: chars };
    }
  }

  if (!best) return undefined;
  return {
    id: best.item.id,
    thinkingChars: best.thinkingChars,
    toolCallIds: best.item.toolCallIds,
  };
}

export interface CheckRecord {
  readonly entryId: string;
  readonly toolName: string;
  readonly key: string;
  readonly failed: boolean;
  readonly excerpt: string;
}

const SHELL_CHECK_RE =
  /(?:^|[;&|()\s])(npm\s+(?:test|run\s+(?:check|lint|build|typecheck|coverage))|vitest|pytest|cargo\s+(?:test|check|build)|go\s+test|tsc\b|oxlint\b)/i;
const TS_CHECK_RE =
  /\b(npm\.(?:test|run)|delivery\.validate|tests\.runTargeted)\s*\(|npm\s*:\s*\{[^}]*\b(test|run)\b/;

function normalizeCheckKey(toolName: string, args: unknown): string | undefined {
  const record = args as Record<string, unknown> | null;
  if (typeof record?.command === "string") {
    const match = SHELL_CHECK_RE.exec(record.command);
    return match
      ? `${toolName}:${(match[1] as string).replace(/\s+/g, " ").toLowerCase()}`
      : undefined;
  }
  if (typeof record?.code === "string") {
    const match = TS_CHECK_RE.exec(record.code);
    const hit = match?.[1] ?? (match?.[2] ? `npm.${match[2]}` : undefined);
    return hit ? `${toolName}:${hit.toLowerCase()}` : undefined;
  }
  return undefined;
}

function resultExcerpt(entry: Extract<SessionEntry, { type: "message" }>, maxChars = 600): string {
  const content = (entry.message as { content: Array<{ type: string; text?: string }> }).content;
  const text = content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  if (text.length <= maxChars) return text;
  const half = Math.floor((maxChars - 24) / 2);
  return `${text.slice(0, half)}\n[... omitted ...]\n${text.slice(-half)}`;
}

/**
 * Tracks open failing checks (cleared only by a later unambiguous passing run of the same key)
 * and the newest passing check per key, so compaction preserves real test/build state verbatim.
 */
export function extractFailureLedger(branch: readonly SessionEntry[]): {
  openFailures: CheckRecord[];
  recentPasses: CheckRecord[];
} {
  const callKeys = new Map<string, { toolName: string; key: string }>();
  const openFailures = new Map<string, CheckRecord>();
  const recentPasses = new Map<string, CheckRecord>();

  for (const entry of branch) {
    if (entry.type !== "message") continue;
    if (entry.message.role === "assistant") {
      for (const block of entry.message.content) {
        if (block.type !== "toolCall") continue;
        const key = normalizeCheckKey(block.name, block.arguments);
        if (key) callKeys.set(block.id, { toolName: block.name, key });
      }
    } else if (entry.message.role === "toolResult") {
      const info = callKeys.get(entry.message.toolCallId);
      if (!info) continue;
      const failed = entry.message.isError === true;
      const record: CheckRecord = {
        entryId: entry.id,
        toolName: info.toolName,
        key: info.key,
        failed,
        excerpt: resultExcerpt(entry),
      };
      if (failed) {
        openFailures.set(info.key, record);
      } else {
        openFailures.delete(info.key);
        recentPasses.set(info.key, record);
      }
    }
  }

  return {
    openFailures: [...openFailures.values()],
    recentPasses: [...recentPasses.values()],
  };
}

/**
 * Priced verbatim file keep threshold (SoL-Pi v2 closed-form formula):
 * keeping an edited file verbatim of `F` tokens costs `(1 - p) * F * (write + read * remaining)`
 * in expected wasted context, whereas keeping only a pointer costs `p * requestUsd` when needed.
 * Returns the largest character size `F * 4` worth copying verbatim into a compaction summary.
 */
export function fileKeepMaxChars(input: {
  readonly retouchProbability: number;
  readonly remainingRequests: number;
  readonly keptTokens: number;
  readonly stats: SessionRunStats;
  readonly prices: TokenPrices;
}): number {
  const p = Math.min(1, Math.max(0, input.retouchProbability));
  if (p >= 1) return Number.POSITIVE_INFINITY;
  if (p <= 0 || !input.prices.priced) return 0;

  const requestUsd =
    input.keptTokens * input.prices.read + input.stats.medianOutputTokens * input.prices.output;
  const perTokenCarryUsd =
    (1 - p) * (input.prices.write + input.prices.read * Math.max(0, input.remainingRequests));
  return Math.floor((4 * p * requestUsd) / perTokenCarryUsd);
}

/**
 * Builds structured preservation instructions for `session.compact()` combining plan anchor,
 * verbatim open failures, recent passing checks, and priced file-keep guidance.
 */
export function buildCompactionPreservation(input: {
  readonly view: ContextView;
  readonly branch: readonly SessionEntry[];
  readonly modelCost: ModelCostConfig | undefined;
  readonly remainingRequests?: number;
  readonly retouchProbability?: number;
}): {
  readonly planAnchor: PlanAnchor | undefined;
  readonly openFailures: readonly CheckRecord[];
  readonly recentPasses: readonly CheckRecord[];
  readonly fileKeepMaxChars: number;
  readonly instructions: string;
} {
  const planAnchor = findPlanAnchor(input.view);
  const { openFailures, recentPasses } = extractFailureLedger(input.branch);
  const stats = sessionRunStats(input.branch);
  const prices = modelPrices(input.modelCost);
  const maxChars = fileKeepMaxChars({
    retouchProbability: input.retouchProbability ?? 0.35,
    remainingRequests: input.remainingRequests ?? 10,
    keptTokens: Math.max(4_000, Math.floor(input.view.tokens * 0.25)),
    stats,
    prices,
  });

  const sections: string[] = [];
  if (planAnchor) {
    sections.push(
      `Preserve the active plan from entry ${planAnchor.id} (${planAnchor.thinkingChars} reasoning chars) intact.`,
    );
  }
  if (openFailures.length > 0) {
    sections.push(
      "Preserve these unresolved failures verbatim:\n" +
        openFailures.map((f) => `- [${f.key} @ ${f.entryId}]: ${f.excerpt}`).join("\n"),
    );
  }
  if (recentPasses.length > 0) {
    sections.push(
      "Newest passing checks:\n" +
        recentPasses.map((p) => `- [${p.key} @ ${p.entryId}]`).join("\n"),
    );
  }
  if (maxChars > 0 && Number.isFinite(maxChars)) {
    sections.push(
      `Edited files up to ${maxChars} chars may be kept verbatim; larger files should be referenced by path only.`,
    );
  } else {
    sections.push("Reference edited files by path only rather than reproducing source inline.");
  }

  return {
    planAnchor,
    openFailures,
    recentPasses,
    fileKeepMaxChars: maxChars,
    instructions: sections.join("\n\n"),
  };
}
