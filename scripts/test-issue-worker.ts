import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { JobStore } from "./job-store.js";
import { processNextJob } from "./issue-worker.js";
import { removeWorktree } from "./worktree-manager.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8"
  });

  return String(result.stdout).trimEnd();
}

const tempRoot = await mkdtemp(
  path.join(tmpdir(), "nightshift-worker-test-")
);

const repoPath = path.join(tempRoot, "test-repo");
const dbPath = path.join(tempRoot, "test.sqlite");

let store: JobStore | undefined;
let worktreePath: string | undefined;

try {
  console.log("1. Creating temporary repository...");

  await mkdir(path.join(repoPath, "src"), { recursive: true });

  await git(repoPath, ["init", "-b", "main"]);
  await git(repoPath, ["config", "user.name", "NightShift Test"]);
  await git(repoPath, [
    "config", "user.email", "nightshift-test@example.com"
  ]);

  await (await import("node:fs/promises")).writeFile(
    path.join(repoPath, "src/greeting.js"),
    'var greeting = "Hello from NightShift";\nconsole.log(greeting);\n'
  );

  await git(repoPath, ["add", "."]);
  await git(repoPath, ["commit", "-m", "Initial fixture"]);

  console.log("\n2. Creating temporary SQLite job...");

  store = new JobStore({ dbPath });

  const jobId = store.enqueue({
    projectKey: "nightshift-fixture",
    issueKey: "FIXTURE-001",
    priorityScore: 330,
    issue: {
      key: "FIXTURE-001",
      rule: "javascript:S3504",
      severity: "MAJOR",
      type: "CODE_SMELL",
      message: 'Use "const" instead of "var".',
      component: "nightshift-fixture:src/greeting.js",
      project: "nightshift-fixture",
      line: 1,
      status: "OPEN"
    }
  });

  console.log("Job ID:", jobId);

  console.log("\n3. Running the complete worker...");

  const result = await processNextJob(store, {
    repositoryPath: repoPath,
    workerId: "worker-smoke-test",
    baseBranch: "main",
    leaseMs: 300_000,
    timeoutSeconds: 180,
    maxModelRequests: 8,
    checks: [
      {
        name: "greeting-const-check",
        command: process.execPath,
        args: [
          "-e",
          "const fs = require('node:fs'); const assert = require('node:assert/strict'); const source = fs.readFileSync('src/greeting.js', 'utf8'); assert.match(source, /\\bconst\\s+greeting\\s*=/);"
        ],
        timeoutSeconds: 15
      }
    ]
  });

  console.log("\n===== WORKER RESULT =====");
  console.log(JSON.stringify(result, null, 2));

  if (result.jobId !== undefined) {
    const debugJob = store.getJob(result.jobId);
    if (debugJob?.lastError || !result.verificationPassed) {
      console.log("\n===== JOB DEBUG =====");
      console.log(JSON.stringify({
        state: debugJob?.state,
        lastError: debugJob?.lastError,
        tirionResult: debugJob?.tirionResult
      }, null, 2));
    }
  }

  assert.equal(result.processed, true);
  assert.equal(result.outcome, "needs_review");
  assert.ok(result.worktreePath);

  worktreePath = result.worktreePath;

  console.log("\n4. Checking actual source modification...");

  const source = await readFile(
    path.join(worktreePath, "src/greeting.js"),
    "utf8"
  );

  assert.match(source, /\bconst\s+greeting\s*=/);
  console.log(source);

  console.log("\n5. Checking Git changes...");

  const status = await git(
    worktreePath,
    ["status", "--porcelain=v1", "--untracked-files=all"]
  );

  const changedFiles = status
    ? status.split("\n").map((line) => line.slice(3))
    : [];

  console.log("Changed files:", changedFiles);

  assert.deepEqual(changedFiles, ["src/greeting.js"]);

  console.log("\n6. Checking persistent SQLite result...");

  const job = store.getJob(jobId);

  assert.ok(job);
  assert.equal(job.state, "needs_review");
  assert.ok(job.tirionResult);
  assert.ok(job.verificationResult);

  const verification = job.verificationResult as {
    success?: boolean;
    checksExecuted?: number;
  };

  assert.equal(verification.success, true);
  assert.equal(verification.checksExecuted, 1);

  console.log("Job state:", job.state);
  console.log("Attempt count:", job.attempts);
  console.log("Verification successful:", verification.success);
  console.log("Audit events:", store.listEvents(jobId).length);

  console.log("\nEND-TO-END WORKER TEST PASSED");
} finally {
  if (worktreePath) {
    await git(worktreePath, ["reset", "--hard", "HEAD"])
      .catch(() => "");

    await git(worktreePath, ["clean", "-fd"])
      .catch(() => "");

    await removeWorktree(repoPath, worktreePath)
      .catch((error) => {
        console.error("Worktree cleanup warning:", error);
      });
  }

  store?.close();
  await rm(tempRoot, { recursive: true, force: true });
}
