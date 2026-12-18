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
  return incrementalWriteReadRatio === null
    ? DEFAULT_PAYBACK_MULTIPLIER
    : Math.max(1, Math.round(incrementalWriteReadRatio));
}

interface UsageSample {
  readonly timestamp: number;
  readonly prefix: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly modelKey: string;
}

function assistantUsage(entry: SessionEntry): UsageSample | undefined {
  if (entry.type !== "message" || entry.message.role !== "assistant") return undefined;
  const msg = entry.message as {
    timestamp?: number;
    provider?: string;
    model?: string;
    usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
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
    timestamp: msg.timestamp as number,
    prefix,
    output: u.output as number,
    cacheRead: u.cacheRead,
    modelKey: `${msg.provider}/${msg.model}`,
  };
}

interface CacheTracker {
  prevPrefix: number;
  prevRequestAt: number;
  lastToolEndAt: number;
  providerKeepsPastTtl: boolean;
  lastCacheHitRatio: number | null;
}

function stepCacheTracker(
  tracker: CacheTracker,
  entry: SessionEntry,
  ttlMs: number,
  modelKey?: string,
): void {
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    tracker.prevPrefix = 0;
    tracker.prevRequestAt = 0;
    tracker.lastToolEndAt = 0;
    return;
  }
  if (entry.type === "message" && entry.message.role === "toolResult") {
    const ts = entry.message.timestamp;
    if (tracker.prevRequestAt > 0 && ts > tracker.lastToolEndAt) tracker.lastToolEndAt = ts;
    return;
  }
  const sample = assistantUsage(entry);
  if (!sample || (modelKey && sample.modelKey !== modelKey)) return;
  const pauseMs =
    tracker.prevRequestAt > 0
      ? Math.max(tracker.lastToolEndAt, sample.timestamp) - tracker.prevRequestAt
      : 0;
  if (tracker.prevPrefix > 0 && pauseMs > ttlMs && sample.cacheRead >= tracker.prevPrefix * 0.5) {
    tracker.providerKeepsPastTtl = true;
  }
  tracker.lastCacheHitRatio = tracker.prevPrefix > 0 ? sample.cacheRead / tracker.prevPrefix : null;
  tracker.prevPrefix = sample.prefix;
  tracker.prevRequestAt = sample.timestamp;
  tracker.lastToolEndAt = sample.timestamp;
}

/**
 * Observes whether the prompt cache is likely cold directly from branch usage telemetry,
 * even when a model omits `promptCache` TTL metadata in `models.json`.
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
  const tracker: CacheTracker = {
    prevPrefix: 0,
    prevRequestAt: 0,
    lastToolEndAt: 0,
    providerKeepsPastTtl: false,
    lastCacheHitRatio: null,
  };
  for (const entry of branch) stepCacheTracker(tracker, entry, ttlMs, options.modelKey);

  if (tracker.prevRequestAt <= 0) {
    return {
      cold: false,
      providerKeepsPastTtl: tracker.providerKeepsPastTtl,
      idleMs: null,
      lastCacheHitRatio: tracker.lastCacheHitRatio,
    };
  }
  const idleMs = Math.max(0, Math.max(now, tracker.lastToolEndAt) - tracker.prevRequestAt);
  return {
    cold: !tracker.providerKeepsPastTtl && idleMs > ttlMs,
    providerKeepsPastTtl: tracker.providerKeepsPastTtl,
    idleMs,
    lastCacheHitRatio: tracker.lastCacheHitRatio,
  };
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
    if (basePrefix === null) {
      basePrefix = sample.prefix;
      continue;
    }
    const added = Math.max(0, sample.prefix - basePrefix);
    total += added * (sample.cacheRead < basePrefix ? prices.write : prices.read);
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
  return sorted[Math.floor(sorted.length / 2)] as number;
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
      if (sample) outputs.push(sample.output);
      for (const block of entry.message.content) {
        if (block.type === "toolCall" && JSON.stringify(block.arguments).includes("inspectEntry")) {
          inspectEntryCalls += 1;
        }
      }
    } else if (entry.message.role === "toolResult") {
      const chars = entry.message.content.reduce(
        (sum, block) => sum + (block.type === "text" ? block.text.length : 0),
        0,
      );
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
    const breakeven = input.cacheCold
      ? 0
      : Math.ceil((DEFAULT_PAYBACK_MULTIPLIER * input.reprefillTokens) / input.tokensFreed);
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
  const breakevenRequests =
    input.cacheCold && extraUsd <= input.tokensFreed * prices.write
      ? 0
      : Math.ceil(costUsd / (input.tokensFreed * prices.read));

  const base = {
    breakevenRequests,
    rewriteUsd: roundUsd(rewriteUsd),
    costUsd: roundUsd(costUsd),
    savingUsd: roundUsd(savingUsd),
  };

  if (input.carryUsd != null && input.carryUsd < costUsd) {
    return { pays: false, reason: "carry_below_cost", ...base };
  }
  if (savingUsd < costUsd) {
    return { pays: false, reason: "saving_below_cost", ...base };
  }
  return { pays: true, reason: input.cacheCold ? "cold_cache_pays" : "pays", ...base };
}
