import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createRepoContext } from "./repo-context.js";
import type { SonarIssue } from "./issue-queue.js";

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), "nightshift-context-")
);

try {
  fs.mkdirSync(path.join(root, "api"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests"));

  fs.writeFileSync(
    path.join(root, "requirements.txt"),
    "Flask==3.0.0\n"
  );

  const source = Array.from(
    { length: 100 },
    (_, index) => `line ${index + 1}`
  ).join("\n");

  fs.writeFileSync(path.join(root, "api", "app.py"), source);

  const issue: SonarIssue = {
    key: "TEST-001",
    rule: "python:S1234",
    severity: "MAJOR",
    type: "CODE_SMELL",
    message: "Test finding",
    component: "test-project:api/app.py",
    project: "test-project",
    line: 50,
    status: "OPEN"
  };

  const context = createRepoContext(root, issue);

  assert.equal(context.language, "Python");
  assert.equal(context.framework, "Flask");
  assert.equal(context.hasTests, true);
  assert.equal(context.filePath, path.join("api", "app.py"));
  assert.ok(context.sourceSnippet);
  assert.ok(context.sourceSnippet.includes("50: line 50"));
  assert.ok(context.sourceSnippet.includes("20: line 20"));
  assert.ok(context.sourceSnippet.includes("80: line 80"));

  console.log("PASS: language detection");
  console.log("PASS: Flask detection");
  console.log("PASS: test directory detection");
  console.log("PASS: Sonar component path resolution");
  console.log("PASS: source context extraction");

  const outsideIssue: SonarIssue = {
    ...issue,
    component: "test-project:../outside.py"
  };

  const outsideContext = createRepoContext(root, outsideIssue);

  assert.equal(outsideContext.filePath, null);
  assert.equal(outsideContext.sourceSnippet, null);

  console.log("PASS: rejects paths outside repository");

  console.log("\nALL REPO CONTEXT TESTS PASSED");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
