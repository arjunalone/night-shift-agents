import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DecisionMemory } from "./decision-memory.js";
import { triageIssueWithMemory } from "./triage-with-memory.js";
import type {
  OmegaDecisionEngine,
  DecisionResult,
  EvaluationContext
} from "./omega-decision.js";
import type { SonarIssue } from "./issue-queue.js";

async function main() {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "nightshift-triage-")
  );

  const memory = new DecisionMemory(
    path.join(tempDir, "test.sqlite")
  );

  try {
    const issue: SonarIssue = {
      key: "TEST-001",
      rule: "typescript:S####",
      severity: "MAJOR",
      type: "CODE_SMELL",
      message: "Avoid unsafe handling of user input",
      component: "night-shift-agents:scripts/triage-with-memory.ts",
      project: "night-shift-agents",
      line: 1,
      status: "OPEN"
    };

    const oldPredictionId = memory.recordPrediction({
      repoKey: issue.project,
      language: "TypeScript",
      framework: null,
      sonarRule: issue.rule,
      severity: issue.severity,
      issueMessage: issue.message,
      predictedDecision: "FIX",
      predictedConfidence: 0.85,
      predictedImpact: 0.8,
      predictedComplexity: 2,
      predictedRegressionRisk: 0.2,
      predictedTestability: 0.9,
      predictedEvidenceQuality: 0.8,
      priorityScore: 80
    });

    memory.recordOutcome({
      predictionId: oldPredictionId,
      outcome: "SONAR_STILL_OPEN"
    });

    let capturedContext: EvaluationContext | undefined;

    const fakeDecision: DecisionResult = {
      issueKey: issue.key,
      decision: "FIX",
      requestedDecision: "FIX",
      confidence: 0.9,
      impact: 0.8,
      effectiveImpact: 0.75,
      complexity: 2,
      regressionRisk: 0.2,
      testability: 0.9,
      evidenceQuality: 0.8,
      priorityScore: 84,
      autonomousEligible: true,
      overrides: [],
      memoryCount: 1,
      evidence: ["Synthetic test fixture"],
      reasoning: "Synthetic triage decision for memory integration test."
    };

    const fakeEngine: Pick<OmegaDecisionEngine, "evaluate"> = {
      evaluate: async (_issue, context) => {
        capturedContext = context;
        return fakeDecision;
      }
    };

    const result = await triageIssueWithMemory({
      repositoryPath: process.cwd(),
      issue,
      memory,
      engine: fakeEngine
    });

    assert.equal(capturedContext?.repo?.language, "TypeScript");
    assert.equal(capturedContext?.repo?.filePath, "scripts/triage-with-memory.ts");
    assert.equal(capturedContext?.memory?.length, 1);
    assert.equal(capturedContext?.memory?.[0]?.outcome, "SONAR_STILL_OPEN");
    assert.equal(result.memoriesUsed.length, 1);
    assert.equal(result.memoriesUsed[0]?.predictionId, oldPredictionId);
    assert.equal(result.decision.decision, "FIX");
    assert.ok(result.predictionId > oldPredictionId);

    console.log("PASS: repo context passed to decision engine");
    console.log("PASS: relevant historical memory retrieved and forwarded");
    console.log("PASS: decision returned");
    console.log("PASS: new prediction recorded in SQLite");
    console.log("ALL TRIAGE WITH MEMORY TESTS PASSED");
  } finally {
    memory.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
