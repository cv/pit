import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Fallback payback multiplier when a model has no configured pricing (Pit's legacy heuristic). */
export const DEFAULT_PAYBACK_MULTIPLIER = 15;
/** Default prompt-cache lifetime when observed without model metadata (5 minutes). */
export const DEFAULT_OBSERVED_CACHE_TTL_MS = 300_000;
/** Prior expected re-reads caused by a context cut before session-specific data exists. */
export const REREAD_PRIOR = 3;

export interface ModelCostConfig {
  input?: number | undefined;
  output?: number | undefined;
  cacheRead?: number | undefined;
  cacheWrite?: number | undefined;
}

/** Per-token USD prices derived from Pi's per-million `model.cost`. */
export interface TokenPrices {
  /** True when the model reports usable positive input or cache-read pricing. */
  readonly priced: boolean;
  readonly input: number;
  readonly output: number;
  readonly read: number;
  readonly write: number;
  /**
   * Extra requests required to pay back rewriting one token of cached context:
   * `(write - read) / read` when priced with positive cacheRead, else `null`.
   */
  readonly incrementalWriteReadRatio: number | null;
}

const perToken = (usdPerMillion: number | undefined): number =>
  typeof usdPerMillion === "number" && Number.isFinite(usdPerMillion) && usdPerMillion > 0
    ? usdPerMillion / 1_000_000
    : 0;

/**
 * Normalizes Pi's `model.cost` (USD per million tokens) into per-token prices.
 *
 * Handles two real-world `models.json` edge cases:
 * - Unpriced models where Pi zero-fills `{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }`
 *   (`priced: false`).
 * - Implicit-caching models with `cacheWrite: 0` and positive `input` (e.g. Gemini via OpenAI
 *   completions), where a cache miss pays `input` rather than `$0`.
 */
export function modelPrices(cost: ModelCostConfig | undefined): TokenPrices {
  const input = perToken(cost?.input);
  const output = perToken(cost?.output);
  const read = perToken(cost?.cacheRead) || input;
  const write = perToken(cost?.cacheWrite) || input;
  const priced = input > 0 || read > 0;
  const incrementalWriteReadRatio =
    priced && read > 0 && write >= read ? (write - read) / read : null;
  return { priced, input, output, read, write, incrementalWriteReadRatio };
}

/**
 * Requests required to pay back re-prefilling 1 token per 1 freed token on a warm cache.
 * Falls back to Pit's default multiplier when pricing is missing or unpriced.
 */
export function paybackMultiplier(cost: ModelCostConfig | undefined): number {
  const { incrementalWriteReadRatio } = modelPrices(cost);
  if (incrementalWriteReadRatio === null) return DEFAULT_PAYBACK_MULTIPLIER;
  return Math.max(1, Math.round(incrementalWriteReadRatio));
}

interface UsageLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function assistantUsage(
  entry: SessionEntry,
): { timestamp: number; usage: UsageLike; modelKey: string } | undefined {
  if (entry.type !== "message" || entry.message.role !== "assistant") return undefined;
  const msg = entry.message as {
    timestamp?: number;
    provider?: string;
    model?: string;
    usage?: Partial<UsageLike>;
  };
  const u = msg.usage;
  if (
    !u ||
    typeof u.input !== "number" ||
    typeof u.cacheRead !== "number" ||
    typeof u.cacheWrite !== "number"
  ) {
    return undefined;
  }
  const prefix = u.input + u.cacheRead + u.cacheWrite;
  if (prefix <= 0) return undefined;
  return {
    timestamp: typeof msg.timestamp === "number" ? msg.timestamp : 0,
    usage: {
      input: u.input,
      output: typeof u.output === "number" ? u.output : 0,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
    },
    modelKey: `${msg.provider ?? ""}/${msg.model ?? ""}`,
  };
}

/**
 * Observes whether the prompt cache is likely cold directly from branch usage telemetry,
 * even when a model omits `promptCache` TTL metadata in `models.json`.
 *
 * A provider that keeps cache warm across >TTL pauses (observed via `cacheRead >= prevPrefix / 2`)
 * is not prematurely treated as cold.
 */
export function observedCacheCold(
  branch: readonly SessionEntry[],
  options: { now?: number; ttlMs?: number; modelKey?: string } = {},
): {
  cold: boolean;
  providerKeepsPastTtl: boolean;
  idleMs: number | null;
  lastCacheHitRatio: number | null;
} {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_OBSERVED_CACHE_TTL_MS;
  let prevPrefix = 0;
  let prevRequestAt = 0;
  let lastToolEndAt = 0;
  let providerKeepsPastTtl = false;
  let lastCacheHitRatio: number | null = null;

  for (const entry of branch) {
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      prevPrefix = 0;
      prevRequestAt = 0;
      lastToolEndAt = 0;
      continue;
    }
    if (entry.type === "message" && entry.message.role === "toolResult") {
      const ts = (entry.message as { timestamp?: number }).timestamp ?? 0;
      if (prevRequestAt > 0 && ts > lastToolEndAt) lastToolEndAt = ts;
      continue;
    }
    const sample = assistantUsage(entry);
    if (!sample) continue;
    if (options.modelKey && sample.modelKey !== options.modelKey) continue;
    const prefix = sample.usage.input + sample.usage.cacheRead + sample.usage.cacheWrite;
    const pauseMs =
      prevRequestAt > 0 ? Math.max(lastToolEndAt, sample.timestamp) - prevRequestAt : 0;
    if (prevPrefix > 0 && pauseMs > ttlMs && sample.usage.cacheRead >= prevPrefix * 0.5) {
      providerKeepsPastTtl = true;
    }
    lastCacheHitRatio = prevPrefix > 0 ? sample.usage.cacheRead / prevPrefix : null;
    prevPrefix = prefix;
    prevRequestAt = sample.timestamp;
    lastToolEndAt = sample.timestamp;
  }

  if (prevRequestAt <= 0) {
    return { cold: false, providerKeepsPastTtl, idleMs: null, lastCacheHitRatio };
  }
  const idleMs = Math.max(0, Math.max(now, lastToolEndAt) - prevRequestAt);
  const cold = !providerKeepsPastTtl && idleMs > ttlMs;
  return { cold, providerKeepsPastTtl, idleMs, lastCacheHitRatio };
}

/**
 * Carry cost (USD): what the history accumulated after `afterTimestamp` has already cost on
 * subsequent requests in this branch segment. Used for ski-rental compaction/rewrite gating.
 */
export function carryUsd(
  branch: readonly SessionEntry[],
  prices: TokenPrices,
  afterTimestamp = -Infinity,
): number {
  if (!prices.priced) return 0;
  let basePrefix: number | null = null;
  let total = 0;
  for (const entry of branch) {
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      basePrefix = null;
      continue;
    }
    const sample = assistantUsage(entry);
    if (!sample || sample.timestamp <= afterTimestamp) continue;
    const prefix = sample.usage.input + sample.usage.cacheRead + sample.usage.cacheWrite;
    if (basePrefix === null) {
      basePrefix = prefix;
      continue;
    }
    const added = Math.max(0, prefix - basePrefix);
    const cacheMissed = sample.usage.cacheRead < basePrefix;
    total += added * (cacheMissed ? prices.write : prices.read);
  }
  return total;
}

export interface SessionRunStats {
  readonly requests: number;
  readonly medianOutputTokens: number;
  readonly medianToolResultTokens: number;
  readonly meanToolResultChars: number;
  readonly inspectEntryCalls: number;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** Measures this session's typical reply size, tool-result size, and post-elision recall count. */
export function sessionRunStats(branch: readonly SessionEntry[]): SessionRunStats {
  const outputs: number[] = [];
  const resultChars: number[] = [];
  let inspectEntryCalls = 0;

  for (const entry of branch) {
    if (entry.type !== "message") continue;
    if (entry.message.role === "assistant") {
      const sample = assistantUsage(entry);
      if (sample) outputs.push(sample.usage.output);
      const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];
      for (const block of blocks) {
        if (
          typeof block === "object" &&
          block !== null &&
          "type" in block &&
          block.type === "toolCall" &&
          "arguments" in block
        ) {
          const rawArgs = JSON.stringify(block.arguments ?? "");
          if (rawArgs.includes("inspectEntry")) inspectEntryCalls += 1;
        }
      }
    } else if (entry.message.role === "toolResult") {
      const content = entry.message.content;
      const chars = Array.isArray(content)
        ? content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0)
        : 0;
      resultChars.push(chars);
    }
  }

  const meanChars =
    resultChars.length > 0
      ? Math.ceil(resultChars.reduce((a, b) => a + b, 0) / resultChars.length)
      : 0;
  return {
    requests: outputs.length,
    medianOutputTokens: median(outputs),
    medianToolResultTokens: Math.ceil(median(resultChars) / 4),
    meanToolResultChars: meanChars,
    inspectEntryCalls,
  };
}

export interface EditEconomicsInput {
  readonly tokensFreed: number;
  readonly reprefillTokens: number;
  readonly expectedRemainingRequests: number;
  readonly cacheCold: boolean;
  readonly prices: TokenPrices;
  readonly summaryCostUsd?: number;
  readonly rereadCostUsd?: number;
  readonly carryUsd?: number | null;
}

export interface EditEconomicsDecision {
  readonly pays: boolean;
  readonly reason:
    | "nothing_freed"
    | "cold_cache_pays"
    | "pays"
    | "carry_below_cost"
    | "saving_below_cost"
    | "unpriced_token_heuristic";
  readonly breakevenRequests: number | null;
  readonly rewriteUsd: number | null;
  readonly costUsd: number | null;
  readonly savingUsd: number | null;
}

const roundUsd = (value: number): number => Math.round(value * 1e6) / 1e6;

/**
 * Decides whether a context edit (elide/summarize/compact) pays back in USD (when priced)
 * or token-breakeven turns (when unpriced).
 *
 * On a cold cache, rewriting the kept suffix costs `$0` extra and removing `tokensFreed`
 * saves immediate write cost (`tokensFreed * prices.write`) plus future reads.
 */
export function evaluateEditEconomics(input: EditEconomicsInput): EditEconomicsDecision {
  if (input.tokensFreed <= 0) {
    return {
      pays: false,
      reason: "nothing_freed",
      breakevenRequests: null,
      rewriteUsd: null,
      costUsd: null,
      savingUsd: null,
    };
  }

  const remaining = Math.max(0, input.expectedRemainingRequests);
  const { prices } = input;

  if (!prices.priced) {
    const ratio = DEFAULT_PAYBACK_MULTIPLIER;
    const breakeven = input.cacheCold
      ? 0
      : Math.ceil((ratio * input.reprefillTokens) / input.tokensFreed);
    return {
      pays: input.cacheCold || remaining >= breakeven,
      reason: input.cacheCold ? "cold_cache_pays" : "unpriced_token_heuristic",
      breakevenRequests: breakeven,
      rewriteUsd: null,
      costUsd: null,
      savingUsd: null,
    };
  }

  const rewriteUsd = input.cacheCold
    ? 0
    : input.reprefillTokens * Math.max(0, prices.write - prices.read);
  const extraUsd = (input.summaryCostUsd ?? 0) + (input.rereadCostUsd ?? 0);
  const costUsd = rewriteUsd + extraUsd;
  const savingUsd = input.cacheCold
    ? input.tokensFreed * (prices.write + prices.read * Math.max(0, remaining - 1))
    : input.tokensFreed * prices.read * remaining;

  const perRequestSaving = input.tokensFreed * prices.read;
  const breakevenRequests =
    input.cacheCold && extraUsd <= input.tokensFreed * prices.write
      ? 0
      : perRequestSaving > 0
        ? Math.ceil(costUsd / perRequestSaving)
        : null;

  if (input.carryUsd !== undefined && input.carryUsd !== null && input.carryUsd < costUsd) {
    return {
      pays: false,
      reason: "carry_below_cost",
      breakevenRequests,
      rewriteUsd: roundUsd(rewriteUsd),
      costUsd: roundUsd(costUsd),
      savingUsd: roundUsd(savingUsd),
    };
  }

  if (savingUsd < costUsd) {
    return {
      pays: false,
      reason: "saving_below_cost",
      breakevenRequests,
      rewriteUsd: roundUsd(rewriteUsd),
      costUsd: roundUsd(costUsd),
      savingUsd: roundUsd(savingUsd),
    };
  }

  return {
    pays: true,
    reason: input.cacheCold ? "cold_cache_pays" : "pays",
    breakevenRequests,
    rewriteUsd: roundUsd(rewriteUsd),
    costUsd: roundUsd(costUsd),
    savingUsd: roundUsd(savingUsd),
  };
}
