import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DecisionMemory } from "./decision-memory.js";
import type { SonarIssue } from "./issue-queue.js";
import { processNextJob } from "./issue-worker.js";
import type { JobStore } from "./job-store.js";
import type { DecisionResult } from "./omega-decision.js";

const execFileAsync = promisify(execFile);

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd, encoding: "utf8" });
}

interface FakeJob {
  id: number;
  projectKey: string;
  issueKey: string;
  issue: unknown;
  leaseToken: string;
}

function makeFakeStore(job: FakeJob | null) {
  const transitions: { state: string; extra?: Record<string, unknown> }[] = [];
  const store = {
    claimNext() {
      return job;
    },
    renewLease() {
      return true;
    },
    transition(
      _id: number,
      _token: string,
      state: string,
      extra?: Record<string, unknown>
    ) {
      transitions.push(extra ? { state, extra } : { state });
    }
  } as unknown as JobStore;
  return { store, transitions };
}

function makeIssue(key: string): SonarIssue {
  return {
    key,
    rule: "typescript:S8786",
    severity: "MAJOR",
    type: "CODE_SMELL",
    message: "Simplify this regular expression.",
    component: "demo/repo:src/app.ts",
    project: "demo/repo",
    status: "OPEN",
    line: 1
  };
}

function makeDecision(
  issueKey: string,
  decision: "FIX" | "SKIP" | "DEFER"
): DecisionResult {
  return {
    issueKey,
    requestedDecision: decision,
    decision,
    confidence: 0.92,
    impact: 0.5,
    effectiveImpact: 0.6,
    complexity: 1,
    regressionRisk: 0.1,
    testability: 0.9,
    evidenceQuality: 0.9,
    evidence: ["src/app.ts:1 confirmed."],
    reasoning: `Synthetic ${decision} decision for worker test.`,
    priorityScore: 80,
    autonomousEligible: decision === "FIX",
    overrides: decision === "DEFER" ? ["Policy override for test."] : [],
    memoryCount: 0
  };
}

const tempDir = await mkdtemp(path.join(tmpdir(), "nightshift-worker-test-"));
const repoDir = path.join(tempDir, "repo");
const modeFile = path.join(tempDir, "tirion-mode.txt");
const fakeScript = path.join(tempDir, "fake-tirion.mjs");
const fakeBin = path.join(tempDir, "fake-tirion.sh");
const originalTirionBin = process.env.TIRION_BIN;

try {
  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await writeFile(
    path.join(repoDir, "package.json"),
    JSON.stringify({
      name: "worker-fixture",
      private: true,
      scripts: { ok: "exit 0", fail: "exit 1" }
    }),
    "utf8"
  );
  await writeFile(path.join(repoDir, "src/app.ts"), "export const x = 1;\n", "utf8");
  await git(repoDir, ["init", "-b", "main"]);
  await git(repoDir, ["config", "user.name", "NightShift Test"]);
  await git(repoDir, ["config", "user.email", "test@example.invalid"]);
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "init"]);

  await writeFile(
    fakeScript,
    `import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const base = {
  tools: { calls: 1, errors: 0, denials: 0 },
  permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
  sandbox_degraded: false,
  approval_bypass: false
};
if (mode === "edit_ok") {
  writeFileSync(path.join(process.cwd(), "src/app.ts"), "export const x = 2;\\n", "utf8");
  process.stdout.write(JSON.stringify({
    ...base,
    outcome: { status: "completed" },
    exit_classification: "success",
    final_text: "Edited src/app.ts."
  }) + "\\n");
  process.exit(0);
}
if (mode === "no_diff") {
  process.stdout.write(JSON.stringify({
    ...base,
    outcome: { status: "completed" },
    exit_classification: "success",
    final_text: "No changes needed."
  }) + "\\n");
  process.exit(0);
}
if (mode === "timeout") {
  process.stderr.write("warning: --timeout elapsed; cancelling\\n");
  process.stdout.write(JSON.stringify({
    ...base,
    outcome: { status: "cancelled" },
    exit_classification: "cancelled"
  }) + "\\n");
  process.exit(1);
}
if (mode === "rate_limit") {
  process.stderr.write("HTTP 429 rate limit exceeded\\n");
  process.stdout.write(JSON.stringify({
    ...base,
    outcome: { status: "failed" },
    exit_classification: "error"
  }) + "\\n");
  process.exit(1);
}
`,
    "utf8"
  );
  await writeFile(
    fakeBin,
    `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(fakeScript)} "$@"\n`,
    "utf8"
  );
  await chmod(fakeBin, 0o755);
  process.env.TIRION_BIN = fakeBin;

  const okCheck = [{ name: "ok", command: "npm", args: ["run", "ok"], timeoutSeconds: 15 }];
  const failCheck = [{ name: "fail", command: "npm", args: ["run", "fail"], timeoutSeconds: 15 }];

  // 1. Input validation & empty queue
  const empty = makeFakeStore(null);
  await assert.rejects(
    () => processNextJob(empty.store, { repositoryPath: " ", workerId: "w1", checks: okCheck }),
    /Repository path/
  );
  await assert.rejects(
    () => processNextJob(empty.store, { repositoryPath: repoDir, workerId: " ", checks: okCheck }),
    /Worker ID/
  );
  await assert.rejects(
    () => processNextJob(empty.store, { repositoryPath: repoDir, workerId: "w1", checks: [] }),
    /verification check/
  );
  const noJob = await processNextJob(empty.store, {
    repositoryPath: repoDir,
    workerId: "w1",
    checks: okCheck
  });
  assert.equal(noJob.processed, false);
  assert.equal(noJob.outcome, "no_job");
  console.log("PASS: validation guards and empty queue");

  const memory = new DecisionMemory(":memory:");

  // 2. Malformed SonarIssue payload caught safely
  const badStore = makeFakeStore({
    id: 1,
    projectKey: "demo/repo",
    issueKey: "BAD-1",
    issue: { key: "BAD-1" },
    leaseToken: "tok-1"
  });
  const badRes = await processNextJob(badStore.store, {
    repositoryPath: repoDir,
    workerId: "w1",
    checks: okCheck,
    memory
  });
  assert.equal(badRes.outcome, "needs_review");
  assert.match(badRes.message, /missing required SonarIssue fields/);
  assert.equal(badStore.transitions.at(-1)?.state, "needs_review");
  console.log("PASS: malformed issue payload handled safely");

  // 3. Triage DEFER and SKIP bypass worktree creation
  const deferStore = makeFakeStore({
    id: 2,
    projectKey: "demo/repo",
    issueKey: "DEF-1",
    issue: makeIssue("DEF-1"),
    leaseToken: "tok-2"
  });
  const deferRes = await processNextJob(deferStore.store, {
    repositoryPath: repoDir,
    workerId: "w1",
    checks: okCheck,
    memory,
    decisionEngine: { async evaluate() { return makeDecision("DEF-1", "DEFER"); } }
  });
  assert.equal(deferRes.triageDecision, "DEFER");
  assert.equal(deferRes.worktreePath, undefined);
  assert.equal(deferStore.transitions.at(-1)?.state, "needs_review");

  const skipStore = makeFakeStore({
    id: 3,
    projectKey: "demo/repo",
    issueKey: "SKP-1",
    issue: makeIssue("SKP-1"),
    leaseToken: "tok-3"
  });
  const skipRes = await processNextJob(skipStore.store, {
    repositoryPath: repoDir,
    workerId: "w1",
    checks: okCheck,
    memory,
    decisionEngine: { async evaluate() { return makeDecision("SKP-1", "SKIP"); } }
  });
  assert.equal(skipRes.triageDecision, "SKIP");
  assert.equal(skipRes.worktreePath, undefined);
  console.log("PASS: DEFER and SKIP short-circuit before worktree creation");

  // 4. Tirion timeout classification
  await writeFile(modeFile, "timeout", "utf8");
  const timeoutStore = makeFakeStore({
    id: 4,
    projectKey: "demo/repo",
    issueKey: "TO-1",
    issue: makeIssue("TO-1"),
    leaseToken: "tok-4"
  });
  const timeoutRes = await processNextJob(timeoutStore.store, {
    repositoryPath: repoDir,
    workerId: "w1",
    checks: okCheck,
    memory,
    decisionEngine: { async evaluate() { return makeDecision("TO-1", "FIX"); } }
  });
  assert.equal(timeoutRes.outcome, "needs_review");
  assert.equal(timeoutRes.rateLimited, undefined);
  assert.ok(timeoutRes.worktreePath);
  console.log("PASS: Tirion timeout handling");

  // 5. Tirion rate-limit classification
  await writeFile(modeFile, "rate_limit", "utf8");
  const rlStore = makeFakeStore({
    id: 5,
    projectKey: "demo/repo",
    issueKey: "RL-1",
    issue: makeIssue("RL-1"),
    leaseToken: "tok-5"
  });
  const rlRes = await processNextJob(rlStore.store, {
    repositoryPath: repoDir,
    workerId: "w1",
    checks: okCheck,
    memory,
    decisionEngine: { async evaluate() { return makeDecision("RL-1", "FIX"); } }
  });
  assert.equal(rlRes.rateLimited, true);
  console.log("PASS: Tirion 429 rate-limit handling");

  // 6. Tirion success with no file diff skips verification
  await writeFile(modeFile, "no_diff", "utf8");
  const noDiffStore = makeFakeStore({
    id: 6,
    projectKey: "demo/repo",
    issueKey: "ND-1",
    issue: makeIssue("ND-1"),
    leaseToken: "tok-6"
  });
  const noDiffRes = await processNextJob(noDiffStore.store, {
    repositoryPath: repoDir,
    workerId: "w1",
    checks: okCheck,
    memory,
    decisionEngine: { async evaluate() { return makeDecision("ND-1", "FIX"); } }
  });
  assert.deepEqual(noDiffRes.changedFiles, []);
  assert.equal(noDiffRes.verificationPassed, false);
  console.log("PASS: no-diff output skips verification");

  // 7. Full edit + verification PASS
  await writeFile(modeFile, "edit_ok", "utf8");
  const passStore = makeFakeStore({
    id: 7,
    projectKey: "demo/repo",
    issueKey: "PASS-1",
    issue: makeIssue("PASS-1"),
    leaseToken: "tok-7"
  });
  const passRes = await processNextJob(passStore.store, {
    repositoryPath: repoDir,
    workerId: "w1",
    checks: okCheck,
    memory,
    decisionEngine: { async evaluate() { return makeDecision("PASS-1", "FIX"); } }
  });
  assert.equal(passRes.verificationPassed, true);
  assert.deepEqual(passRes.changedFiles, ["src/app.ts"]);
  assert.deepEqual(
    passStore.transitions.map((t) => t.state),
    ["fixing", "verifying", "needs_review"]
  );
  console.log("PASS: full FIX -> edit -> verify PASS lifecycle");

  // 8. Full edit + verification FAIL
  const failStore = makeFakeStore({
    id: 8,
    projectKey: "demo/repo",
    issueKey: "FAIL-1",
    issue: makeIssue("FAIL-1"),
    leaseToken: "tok-8"
  });
  const failRes = await processNextJob(failStore.store, {
    repositoryPath: repoDir,
    workerId: "w1",
    checks: failCheck,
    memory,
    decisionEngine: { async evaluate() { return makeDecision("FAIL-1", "FIX"); } }
  });
  assert.equal(failRes.verificationPassed, false);
  assert.match(failRes.message, /Local verification failed/);
  console.log("PASS: full FIX -> edit -> verify FAIL lifecycle");

  console.log("ALL ISSUE WORKER TESTS PASSED");
} finally {
  if (originalTirionBin === undefined) {
    delete process.env.TIRION_BIN;
  } else {
    process.env.TIRION_BIN = originalTirionBin;
  }
  await rm(tempDir, { recursive: true, force: true });
}
