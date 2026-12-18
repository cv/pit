import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REDUCER_RECEIPT_SCHEMA, sha256 } from "../../src/context/log-reducer.js";
import { createDurableRuntimeHandler } from "../../src/durable/handlers.js";
import { RecoverableCallStore } from "../../src/execution/completed-calls.js";
import { parseProcessResult } from "../../src/process/results.js";
import {
  cleanupHarness,
  context,
  run,
  sessionStart,
  sessionTree,
  setConfiguredModels,
  setupHarness,
  value,
} from "../support/extension-fixture.js";

const pricedModel = {
  provider: "nvidia-internal",
  id: "openai/openai/gpt-6-astra",
  name: "GPT-6 Astra",
  api: "openai-responses",
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 1_050_000,
  maxTokens: 128_000,
  cost: { input: 7.34, output: 36.7, cacheRead: 0.73, cacheWrite: 7.34 },
  promptCache: { short: 270 },
  available: true,
};

beforeEach(async () => {
  await setupHarness();
  setConfiguredModels([pricedModel]);
});

afterEach(cleanupHarness);

describe("session.economics global", () => {
  it("reports model-priced payback, planAnchor, open failures, and fileKeepMaxChars through the typescript tool", async () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "Fix parser", timestamp: 1_000 });
    const anchorId = manager.appendMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Step 1: diagnose parser failure. ".repeat(30) },
        {
          type: "toolCall",
          id: "call_12345__thought__AY89base64blob",
          name: "bash",
          arguments: { command: "npm test" },
        },
      ],
      api: "openai-responses",
      provider: pricedModel.provider,
      model: pricedModel.id,
      usage: {
        input: 10_000,
        output: 400,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 10_400,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2_000,
    });
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "call_12345__thought__AY89base64blob",
      toolName: "bash",
      content: [{ type: "text", text: "FAIL test/parser.test.ts" }],
      isError: true,
      timestamp: 3_000,
    });
    manager.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "c2",
          name: "bash",
          arguments: { command: "echo ok | tsc --noEmit" },
        },
      ],
      api: "openai-responses",
      provider: pricedModel.provider,
      model: pricedModel.id,
      usage: {
        input: 2_000,
        output: 200,
        cacheRead: 10_000,
        cacheWrite: 0,
        totalTokens: 12_200,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 4_000,
    });
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "c2",
      toolName: "bash",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 5_000,
    });

    const ctx = context({
      sessionManager: manager,
      model: pricedModel,
      getContextUsage: () => ({ tokens: 25_000, contextWindow: 1_050_000, percent: 2.4 }),
    });
    const result = await value(
      "async ({ session: { economics } }) => economics({ remainingRequests: 12, retouchProbability: 0.4 })",
      ctx,
    );
    expect(result).toMatchObject({
      model: `${pricedModel.provider}/${pricedModel.id}`,
      cacheMode: "prefix",
      priced: true,
      paybackMultiplier: 9,
      planAnchor: { id: anchorId, toolCallIds: ["call_12345"] },
      openFailures: [expect.objectContaining({ key: "bash:npm test" })],
      recentPasses: [expect.objectContaining({ key: "bash:tsc" })],
    });
    expect(result.fileKeepMaxChars).toBeGreaterThan(0);

    // Unbounded fileKeepMaxChars serializes as null, and invalid retouchProbability rejects.
    const unbounded = await value(
      "async ({ session: { economics } }) => economics({ retouchProbability: 1 })",
      ctx,
    );
    expect(unbounded.fileKeepMaxChars).toBeNull();

    await expect(
      run("async ({ session: { economics } }) => economics({ retouchProbability: 1.5 })", ctx),
    ).rejects.toThrow("options.retouchProbability");

    // Works cleanly without an active model configured.
    const unmodeled = await value(
      "async ({ session: { economics } }) => economics()",
      context({ sessionManager: manager, model: undefined }),
    );
    expect(unmodeled).toMatchObject({ model: null, priced: false, paybackMultiplier: 15 });
  });
});

describe("models.reduceLog global", () => {
  const noisyLog = `${"ok line\n".repeat(120)}FAIL test/a.test.ts\nAssertionError: expected 1 to be 2\n`;

  it("verifies verbatim quotes, tracks model usage, and supports explicit options.model", async () => {
    const hash = sha256(noisyLog);
    const complete = vi.fn().mockResolvedValue({
      stopReason: "stop",
      content: [
        {
          type: "text",
          text: JSON.stringify({
            schema: REDUCER_RECEIPT_SCHEMA,
            source_sha256: hash,
            status: "failure",
            uncertain: false,
            evidence: [{ kind: "failure", quote: "AssertionError: expected 1 to be 2" }],
          }),
        },
      ],
      usage: {
        input: 500,
        output: 80,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 580,
        cost: { input: 0.003, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.005 },
      },
    });
    const baseCtx = context({ model: pricedModel });
    const ctx = {
      ...baseCtx,
      modelRegistry: { ...baseCtx.modelRegistry, complete },
    };

    const result = await run(
      `async ({ models: { reduceLog } }) => reduceLog(${JSON.stringify(noisyLog)}, {
        command: "npm test",
        isError: true,
        model: { provider: "${pricedModel.provider}", id: "${pricedModel.id}" },
        minBytes: 100,
        maxChars: 50_000,
        maxTokens: 4_000,
      })`,
      ctx,
    );

    expect(result.details.value).toMatchObject({
      verified: true,
      attempts: 1,
      evidence: [{ kind: "failure", line: 122, quote: "AssertionError: expected 1 to be 2" }],
      usage: { input: 500, output: 80, totalTokens: 580, costTotal: 0.005 },
    });
    expect(result.usage?.totalTokens).toBe(580);
  });

  it("validates options and rejects unavailable or unconfigured models", async () => {
    const baseCtx = context({ model: pricedModel });
    const ctx = {
      ...baseCtx,
      modelRegistry: {
        ...baseCtx.modelRegistry,
        complete: vi.fn().mockResolvedValue({
          stopReason: "length",
          errorMessage: "truncated",
          content: [],
        }),
      },
    };

    const fallback = await value(
      `async ({ models: { reduceLog } }) => reduceLog(${JSON.stringify(noisyLog)}, { minBytes: 10 })`,
      ctx,
    );
    expect(fallback).toMatchObject({ verified: false, fallbackReason: "stop-reason:length" });

    await expect(
      run('async ({ models: { reduceLog } }) => reduceLog("x", { isError: "yes" as any })', ctx),
    ).rejects.toThrow("options.isError");

    await expect(
      run(
        'async ({ models: { reduceLog } }) => reduceLog("x", { model: { provider: "nope", id: "missing" } })',
        ctx,
      ),
    ).rejects.toThrow('Model "nope/missing" is unavailable');

    await expect(
      run('async ({ models: { reduceLog } }) => reduceLog("x")', context({ model: undefined })),
    ).rejects.toThrow("No active model is configured");
  });
});

describe("shell yieldAfterMs & runtime.jobs globals", () => {
  it("yields slow commands, lists jobs, delivers completion notices on the next tool result, and restores on session events", async () => {
    const ctx = context();
    await sessionStart({}, ctx);
    sessionTree({}, ctx);

    const fast = await value(
      `async ({ shell: { execFile } }) => execFile(${JSON.stringify(process.execPath)}, ["-e", "console.log('fast')"], { yieldAfterMs: 2000 })`,
      ctx,
    );
    expect(fast).toMatchObject({ code: 0, stdout: "fast\n" });
    expect(fast.yielded).toBeUndefined();

    await expect(
      run(
        `async ({ shell: { execFile } }) => execFile(${JSON.stringify(process.execPath)}, ["-e", "process.exit(3)"], { yieldAfterMs: 2000, raise: true })`,
        ctx,
      ),
    ).rejects.toThrow("Command failed with exit code 3");

    const yielded = await value(
      `async ({ shell: { execFile } }) => execFile(${JSON.stringify(process.execPath)}, ["-e", "console.log('start'); setTimeout(() => console.log('done-bg'), 150);"], { yieldAfterMs: 40 })`,
      ctx,
    );
    expect(yielded).toMatchObject({ yielded: true, jobId: 1, code: 0 });
    expect(parseProcessResult(yielded)).toMatchObject({ yielded: true, jobId: 1 });

    // Wait for background job to complete, then inspect via runtime.jobs and observe auto-delivered notice.
    await new Promise((resolve) => setTimeout(resolve, 350));
    const inspected = await run("async ({ runtime: { jobs } }) => jobs()", ctx);
    expect(inspected.details.value.jobs).toEqual([
      expect.objectContaining({ jobId: 1, status: "completed", exitCode: 0 }),
    ]);
    expect(inspected.content[0].text).toContain("Background job #1 finished");
    expect(inspected.content[0].text).toContain("done-bg");

    // Explicit drainNotices and validation
    const drained = await value(
      "async ({ runtime: { jobs } }) => jobs({ drainNotices: true })",
      ctx,
    );
    expect(drained.notices).toEqual([]);
    await expect(
      run('async ({ runtime: { jobs } }) => jobs({ drainNotices: "yes" as any })', ctx),
    ).rejects.toThrow("options.drainNotices");

    // pi-durable rejects runtime.jobs cleanly.
    const durableRuntime = createDurableRuntimeHandler(new RecoverableCallStore());
    expect(() => durableRuntime("jobs", [], new AbortController().signal)).toThrow("runtime.jobs");
  });
});
