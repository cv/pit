import { reduceLogWithModel } from "../../context/log-reducer.js";
import {
  boundedIntegerValue as boundedInteger,
  recordValue as object,
  stringValue as string,
} from "../../shared/argument-values.js";
import type { PiControlServices } from "./services.js";

type CompleteUsage = NonNullable<
  Awaited<ReturnType<PiControlServices["ctx"]["modelRegistry"]["complete"]>>["usage"]
>;

export interface ReducerUsageRecord {
  kind: "reducer";
  provider: string;
  model: string;
  usage: CompleteUsage;
}

function parseReduceOptions(args: unknown[], ctx: PiControlServices["ctx"]) {
  const body = string(args[0], "text");
  const opts = args[1] === undefined ? {} : object(args[1], "options");
  const command = opts.command === undefined ? "log" : string(opts.command, "options.command");
  const isError = opts.isError ?? true;
  if (typeof isError !== "boolean") throw new Error("options.isError must be a boolean");

  let targetModel = ctx.model;
  if (opts.model !== undefined) {
    const modelObj = object(opts.model, "options.model");
    const provider = string(modelObj.provider, "options.model.provider");
    const id = string(modelObj.id, "options.model.id");
    targetModel = ctx.modelRegistry.find(provider, id);
    if (!targetModel) throw new Error(`Model "${provider}/${id}" is unavailable`);
  }
  if (!targetModel) throw new Error("No active model is configured for models.reduceLog");

  const optInt = (
    key: "minBytes" | "maxChars" | "maxTokens",
    limits: { minimum: number; maximum: number; fallback: number },
  ) =>
    opts[key] === undefined ? {} : { [key]: boundedInteger(opts[key], `options.${key}`, limits) };

  return {
    body,
    command,
    isError,
    targetModel,
    bounds: {
      ...optInt("minBytes", { minimum: 0, maximum: 1_000_000, fallback: 4_096 }),
      ...optInt("maxChars", { minimum: 100, maximum: 2_000_000, fallback: 600_000 }),
      ...optInt("maxTokens", { minimum: 256, maximum: 64_000, fallback: 16_000 }),
    },
  };
}

/** Runs `models.reduceLog(text, options?)` through Pi's model registry with usage tracking. */
export async function runReduceLogRequest(
  services: {
    ctx: PiControlServices["ctx"];
    slot: <T>(task: () => Promise<T>) => Promise<T>;
    onUsage?: (record: ReducerUsageRecord) => void;
  },
  args: unknown[],
  signal: AbortSignal,
) {
  const { body, command, isError, targetModel, bounds } = parseReduceOptions(args, services.ctx);
  const reduced = await reduceLogWithModel({
    body,
    command,
    isError,
    signal,
    ...bounds,
    complete: ({ systemPrompt, userPrompt, maxTokens }) =>
      services.slot(async () => {
        const res = await services.ctx.modelRegistry.complete(
          targetModel,
          {
            systemPrompt,
            messages: [
              {
                role: "user",
                content: [{ type: "text", text: userPrompt }],
                timestamp: Date.now(),
              },
            ],
          },
          {
            maxTokens,
            signal,
            cacheRetention: "none",
          },
        );
        if (res.usage) {
          services.onUsage?.({
            kind: "reducer",
            provider: targetModel.provider,
            model: targetModel.id,
            usage: res.usage,
          });
        }
        const text = res.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        return {
          stopReason: res.stopReason,
          ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
          text,
          ...(res.usage
            ? {
                usage: {
                  input: res.usage.input,
                  output: res.usage.output,
                  totalTokens: res.usage.totalTokens,
                  costTotal: res.usage.cost.total,
                },
              }
            : {}),
        };
      }),
  });

  return {
    verified: reduced.verified,
    text: reduced.text,
    sourceSha256: reduced.sourceSha256,
    sourceBytes: reduced.sourceBytes,
    reducedBytes: reduced.reducedBytes,
    ...(reduced.fallbackReason ? { fallbackReason: reduced.fallbackReason } : {}),
    attempts: reduced.attempts,
    latencyMs: reduced.latencyMs,
    ...(reduced.receipt
      ? {
          evidence: reduced.receipt.evidence.map(({ kind, line, quote }) => ({
            kind,
            line,
            quote,
          })),
        }
      : {}),
    ...(reduced.usage ? { usage: reduced.usage } : {}),
  };
}
