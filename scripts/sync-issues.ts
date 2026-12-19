import { searchSonarIssues } from "../tools.js";
import {
  prioritizeIssues,
  type SonarIssue
} from "./issue-queue.js";
import { JobStore } from "./job-store.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIssue(value: unknown): SonarIssue | null {
  if (!isRecord(value)) return null;

  const fields = [
    "key", "rule", "severity", "type",
    "message", "component", "project", "status"
  ] as const;

  for (const field of fields) {
    if (typeof value[field] !== "string") return null;
  }

  if (value.line !== null && typeof value.line !== "number") {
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
  console.log("===== NIGHTSHIFT ISSUE SYNC =====");

  const response: unknown = await searchSonarIssues(undefined, 100);

  if (!isRecord(response) || response.success !== true) {
    throw new Error("Invalid SonarQube response.");
  }

  const projectKey = response.projectKey;
  const total = response.totalIssues;
  const returned = response.returnedIssues;
  const rawIssues = response.issues;

  if (
    typeof projectKey !== "string" ||
    typeof total !== "number" ||
    typeof returned !== "number" ||
    !Number.isInteger(total) ||
    !Number.isInteger(returned) ||
    total < 0 ||
    returned < 0 ||
    !Array.isArray(rawIssues) ||
    returned !== rawIssues.length
  ) {
    throw new Error("Invalid SonarQube issue counts or response fields.");
  }

  if (total > returned) {
    throw new Error(
      `Incomplete scan: retrieved ${returned} of ${total} issues.`
    );
  }

  const parsed = rawIssues.map(parseIssue);

  if (parsed.some((issue) => issue === null)) {
    throw new Error("SonarQube returned malformed issue data.");
  }

  const queue = prioritizeIssues(parsed as SonarIssue[]);
  const store = new JobStore();

  try {
    console.log("Project:", projectKey);
    console.log("Live unresolved issues:", total);
    console.log("Unique prioritised issues:", queue.length);

    for (const issue of queue) {
      const jobId = store.enqueue({
        projectKey,
        issueKey: issue.key,
        issue,
        priorityScore: issue.priorityScore,
        maxAttempts: 3
      });

      console.log(
        `Synced ${issue.key}: priority=${issue.priorityScore}, jobId=${jobId}`
      );
    }

    console.log("\n===== PERSISTENT JOB SUMMARY =====");
    console.log("Database:", store.dbPath);
    console.log("Jobs stored:", store.listJobs().length);
    console.log(
      "Queued jobs:",
      store.listJobs().filter((job) => job.state === "queued").length
    );
    console.log(
      "Jobs needing review:",
      store.listJobs().filter((job) => job.state === "needs_review").length
    );

    console.log("\nIssue sync completed. Tirion was not invoked.");
  } finally {
    store.close();
  }
}

main().catch((error: unknown) => {
  console.error(
    "Issue sync failed:",
    error instanceof Error ? error.message : "Unknown error"
  );
  process.exitCode = 1;
});
