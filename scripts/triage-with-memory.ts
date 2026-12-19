import path from "node:path";
import type { SonarIssue } from "./issue-queue.js";
import { createRepoContext, type RepoContext } from "./repo-context.js";
import {
  DecisionMemory,
  type PastOutcome,
  type TargetIssueContext
} from "./decision-memory.js";
import {
  OmegaDecisionEngine,
  type DecisionPolicyConfig,
  type DecisionResult,
  type EvaluationContext
} from "./omega-decision.js";

export interface TriageWithMemoryOptions {
  repositoryPath: string;
  issue: SonarIssue;
  memory: DecisionMemory;
  memoryLimit?: number;
  policy?: Partial<DecisionPolicyConfig>;
  /** Optional override for zero-token unit tests. */
  engine?: Pick<OmegaDecisionEngine, "evaluate">;
}

export interface TriageWithMemoryResult {
  predictionId: number;
  repo: RepoContext;
  memoriesUsed: PastOutcome[];
  decision: DecisionResult;
}

function toFilePattern(filePath: string | null): string | null {
  if (!filePath) return null;
  const ext = path.extname(filePath).toLowerCase();
  if (!ext) return filePath;
  const parts = filePath.split(path.sep);
  return parts.length > 1 && parts[0] ? `${parts[0]}/*${ext}` : `*${ext}`;
}

export async function triageIssueWithMemory(
  options: TriageWithMemoryOptions
): Promise<TriageWithMemoryResult> {
  const { repositoryPath, issue, memory, memoryLimit = 4, policy } = options;

  const repo = createRepoContext(repositoryPath, issue);

  const target: TargetIssueContext = {
    language: repo.language ?? "unknown",
    framework: repo.framework,
    sonarRule: issue.rule,
    severity: issue.severity,
    message: issue.message
  };

  const memoriesUsed = memory.findRelevantOutcomes(target, memoryLimit);

  const evalContext: EvaluationContext = {
    repo,
    memory: memoriesUsed,
    ...(policy ? { policy } : {})
  };

  const engine = options.engine ?? new OmegaDecisionEngine();
  const decision = await engine.evaluate(issue, evalContext);

  const predictionId = memory.recordPrediction({
    repoKey: issue.project,
    language: repo.language ?? "unknown",
    framework: repo.framework,
    sonarRule: issue.rule,
    severity: issue.severity,
    issueMessage: issue.message,
    filePattern: toFilePattern(repo.filePath),
    predictedDecision: decision.decision,
    predictedConfidence: decision.confidence,
    predictedImpact: decision.impact,
    predictedComplexity: decision.complexity,
    predictedRegressionRisk: decision.regressionRisk,
    predictedTestability: decision.testability,
    predictedEvidenceQuality: decision.evidenceQuality,
    priorityScore: decision.priorityScore
  });

  return { predictionId, repo, memoriesUsed, decision };
}
