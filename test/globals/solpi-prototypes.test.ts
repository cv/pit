import { lstat, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildCompactionPreservation,
  extractFailureLedger,
  fileKeepMaxChars,
  findPlanAnchor,
} from "../../src/context/anchors.js";
import {
  planAutoAgedResults,
  spillArchivePath,
  writeSpillArchive,
} from "../../src/context/auto-age.js";
import { registerContextBoundary } from "../../src/context/boundary.js";
import {
  carryUsd,
  evaluateEditEconomics,
  modelPrices,
  observedCacheCold,
  paybackMultiplier,
  type ModelCostConfig,
} from "../../src/context/economics.js";
import { outlineContext } from "../../src/context/inspect.js";
import {
  REDUCER_RECEIPT_SCHEMA,
  reduceLogWithModel,
  sha256,
  validateReceipt,
} from "../../src/context/log-reducer.js";
import { pressureNotice } from "../../src/context/notices.js";
import { cacheBasis } from "../../src/context/planning.js";
import { ContextEditQueue } from "../../src/context/queue.js";
import { buildContextView } from "../../src/context/view.js";
import {
  BackgroundJobManager,
  BG_JOB_LAUNCH_TYPE,
  BG_JOB_RESULT_TYPE,
} from "../../src/process/background-jobs.js";
import { SessionBuilder } from "../support/context-session.js";

/** Exact cost and cache profiles from ~/.pi/agent/models.json (nvidia-internal). */
const MODELS_JSON_PROFILES = [
  {
    name: "openai/openai/gpt-6-astra",
    api: "openai-responses" as const,
    cost: { input: 7.34, output: 36.7, cacheRead: 0.73, cacheWrite: 7.34 },
    expectedPriced: true,
    expectedMultiplier: 9,
    expectedWarmBreakevenForEqualSuffix: 10,
  },
  {
    name: "aws/anthropic/bedrock-claude-opus-5-5",
    api: "anthropic-messages" as const,
    cost: { input: 2.76, output: 13.8, cacheRead: 0.14, cacheWrite: 2.76 },
    expectedPriced: true,
    expectedMultiplier: 19,
    expectedWarmBreakevenForEqualSuffix: 19,
  },
  {
    name: "azure/anthropic/claude-opus-5-5 (unpriced zero-filled)",
    api: "anthropic-messages" as const,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    expectedPriced: false,
    expectedMultiplier: 15,
    expectedWarmBreakevenForEqualSuffix: 15,
  },
  {
    name: "gcp/google/gemini-4-neon (cacheWrite: 0 implicit cache)",
    api: "openai-completions" as const,
    cost: { input: 2.28, output: 11.4, cacheRead: 0.11, cacheWrite: 0 },
    expectedPriced: true,
    expectedMultiplier: 20,
    expectedWarmBreakevenForEqualSuffix: 20,
  },
];

describe("Prototype 1: model-priced context economics & observed cold cache", () => {
  it.each(MODELS_JSON_PROFILES)(
    "computes exact payback multiplier and warm/cold edit economics for $name",
    ({ cost, expectedPriced, expectedMultiplier, expectedWarmBreakevenForEqualSuffix }) => {
      const prices = modelPrices(cost);
      expect(prices.priced).toBe(expectedPriced);
      expect(paybackMultiplier(cost)).toBe(expectedMultiplier);

      // Equal freed and reprefill tokens (10k each): warm cache needs exact model multiplier,
      // cold cache pays immediately (0 extra rewrite turns).
      const warm = evaluateEditEconomics({
        tokensFreed: 10_000,
        reprefillTokens: 10_000,
        expectedRemainingRequests: 5,
        cacheCold: false,
        prices,
      });
      expect(warm.pays).toBe(false);
      expect(warm.breakevenRequests).toBe(expectedWarmBreakevenForEqualSuffix);

      const cold = evaluateEditEconomics({
        tokensFreed: 10_000,
        reprefillTokens: 10_000,
        expectedRemainingRequests: 1,
        cacheCold: true,
        prices,
      });
      expect(cold.pays).toBe(true);
      expect(cold.reason).toBe("cold_cache_pays");
      expect(cold.breakevenRequests).toBe(0);
    },
  );

  it("embeds the model-specific payback multiplier in context pressure notices", () => {
    const session = new SessionBuilder();
    session.user("Long task");
    session.turn("bash", "ok\n".repeat(50));
    const baseCtx = {
      sessionManager: session.manager,
      getContextUsage: () => ({ tokens: 120_000, contextWindow: 200_000, percent: 60 }),
    };

    const astra = pressureNotice({
      ...baseCtx,
      model: { cost: MODELS_JSON_PROFILES[0]?.cost },
    } as never);
    const gemini = pressureNotice({
      ...baseCtx,
      model: { cost: MODELS_JSON_PROFILES[3]?.cost },
    } as never);

    expect(astra[0]?.type === "custom_message" && astra[0].content).toContain("about 9 ×");
    expect(gemini[0]?.type === "custom_message" && gemini[0].content).toContain("about 20 ×");
  });

  it("observes cold cache from usage history when promptCache TTL is absent, and respects providers that retain past TTL", () => {
    const now = 1_000_000;
    const makeAssistant = (
      timestamp: number,
      usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
    ) =>
      ({
        type: "message",
        id: `a-${timestamp}`,
        parentId: null,
        timestamp: new Date(timestamp).toISOString(),
        message: {
          role: "assistant",
          content: [],
          api: "openai-completions",
          provider: "nvidia-internal",
          model: "gcp/google/gemini-4-neon",
          usage: {
            ...usage,
            totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp,
        },
      }) as unknown as SessionEntry;

    // Pause > 5 min with no evidence of long retention -> observed cold.
    const expiredBranch = [
      makeAssistant(now - 400_000, { input: 20_000, output: 200, cacheRead: 0, cacheWrite: 0 }),
    ];
    expect(observedCacheCold(expiredBranch, { now }).cold).toBe(true);

    // Provider proved it kept >=50% cache across a 400s pause -> do not assume cold.
    const stickyBranch = [
      makeAssistant(now - 800_000, { input: 20_000, output: 200, cacheRead: 0, cacheWrite: 0 }),
      makeAssistant(now - 350_000, {
        input: 1_000,
        output: 200,
        cacheRead: 19_000,
        cacheWrite: 0,
      }),
    ];
    const sticky = observedCacheCold(stickyBranch, { now });
    expect(sticky.providerKeepsPastTtl).toBe(true);
    expect(sticky.cold).toBe(false);

    // Carry cost accumulates cache reads on retained growth.
    const prices = modelPrices(MODELS_JSON_PROFILES[3]?.cost);
    const branchWithGrowth = [
      makeAssistant(1000, { input: 10_000, output: 100, cacheRead: 0, cacheWrite: 0 }),
      makeAssistant(2000, { input: 5_000, output: 100, cacheRead: 10_000, cacheWrite: 0 }),
      makeAssistant(3000, { input: 2_000, output: 100, cacheRead: 15_000, cacheWrite: 0 }),
    ];
    expect(carryUsd(branchWithGrowth, prices)).toBeGreaterThan(0);
  });
});

describe("Prototype 2: plan anchors, failure ledger, and priced file keep", () => {
  it("flags the highest-thinking tool-calling turn after the latest user prompt as planAnchor in outlineContext", () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({
      role: "user",
      content: "Refactor parser",
      timestamp: 1,
    });
    const planId = manager.appendMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Step 1: parse AST. ".repeat(80) },
        { type: "toolCall", id: "call-1", name: "typescript", arguments: { code: "npm.test()" } },
      ],
      api: "anthropic-messages",
      provider: "nvidia-internal",
      model: "aws/anthropic/bedrock-claude-opus-5-5",
      usage: {
        input: 100,
        output: 500,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 600,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2,
    });
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "typescript",
      content: [{ type: "text", text: "FAIL src/parser.test.ts: expected 2 got 3" }],
      isError: true,
      timestamp: 3,
    });
    const smallTurnId = manager.appendMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "quick follow-up" },
        { type: "toolCall", id: "call-2", name: "bash", arguments: { command: "tsc --noEmit" } },
      ],
      api: "anthropic-messages",
      provider: "nvidia-internal",
      model: "aws/anthropic/bedrock-claude-opus-5-5",
      usage: {
        input: 100,
        output: 80,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 180,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 4,
    });
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "call-2",
      toolName: "bash",
      content: [{ type: "text", text: "0 errors" }],
      isError: false,
      timestamp: 5,
    });

    const view = buildContextView(manager);
    const anchor = findPlanAnchor(view);
    expect(anchor?.id).toBe(planId);

    const outline = outlineContext(view, {
      limit: 20,
      previewChars: 80,
      basis: cacheBasis(undefined, view, undefined),
      cache: { state: "unknown", idleSeconds: null, ttlSeconds: null, refreshedBy: null },
    });
    const byId = new Map(outline.entries.map((entry) => [entry.id, entry]));
    expect(byId.get(planId)?.planAnchor).toBe(true);
    expect(byId.get(smallTurnId)?.planAnchor).toBeUndefined();

    const ledger = extractFailureLedger(manager.getBranch());
    expect(ledger.openFailures).toHaveLength(1);
    expect(ledger.openFailures[0]?.excerpt).toContain("src/parser.test.ts");
    expect(ledger.recentPasses).toHaveLength(1);
    expect(ledger.recentPasses[0]?.key).toBe("bash:tsc");

    const brief = buildCompactionPreservation({
      view,
      branch: manager.getBranch(),
      modelCost: MODELS_JSON_PROFILES[1]?.cost,
    });
    expect(brief.planAnchor?.id).toBe(planId);
    expect(brief.fileKeepMaxChars).toBeGreaterThan(0);
    expect(brief.instructions).toContain(planId);
    expect(brief.instructions).toContain("src/parser.test.ts");
  });

  it("scales fileKeepMaxChars to 0 for unpriced models rather than producing NaN/Infinity", () => {
    const unpriced: ModelCostConfig = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    expect(
      fileKeepMaxChars({
        retouchProbability: 0.4,
        remainingRequests: 10,
        keptTokens: 50_000,
        stats: {
          requests: 5,
          medianOutputTokens: 800,
          medianToolResultTokens: 500,
          meanToolResultChars: 2000,
          inspectEntryCalls: 0,
        },
        prices: modelPrices(unpriced),
      }),
    ).toBe(0);
  });
});

describe("Prototype 3: auto-aging large results & symlink-safe session spill archives", () => {
  it("skips warm mid-run boundaries and ages >10KB results after 2 full sends at run_end or cold cache", () => {
    const session = new SessionBuilder();
    session.user("Inspect big output");
    const big = session.turn("typescript", "log-line-payload-1234567890\n".repeat(500));
    session.turn("typescript", "small follow-up 1");
    session.turn("typescript", "small follow-up 2");
    const view = buildContextView(session.manager);
    const branch = session.manager.getBranch();

    const warmSkip = planAutoAgedResults(view, branch, {
      boundary: "turn_end",
      cache: { state: "warm" },
    });
    expect(warmSkip.agedIds).toEqual([]);
    expect(warmSkip.skippedReason).toBe("warm_cache_mid_run");

    const coldPlan = planAutoAgedResults(view, branch, {
      boundary: "turn_end",
      cache: { state: "cold" },
    });
    expect(coldPlan.agedIds).toEqual([big.result]);
    expect(coldPlan.tokensFreed).toBeGreaterThan(2_000);

    const runEndPlan = planAutoAgedResults(view, branch, {
      boundary: "run_end",
      cache: { state: "warm" },
    });
    expect(runEndPlan.agedIds).toEqual([big.result]);
  });

  describe("registerContextBoundary auto-aging default", () => {
    afterEach(() => vi.unstubAllEnvs());

    function makeSession() {
      const session = new SessionBuilder();
      session.user("Inspect big output");
      const big = session.turn("typescript", "log-line-payload-1234567890\n".repeat(500));
      session.turn("typescript", "small follow-up 1");
      session.turn("typescript", "small follow-up 2");
      return { session, big };
    }

    it("auto-ages eligible large results at run_end by default and skips when PIT_AUTO_AGE_RESULTS=0", () => {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
      const fakePi = {
        on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
          handlers.set(event, fn);
        },
        getActiveTools: () => ["typescript"],
      };
      registerContextBoundary(fakePi as never, new ContextEditQueue());
      const beforeSettle = handlers.get("agent_before_settle");
      expect(beforeSettle).toBeTypeOf("function");

      const { session, big } = makeSession();
      const ctx = { sessionManager: session.manager, model: undefined };
      const defaultResult = beforeSettle?.({ entries: [] }, ctx) as
        | { entries: Array<{ type: string; targetId?: string }> }
        | undefined;
      expect(defaultResult?.entries).toEqual([
        expect.objectContaining({ type: "context_edit", targetId: big.result }),
      ]);

      vi.stubEnv("PIT_AUTO_AGE_RESULTS", "0");
      const disabledResult = beforeSettle?.({ entries: [] }, ctx);
      expect(disabledResult).toBeUndefined();
    });
  });

  it("writes session-scoped spill archives with 0o600 permissions and refuses pre-linked symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "pit-spill-test-"));
    try {
      const sessionFile = join(root, "session.jsonl");
      const target = spillArchivePath({
        sessionFile,
        sessionId: "sess-123",
        fileName: "pit-result-1.json",
      });
      expect(target).toBe(join(root, "pit-spills", "sess-123", "pit-result-1.json"));

      const written = await writeSpillArchive(target, { ok: true, rows: [1, 2, 3] });
      expect(written).toBe(target);
      expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ ok: true, rows: [1, 2, 3] });
      expect((await lstat(target)).mode & 0o777).toBe(0o600);

      // Symlink refusal negative control: pre-linked file path must fail safely.
      const linkPath = spillArchivePath({
        sessionFile,
        sessionId: "sess-123",
        fileName: "pit-result-link.json",
      });
      await symlink(target, linkPath);
      expect(await writeSpillArchive(linkPath, { overwritten: true })).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Prototype 4: zero-trust byte-for-byte verified log reduction", () => {
  const sampleLog = [
    ...Array.from({ length: 120 }, (_, i) => `[info] compiling module_${i}.ts`),
    "FAIL test/parser.test.ts > parses nested generics",
    "AssertionError: expected 42 to deeply equal 41",
    "    at test/parser.test.ts:88:12",
    "Test Files  1 failed | 24 passed (25)",
  ].join("\n");

  it("accepts exact verbatim quotes and computes 1-based line numbers host-side", () => {
    const hash = sha256(sampleLog);
    const raw = JSON.stringify({
      schema: REDUCER_RECEIPT_SCHEMA,
      source_sha256: hash,
      status: "failure",
      uncertain: false,
      evidence: [
        { kind: "target", quote: "FAIL test/parser.test.ts > parses nested generics" },
        { kind: "failure", quote: "AssertionError: expected 42 to deeply equal 41" },
      ],
    });
    const result = validateReceipt(raw, { body: sampleLog, sourceSha256: hash, isError: true });
    expect(result).toMatchObject({
      ok: true,
      value: {
        evidence: [expect.objectContaining({ line: 121 }), expect.objectContaining({ line: 122 })],
      },
    });
  });

  it("rejects hallucinated or paraphrased quotes and falls back deterministically", async () => {
    const hash = sha256(sampleLog);
    const result = await reduceLogWithModel({
      body: sampleLog,
      command: "npm test",
      isError: true,
      minBytes: 100,
      complete: async () => ({
        stopReason: "stop",
        text: JSON.stringify({
          schema: REDUCER_RECEIPT_SCHEMA,
          source_sha256: hash,
          status: "failure",
          uncertain: false,
          evidence: [{ kind: "failure", quote: "AssertionError: expected 42 to equal 999" }],
        }),
      }),
    });
    expect(result.verified).toBe(false);
    expect(result.fallbackReason).toBe("unverifiable-quote");
    expect(result.text).toContain("AssertionError: expected 42 to deeply equal 41");
  });

  it("refuses to send logs containing likely secrets to any remote model", async () => {
    let called = false;
    const secretLog = `${sampleLog}\nAuthorization: Bearer sk-live-secret-token-1234567890\n`;
    const result = await reduceLogWithModel({
      body: secretLog,
      command: "npm test",
      isError: true,
      minBytes: 100,
      complete: async () => {
        called = true;
        return { stopReason: "stop", text: "{}" };
      },
    });
    expect(called).toBe(false);
    expect(result.verified).toBe(false);
    expect(result.fallbackReason).toBe("likely-secret");
  });
});

describe("Prototype 5: session-durable background yielding for long commands", () => {
  it("yields a slow command, delivers its completion notice, and detects crashed jobs across restarts", async () => {
    const journalEntries: SessionEntry[] = [];
    const manager = new BackgroundJobManager({
      append: (customType, data) => {
        journalEntries.push({
          type: "custom",
          id: `e-${journalEntries.length + 1}`,
          parentId: null,
          timestamp: new Date().toISOString(),
          customType,
          data,
        });
      },
    });

    // Fast command finishes inline without yielding.
    const fast = await manager.runYieldable({
      program: process.execPath,
      args: ["-e", 'console.log("fast-ok")'],
      cwd: process.cwd(),
      yieldAfterMs: 2_000,
    });
    expect(fast.yielded).toBe(false);
    expect(fast.code).toBe(0);
    expect(fast.stdout.trim()).toBe("fast-ok");

    // Slow command yields immediately, then completes in background and journals result.
    const slow = await manager.runYieldable({
      program: process.execPath,
      args: ["-e", 'console.log("started"); setTimeout(() => console.log("finished-bg"), 180);'],
      cwd: process.cwd(),
      yieldAfterMs: 50,
    });
    expect(slow.yielded).toBe(true);
    expect(slow.jobId).toBe(1);

    // Wait for background completion.
    await new Promise((resolve) => setTimeout(resolve, 350));
    const notices = manager.drainCompletedNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Background job #1 finished");
    expect(notices[0]).toContain("finished-bg");
    expect(journalEntries.map((e) => (e.type === "custom" ? e.customType : ""))).toEqual([
      BG_JOB_LAUNCH_TYPE,
      BG_JOB_RESULT_TYPE,
    ]);

    // Simulate a crash where job #2 launched but never logged a result before process exit.
    journalEntries.push({
      type: "custom",
      id: "e-orphan",
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: BG_JOB_LAUNCH_TYPE,
      data: { jobId: 2, command: "npm run coverage", cwd: process.cwd(), startedAt: Date.now() },
    });

    const restarted = new BackgroundJobManager();
    restarted.restoreFromBranch(journalEntries);
    const recoveryNotices = restarted.drainCompletedNotices();
    expect(recoveryNotices.some((n) => n.includes("Background job #2 result not captured"))).toBe(
      true,
    );
  });
});
