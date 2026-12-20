import assert from "node:assert/strict";
import { DecisionMemory } from "./decision-memory.js";

const memory = new DecisionMemory(":memory:");
const target = {
  language: "typescript",
  sonarRule: "typescript:S8786",
  severity: "MAJOR",
  message: "Simplify this regular expression to reduce its runtime"
};

function predict(): number {
  return memory.recordPrediction({
    repoKey: "demo/repo",
    language: "typescript",
    sonarRule: "typescript:S8786",
    severity: "MAJOR",
    issueMessage: target.message,
    predictedDecision: "FIX",
    predictedConfidence: 0.9,
    predictedImpact: 0.5,
    predictedComplexity: 2,
    predictedRegressionRisk: 0.1,
    predictedTestability: 0.9,
    predictedEvidenceQuality: 0.8,
    priorityScore: 80
  });
}

const infra = predict();
memory.recordOutcome({ predictionId: infra, outcome: "EXECUTION_FAILED", failureReason: "permission denied" });
const timeout = predict();
memory.recordOutcome({ predictionId: timeout, outcome: "TIRION_TIMEOUT" });
assert.equal(memory.findRelevantOutcomes(target).length, 0, "infra failures must not be fed back");
console.log("PASS: infrastructure failures excluded from retrieval");

const real = predict();
memory.recordOutcome({ predictionId: real, outcome: "LOCAL_VERIFICATION_FAILED", failureReason: "tests failed" });
assert.deepEqual(memory.findRelevantOutcomes(target).map((o) => o.predictionId), [real]);
console.log("PASS: genuine verification failures still returned");

memory.recordOutcome({ predictionId: infra, outcome: "SONAR_CONFIRMED_FIXED" });
const ids = memory.findRelevantOutcomes(target).map((o) => o.predictionId).sort();
assert.deepEqual(ids, [infra, real].sort());
console.log("PASS: later conclusive outcome supersedes infra failure");

assert.equal(memory.getStats().failures, 2, "infra failures still counted in stats");
console.log("PASS: stats still report failures");

memory.close();
console.log("ALL MEMORY INFRA FILTER TESTS PASSED");
