import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/**
 * Whether the provider likely still holds the conversation's prompt cache. An edit to an earlier
 * entry while it is warm rewrites the cache; once it has expired, the next request rewrites the
 * conversation anyway, so the edit costs nothing extra.
 */
export interface CacheState {
  /** `unknown` when the model has no prompt-cache lifetime for the retention tier Pi requests. */
  state: "warm" | "cold" | "unknown";
  /** Seconds since a request or Pi's cache warmer last read or wrote the cache; null if none has. */
  idleSeconds: number | null;
  /** The model's prompt-cache lifetime for that retention tier, from its `promptCache`. */
  ttlSeconds: number | null;
  /** What last refreshed the cache: a model request or a `cache_warm` refresh from Pi. */
  refreshedBy: "request" | "warming" | null;
}

interface CacheModel {
  provider: string;
  id: string;
  promptCache?: { short?: number | undefined; long?: number | undefined };
}

/** The lifetime Pi's cache warmer uses: the `long` tier with `PI_CACHE_RETENTION=long`, else `short`. */
function promptCacheTtlSeconds(
  model: CacheModel | undefined,
  env: Record<string, string | undefined> = process.env,
): number | undefined {
  return model?.promptCache?.[env.PI_CACHE_RETENTION === "long" ? "long" : "short"];
}

/**
 * The cache state of the active branch: idle time since its newest cache refresh, against the
 * model's lifetime. A compaction, branch summary, or request by another model leaves nothing of
 * this conversation cached for the current model.
 */
export function cacheState(
  branch: readonly SessionEntry[],
  model: CacheModel | undefined,
  now: number = Date.now(),
  env: Record<string, string | undefined> = process.env,
): CacheState {
  const ttlSeconds = promptCacheTtlSeconds(model, env) ?? null;
  let refreshedAt: number | undefined;
  let refreshedBy: CacheState["refreshedBy"] = null;
  const segment: SessionEntry[] = [];
  for (const entry of [...branch].reverse()) {
    if (entry.type === "compaction" || entry.type === "branch_summary") break;
    segment.push(entry);
  }
  const acceptedModels = acceptedModelKeys(segment, model);
  for (const entry of segment) {
    const touch = cacheTouch(entry);
    if (!touch) continue;
    if (!acceptedModels.has(touch.model)) break;
    ({ at: refreshedAt, by: refreshedBy } = touch);
    break;
  }
  const idleSeconds =
    refreshedAt === undefined || !Number.isFinite(refreshedAt)
      ? null
      : Math.max(0, Math.round((now - refreshedAt) / 1000));
  return {
    state:
      ttlSeconds === null
        ? "unknown"
        : idleSeconds !== null && idleSeconds < ttlSeconds
          ? "warm"
          : "cold",
    idleSeconds,
    ttlSeconds,
    refreshedBy: idleSeconds === null ? null : refreshedBy,
  };
}

/**
 * Model keys that belong to `model` on the current branch segment: its configured ID plus any
 * served `responseModel` recorded by its assistant messages (e.g. Copilot `claude-opus-5.5`
 * served as `claude-opus-5-5`, which Pi 1.10+ records on `cache_warm` usage entries).
 */
function acceptedModelKeys(
  segment: readonly SessionEntry[],
  model: CacheModel | undefined,
): Set<string> {
  const keys = new Set<string>();
  if (!model) return keys;
  keys.add(`${model.provider}/${model.id}`);
  for (const entry of segment) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const message = entry.message as {
      provider: string;
      model: string;
      responseModel?: string;
    };
    if (
      message.provider === model.provider &&
      message.model === model.id &&
      typeof message.responseModel === "string" &&
      message.responseModel
    ) {
      keys.add(`${model.provider}/${message.responseModel}`);
    }
  }
  return keys;
}

/** When and by which model an entry last read or wrote the prompt cache. */
function cacheTouch(
  entry: SessionEntry,
): { at: number; by: "request" | "warming"; model: string } | undefined {
  if (entry.type === "usage" && entry.kind === "cache_warm") {
    return {
      at: Date.parse(entry.timestamp),
      by: "warming",
      model: `${entry.provider}/${entry.model}`,
    };
  }
  if (entry.type !== "message" || entry.message.role !== "assistant") return undefined;
  const { usage, timestamp, provider, model } = entry.message;
  // A request that failed before reaching the provider recorded no prompt tokens.
  if (usage.input + usage.cacheRead + usage.cacheWrite === 0) return undefined;
  // The cache is read when the request starts, which the message timestamp records.
  return { at: timestamp, by: "request", model: `${provider}/${model}` };
}
