import assert from "node:assert/strict";

import {
  prioritizeIssues,
  selectNextIssue,
  type SonarIssue
} from "./issue-queue.js";

function makeIssue(
  key: string,
  severity: string,
  type: string,
  component = `src/${key}.ts`
): SonarIssue {
  return {
    key,
    rule: "test-rule",
    severity,
    type,
    message: `Sample issue ${key}`,
    component,
    project: "test-project",
    line: 10,
    status: "OPEN"
  };
}

const sampleIssues: SonarIssue[] = [
  makeIssue("minor", "MINOR", "CODE_SMELL"),
  makeIssue("z-major", "MAJOR", "BUG", "src/z.ts"),
  makeIssue("critical", "CRITICAL", "VULNERABILITY"),
  makeIssue("blocker", "BLOCKER", "BUG"),
  makeIssue("duplicate", "MINOR", "CODE_SMELL"),
  makeIssue("duplicate", "MAJOR", "BUG", "src/a.ts")
];

console.log("1. Testing priority ordering...");

const prioritized = prioritizeIssues(sampleIssues);

assert.deepEqual(
  prioritized.map((issue) => issue.key),
  ["blocker", "critical", "duplicate", "z-major", "minor"]
);

assert.equal(prioritized[0].priorityScore, 530);
assert.equal(prioritized[1].priorityScore, 440);

console.log("Priority ordering passed.");

console.log("\n2. Testing duplicate removal...");

const duplicates = prioritized.filter(
  (issue) => issue.key === "duplicate"
);

assert.equal(duplicates.length, 1);
assert.equal(duplicates[0].severity, "MAJOR");
assert.equal(duplicates[0].priorityScore, 330);

console.log("Duplicate removal passed.");

console.log("\n3. Testing processed issue filtering...");

const remaining = prioritizeIssues(
  sampleIssues,
  new Set(["blocker", "critical"])
);

assert.equal(
  remaining.some((issue) => issue.key === "blocker"),
  false
);

assert.equal(
  remaining.some((issue) => issue.key === "critical"),
  false
);

assert.equal(remaining.length, 3);

console.log("Processed issue filtering passed.");

console.log("\n4. Testing next issue selection...");

const nextIssue = selectNextIssue(sampleIssues);

assert.equal(nextIssue?.key, "blocker");

const noIssue = selectNextIssue([], new Set());

assert.equal(noIssue, null);

console.log("Next issue selection passed.");

console.log("\nISSUE QUEUE TEST PASSED");
