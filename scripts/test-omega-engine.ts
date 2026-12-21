import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DecisionMemory } from "./decision-memory.js";
import type { SonarIssue } from "./issue-queue.js";
import { ProviderCircuitBreaker } from "./llm-resilience.js";
import {
  OmegaDecisionEngine,
  type OmegaAssessment,
  type OmegaDecisionEngineOptions
} from "./omega-decision.js";
import type { OmegaProviderId } from "./omega-runtime.js";
import { RunLogger } from "./run-logger.js";

type RuntimePair = ReturnType<
  NonNullable<OmegaDecisionEngineOptions["runtimeFactory"]>
>;

function makeIssue(overrides: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key: "AaEngineTest1",
    rule: "typescript:S8786",
    severity: "MAJOR",
    type: "CODE_SMELL",
    message: "Simplify this regular expression to reduce its runtime.",
    component: "demo/repo:src/app.ts",
    project: "demo/repo",
    status: "OPEN",
    line: 12,
    ...overrides
  };
}

function makeAssessmentJson(overrides: Partial<OmegaAssessment> = {}): string {
  const payload: OmegaAssessment = {
    decision: "FIX",
    confidence: 0.92,
    impact: 0.5,
    complexity: 2,
    regressionRisk: 0.1,
    testability: 0.9,
    evidenceQuality: 0.88,
    evidence: ["src/app.ts:12 matches reported regex pattern."],
    reasoning: "Localized, behavior-preserving simplification covered by tests.",
    ...overrides
  };
  return JSON.stringify(payload);
}

function makeFactory(
  handlers: Partial<
    Record<OmegaProviderId, (callIndex: number) => Promise<Record<string, unknown>>>
  >
): NonNullable<OmegaDecisionEngineOptions["runtimeFactory"]> {
  const counts = new Map<OmegaProviderId, number>();
  return (provider) => {
    const handler = handlers[provider];
    if (!handler) {
      throw new Error(`No mock handler configured for provider "${provider}".`);
    }
    const runtime = {
      async run() {
        const next = (counts.get(provider) ?? 0) + 1;
        counts.set(provider, next);
        return handler(next);
      }
    } as unknown as RuntimePair["runtime"];
    return {
      runtime,
      agent: {} as unknown as RuntimePair["agent"]
    };
  };
}

const tempDir = await mkdtemp(path.join(tmpdir(), "nightshift-omega-engine-"));
try {
  // Build real episodic memory outcomes via DecisionMemory so types stay exact.
  const memory = new DecisionMemory(":memory:");
  const predId = memory.recordPrediction({
    repoKey: "demo/repo",
    language: "typescript",
    framework: "express",
    sonarRule: "typescript:S8786",
    severity: "MAJOR",
    issueMessage: "Simplify regex in helper",
    predictedDecision: "FIX",
    predictedConfidence: 0.82,
    predictedImpact: 0.5,
    predictedComplexity: 2,
    predictedRegressionRisk: 0.1,
    predictedTestability: 0.9,
    predictedEvidenceQuality: 0.85,
    priorityScore: 78
  });
  memory.recordOutcome({
    predictionId: predId,
    outcome: "LOCAL_VERIFICATION_FAILED",
    failureReason: "Edge case hyphen trimming differed"
  });
  const relevantMemory = memory.findRelevantOutcomes({
    language: "typescript",
    framework: "express",
    sonarRule: "typescript:S8786",
    severity: "MAJOR",
    message: "Simplify regex in helper"
  });

  // 1. Missing required issue fields
  const validationEngine = new OmegaDecisionEngine({
    providers: ["gemini"],
    runtimeFactory: makeFactory({ gemini: async () => ({}) })
  });
  await assert.rejects(
    () => validationEngine.evaluate(makeIssue({ key: "" })),
    /missing required information/
  );
  console.log("PASS: required issue field validation");

  // 2. Happy path: long snippet truncation, memory formatting, costUsd usage aliases, runtime caching
  const logger1 = new RunLogger("omega-engine-happy", tempDir);
  const happyEngine = new OmegaDecisionEngine({
    providers: ["gemini"],
    logger: logger1,
    runtimeFactory: makeFactory({
      gemini: async () => ({
        content: makeAssessmentJson(),
        traceId: "trace-happy-1",
        modelSelection: { effective: "gemini-3.5-flash-lite" },
        usage: { promptTokens: 1200, completionTokens: 210, costUsd: 0.0025 }
      })
    })
  });
  const happy = await happyEngine.evaluate(makeIssue(), {
    repo: {
      language: "TypeScript",
      framework: "express",
      hasTests: true,
      testCommand: "npm test",
      filePath: "src/app.ts",
      sourceSnippet: "const x = 1;\n".repeat(400)
    },
    memory: relevantMemory
  });
  assert.equal(happy.decision, "FIX");
  assert.equal(happy.providerId, "gemini");
  assert.equal(happy.modelId, "gemini-3.5-flash-lite");
  assert.equal(happy.traceId, "trace-happy-1");
  assert.equal(happy.fallbackUsed, false);
  assert.equal(happy.inputTokens, 1200);
  assert.equal(happy.outputTokens, 210);
  assert.equal(happy.estimatedUsdMicros, 2500);
  assert.equal(happy.memoryCount, 1);
  // Second call exercises runtimeCache hit + DEFER logging + missing usage
  const deferEngine = new OmegaDecisionEngine({
    providers: ["gemini"],
    logger: logger1,
    runtimeFactory: makeFactory({
      gemini: async () => ({
        content: makeAssessmentJson({ decision: "DEFER", confidence: 0.4 }),
        traceId: "trace-defer-2"
      })
    })
  });
  const deferred = await deferEngine.evaluate(makeIssue());
  assert.equal(deferred.decision, "DEFER");
  assert.equal(deferred.estimatedUsdMicros, null);
  console.log("PASS: happy path, snippet/memory formatting, usage aliases, DEFER");

  // 3. invalid_output triggers fallback WITHOUT tripping circuit breaker
  const invalidBreaker = new ProviderCircuitBreaker();
  const logger2 = new RunLogger("omega-engine-invalid", tempDir);
  const invalidEngine = new OmegaDecisionEngine({
    providers: ["gemini", "openrouter"],
    circuitBreaker: invalidBreaker,
    logger: logger2,
    runtimeFactory: makeFactory({
      gemini: async () => ({
        content: '{"decision": "FIX", "broken": }',
        traceId: "trace-bad-json"
      }),
      openrouter: async () => ({
        content: makeAssessmentJson({
          decision: "SKIP",
          confidence: 0.92,
          evidenceQuality: 0.9
        }),
        traceId: "trace-fallback-skip",
        usage: {
          input_tokens: 900,
          output_tokens: 180,
          estimatedUsdMicros: 1234.6
        }
      })
    })
  });
  const skipped = await invalidEngine.evaluate(
    makeIssue({ rule: "typescript:S1135", severity: "INFO", message: "Track TODO" })
  );
  assert.equal(skipped.decision, "SKIP");
  assert.equal(skipped.providerId, "openrouter");
  assert.equal(skipped.fallbackUsed, true);
  assert.equal(skipped.attempts, 2);
  assert.equal(skipped.retries, 0);
  assert.equal(skipped.estimatedUsdMicros, 1235);
  assert.equal(invalidBreaker.isOpen("gemini"), false);
  console.log("PASS: invalid_output fails over without opening circuit breaker");

  // 4. Transient 503 retries once on same provider and succeeds
  const logger3 = new RunLogger("omega-engine-retry", tempDir);
  const retryEngine = new OmegaDecisionEngine({
    providers: ["gemini"],
    maxRetriesPerProvider: 1,
    logger: logger3,
    runtimeFactory: makeFactory({
      gemini: async (call) => {
        if (call === 1) {
          throw new Error("HTTP 503 Service Unavailable");
        }
        return {
          content: makeAssessmentJson(),
          traceId: "trace-retry-ok"
        };
      }
    })
  });
  const retried = await retryEngine.evaluate(makeIssue());
  assert.equal(retried.decision, "FIX");
  assert.equal(retried.attempts, 2);
  assert.equal(retried.retries, 1);
  assert.equal(retried.fallbackUsed, false);
  assert.equal(logger3.summarize().retries, 1);
  console.log("PASS: transient 503 retry succeeds");

  // 5. 402 daily quota opens breaker until UTC midnight and subsequent call skips provider
  const quotaBreaker = new ProviderCircuitBreaker();
  const logger4 = new RunLogger("omega-engine-quota", tempDir);
  const quotaEngine = new OmegaDecisionEngine({
    providers: ["gemini", "openrouter"],
    circuitBreaker: quotaBreaker,
    logger: logger4,
    runtimeFactory: makeFactory({
      gemini: async () => {
        throw new Error("HTTP 402 Insufficient Balance");
      },
      openrouter: async () => ({
        content: makeAssessmentJson(),
        traceId: "trace-after-402"
      })
    })
  });
  const after402 = await quotaEngine.evaluate(makeIssue());
  assert.equal(after402.providerId, "openrouter");
  assert.equal(after402.fallbackUsed, true);
  assert.equal(quotaBreaker.isOpen("gemini"), true);
  const secondAfter402 = await quotaEngine.evaluate(makeIssue());
  assert.equal(secondAfter402.providerId, "openrouter");
  assert.equal(secondAfter402.fallbackUsed, false);
  console.log("PASS: 402 opens breaker and skips provider on next call");

  // 6. Timeout sets short cooldown and falls back
  const timeoutBreaker = new ProviderCircuitBreaker();
  const timeoutEngine = new OmegaDecisionEngine({
    providers: ["gemini", "openrouter"],
    maxRetriesPerProvider: 0,
    circuitBreaker: timeoutBreaker,
    runtimeFactory: makeFactory({
      gemini: async () => {
        throw new Error("Request timed out after 30s");
      },
      openrouter: async () => ({
        content: makeAssessmentJson(),
        traceId: "trace-after-timeout"
      })
    })
  });
  const afterTimeout = await timeoutEngine.evaluate(makeIssue());
  assert.equal(afterTimeout.providerId, "openrouter");
  assert.equal(timeoutBreaker.isOpen("gemini"), true);
  console.log("PASS: timeout trips cooldown and falls back");

  // 7. decline, stopReason, and non-string content fail over when a backup provider exists
  for (const [label, payload] of [
    ["decline", { decline: true, content: "{}" }],
    ["stopReason", { stopReason: "length", content: "{}" }],
    ["non-text", { content: 42 }]
  ] as const) {
    let fallbackCalls = 0;
    const failoverEngine = new OmegaDecisionEngine({
      providers: ["gemini", "openrouter"],
      runtimeFactory: makeFactory({
        gemini: async () => payload,
        openrouter: async () => {
          fallbackCalls += 1;
          return { content: makeAssessmentJson(), traceId: `fallback-${label}` };
        }
      })
    });
    const res = await failoverEngine.evaluate(makeIssue());
    assert.equal(res.providerId, "openrouter");
    assert.equal(res.fallbackUsed, true);
    assert.equal(fallbackCalls, 1);
    console.log(`PASS: ${label} fails over to openrouter`);
  }
  // 8. All providers circuit-broken throws clear error
  const allOpenBreaker = new ProviderCircuitBreaker();
  allOpenBreaker.tripForMs("gemini", 60_000);
  const allOpenEngine = new OmegaDecisionEngine({
    providers: ["gemini"],
    circuitBreaker: allOpenBreaker,
    runtimeFactory: makeFactory({ gemini: async () => ({}) })
  });
  await assert.rejects(
    () => allOpenEngine.evaluate(makeIssue()),
    /All configured Omega providers are unavailable/
  );
  console.log("PASS: all-circuit-broken error");

  console.log("ALL OMEGA ENGINE TESTS PASSED");
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
