import { searchSonarIssues } from "../tools.js";
import {
  prioritizeIssues,
  type SonarIssue
} from "./issue-queue.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIssue(value: unknown): SonarIssue | null {
  if (!isRecord(value)) return null;

  const stringFields = [
    "key",
    "rule",
    "severity",
    "type",
    "message",
    "component",
    "project",
    "status"
  ] as const;

  for (const field of stringFields) {
    if (typeof value[field] !== "string") {
      return null;
    }
  }

  if (
    value.line !== null &&
    typeof value.line !== "number"
  ) {
    return null;
  }

  return {
    key: value.key as string,
    rule: value.rule as string,
    severity: value.severity as string,
    type: value.type as string,
    message: value.message as string,
    component: value.component as string,
    project: value.project as string,
    line: value.line as number | null,
    status: value.status as string
  };
}

async function main(): Promise<void> {
  console.log("===== NIGHTSHIFT LIVE ISSUE SCAN =====");

  const response: unknown = await searchSonarIssues(undefined, 100);

  if (!isRecord(response) || response.success !== true) {
    throw new Error("SonarQube returned an invalid response.");
  }

  const projectKey = response.projectKey;
  const totalIssues = response.totalIssues;
  const returnedIssues = response.returnedIssues;
  const rawIssues = response.issues;

  if (
    typeof projectKey !== "string" ||
    typeof totalIssues !== "number" ||
    typeof returnedIssues !== "number" ||
    !Array.isArray(rawIssues)
  ) {
    throw new Error("SonarQube response is missing expected fields.");
  }

  if (
    !Number.isInteger(totalIssues) ||
    !Number.isInteger(returnedIssues) ||
    totalIssues < 0 ||
    returnedIssues < 0 ||
    returnedIssues !== rawIssues.length
  ) {
    throw new Error("SonarQube returned inconsistent issue counts.");
  }

  const issues = rawIssues.map(parseIssue);

  if (issues.some((issue) => issue === null)) {
    throw new Error("SonarQube returned an issue with an invalid structure.");
  }

  if (totalIssues > returnedIssues) {
    throw new Error(
      `Issue results are incomplete: ${returnedIssues} returned out of ${totalIssues}. Pagination is required.`
    );
  }

  const validIssues = issues as SonarIssue[];
  const queue = prioritizeIssues(validIssues);

  console.log("Project:", projectKey);
  console.log("Total unresolved issues:", totalIssues);
  console.log("Issues retrieved:", returnedIssues);
  console.log("Unique issues in queue:", queue.length);

  if (queue.length === 0) {
    console.log("\nNo unresolved issues found.");
    console.log("Tirion will not be invoked.");
    return;
  }

  console.log("\n===== TOP PRIORITY ISSUES =====");

  for (const [index, issue] of queue.slice(0, 5).entries()) {
    console.log(`\n${index + 1}. ${issue.key}`);
    console.log("Severity:", issue.severity);
    console.log("Type:", issue.type);
    console.log("Priority score:", issue.priorityScore);
    console.log("Component:", issue.component);
    console.log("Line:", issue.line ?? "Not specified");
    console.log("Message:", issue.message);
  }

  console.log("\nNext issue selected:", queue[0].key);
}

main().catch((error: unknown) => {
  console.error("\n===== ISSUE SCAN FAILED =====");
  console.error(error instanceof Error ? error.message : "Unknown error");
  process.exitCode = 1;
});
