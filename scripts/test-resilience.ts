import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  classifyLlmError,
  computeBackoffMs,
  executeWithRetry,
  fetchOpenRouterQuota,
  nextUtcMidnightMs,
  parseRetryAfterMs,
  ProviderCircuitBreaker
} from "./llm-resilience.js";
import { readRunEvents, RunLogger, scrubSecrets } from "./run-logger.js";

assert.equal(
  classifyLlmError("Rate limit exceeded: free-models-per-day").errorClass,
  "daily_quota_exhausted"
);
assert.equal(
  classifyLlmError("Rate limit exceeded: free-models-per-day").retryable,
  false
);
assert.equal(classifyLlmError("HTTP error", 429).errorClass, "rate_limited_transient");
assert.equal(classifyLlmError("HTTP error", 429).retryable, true);
assert.equal(classifyLlmError("--timeout elapsed").errorClass, "timeout");
assert.equal(classifyLlmError("upstream error", 503).errorClass, "transient_5xx");
assert.equal(classifyLlmError("invalid api key", 401).errorClass, "auth_error");
assert.equal(classifyLlmError("syntax error").errorClass, "fatal");
assert.equal(classifyLlmError("HTTP 402 Insufficient Balance").errorClass, "daily_quota_exhausted");
assert.equal(classifyLlmError("Omega returned invalid evidence (count=0).").errorClass, "invalid_output");
assert.equal(classifyLlmError("Omega returned invalid evidence (count=0).").shouldFallback, true);
assert.equal(classifyLlmError("Omega returned invalid evidence (count=0).").retryable, false);

assert.equal(parseRetryAfterMs("3"), 3000);
assert.equal(parseRetryAfterMs("invalid"), undefined);
assert.equal(computeBackoffMs(1, 1000, 10_000, 2500), 2500);
const b1 = computeBackoffMs(1, 1000, 10_000);
assert.ok(b1 >= 1000 && b1 <= 1250);

let transientCalls = 0;
const transientRes = await executeWithRetry(
  async () => {
    transientCalls += 1;
    if (transientCalls < 2) {
      throw new Error("429 too many requests");
    }
    return "ok";
  },
  { maxRetries: 2, baseDelayMs: 1, sleep: async () => undefined }
);
assert.equal(transientRes.value, "ok");
assert.equal(transientRes.attempts, 2);
assert.equal(transientRes.retries, 1);

let quotaCalls = 0;
await assert.rejects(
  executeWithRetry(
    async () => {
      quotaCalls += 1;
      throw new Error("free-models-per-day");
    },
    { maxRetries: 3, baseDelayMs: 1, sleep: async () => undefined }
  )
);
assert.equal(quotaCalls, 1);

const breaker = new ProviderCircuitBreaker();
const now = Date.UTC(2026, 11, 20, 10, 0, 0);
breaker.tripUntilNextUtcMidnight("openrouter", now);
assert.equal(breaker.isOpen("openrouter", now), true);
assert.equal(breaker.remainingMs("openrouter", now), 14 * 3600 * 1000);
assert.equal(breaker.isOpen("openrouter", nextUtcMidnightMs(now)), false);
assert.equal(breaker.remainingMs("openrouter", nextUtcMidnightMs(now)), 0);

assert.equal((await fetchOpenRouterQuota("   ")).ok, false);

const fakeToken = ["sk", "or", "v1", "1234567890abcdef1234"].join("-");
assert.equal(scrubSecrets(`key=${fakeToken}`).includes("1234567890"), false);

const dir = await mkdtemp(path.join(tmpdir(), "nightshift-runlog-"));
try {
  const logger = new RunLogger("test-run-1", dir);
  logger.log({
    stage: "triage",
    status: "fallback",
    provider: "google",
    durationMs: 420,
    usage: { inputTokens: null, outputTokens: null, estimatedUsdMicros: null },
    message: "Retried with Bearer abcdef1234567890"
  });
  logger.log({
    stage: "tirion",
    status: "ok",
    provider: "openrouter",
    durationMs: 1580,
    usage: { inputTokens: 100, outputTokens: 50, estimatedUsdMicros: 0 },
    tools: { calls: 4, errors: 1, denials: 0 }
  });

  const persisted = readRunEvents(logger.filePath);
  assert.equal(persisted.length, 2);
  assert.equal(persisted[0]?.message?.includes("abcdef1234567890"), false);

  const summary = logger.summarize();
  assert.equal(summary.fallbacks, 1);
  assert.equal(summary.toolCalls, 4);
  assert.equal(summary.toolSuccessRate, 0.75);
  assert.equal(summary.inputTokensKnown, 100);
  assert.equal(summary.eventsWithUnknownUsage, 1);
  assert.equal(summary.eventsWithUnknownCost, 1);
  console.log("ALL RESILIENCE & TELEMETRY TESTS PASSED");
} finally {
  await rm(dir, { recursive: true, force: true });
}
