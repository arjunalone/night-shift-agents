import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DecisionMemory,
  formatMemoryForPrompt
} from "./decision-memory.js";

const directory = mkdtempSync(
  path.join(os.tmpdir(), "nightshift-memory-")
);

const memory = new DecisionMemory(
  path.join(directory, "test.sqlite")
);

try {
  const predictionId = memory.recordPrediction({
    repoKey: "arjunalone/hookrelay",
    language: "Python",
    framework: "Flask",
    sonarRule: "python:S4502",
    severity: "CRITICAL",
    issueMessage: "Make sure disabling CSRF protection is safe here.",
    filePattern: "api/*.py",
    predictedDecision: "FIX",
    predictedConfidence: 0.92,
    predictedImpact: 0.9,
    predictedComplexity: 2,
    predictedRegressionRisk: 0.1,
    predictedTestability: 0.95,
    predictedEvidenceQuality: 0.9,
    priorityScore: 88
  });

  assert.ok(predictionId > 0);
  console.log("PASS: prediction saved");

  memory.recordOutcome({
    predictionId,
    outcome: "LOCAL_VERIFICATION_PASSED",
    newIssuesIntroduced: 0,
    prStatus: "OPEN",
    durationMs: 12000
  });

  console.log("PASS: local verification event saved");

  const target = {
    language: "Python",
    framework: "Flask",
    sonarRule: "python:S4502",
    severity: "CRITICAL",
    message: "Check whether disabling CSRF protection is safe."
  };

  const localMatches = memory.findRelevantOutcomes(target);

  assert.equal(localMatches.length, 1);
  assert.equal(
    localMatches[0].outcome,
    "LOCAL_VERIFICATION_PASSED"
  );

  console.log("PASS: local outcome retrieved");

  const localStats = memory.getStats();

  assert.equal(localStats.totalPredictions, 1);
  assert.equal(localStats.completedOutcomes, 1);
  assert.equal(localStats.verifiedFixes, 0);
  assert.equal(localStats.failures, 0);
  assert.equal(localStats.fixSuccessRate, null);
  assert.equal(localStats.calibrationMae, null);

  console.log("PASS: local verification is not counted as confirmed fix");

  const prompt = formatMemoryForPrompt(localMatches);

  assert.ok(prompt.includes("LOCAL_VERIFICATION_PASSED"));
  assert.ok(prompt.includes("arjunalone/hookrelay"));

  console.log("PASS: historical memory formatted for Omega");

  memory.recordOutcome({
    predictionId,
    outcome: "SONAR_CONFIRMED_FIXED",
    newIssuesIntroduced: 0,
    prStatus: "OPEN",
    durationMs: 15000
  });

  console.log("PASS: second outcome event saved");

  const latest = memory.findRelevantOutcomes(target);

  assert.equal(latest.length, 1);
  assert.equal(latest[0].outcome, "SONAR_CONFIRMED_FIXED");

  console.log("PASS: retrieval returns latest outcome only");

  const confirmedStats = memory.getStats();

  assert.equal(confirmedStats.totalPredictions, 1);
  assert.equal(confirmedStats.completedOutcomes, 1);
  assert.equal(confirmedStats.verifiedFixes, 1);
  assert.equal(confirmedStats.failures, 0);
  assert.equal(confirmedStats.fixSuccessRate, 1);
  assert.ok(confirmedStats.calibrationMae !== null);

  console.log("PASS: Sonar confirmation counts as verified fix");

  console.log("\n===== DECISION MEMORY TEST RESULT =====");
  console.log(confirmedStats);
  console.log("ALL TESTS PASSED");
} finally {
  memory.close();
  rmSync(directory, { recursive: true, force: true });
}
