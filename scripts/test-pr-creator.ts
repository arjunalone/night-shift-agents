import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { SonarIssue } from "./issue-queue.js";
import { createDraftPullRequest } from "./pr-creator.js";
import type { VerificationReport } from "./verifier.js";

const execFileAsync = promisify(execFile);

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

const sampleIssue: SonarIssue = {
  key: "AaTestKey123",
  rule: "typescript:S8786",
  severity: "MAJOR",
  type: "CODE_SMELL",
  message: "Simplify this regular expression to reduce its runtime.",
  component: "demo/repo:src/app.ts",
  project: "demo/repo",
  status: "OPEN",
  line: 1
};

const passingVerification: VerificationReport = {
  success: true,
  repositoryPath: "/tmp/demo",
  checksRequested: 1,
  checksExecuted: 1,
  results: [
    {
      name: "typecheck",
      success: true,
      exitCode: 0,
      timedOut: false,
      stdout: "",
      stderr: "",
      outputTruncated: false,
      durationMs: 120
    }
  ],
  durationMs: 120
};

const failingVerification: VerificationReport = {
  ...passingVerification,
  success: false,
  results: [{ ...passingVerification.results[0]!, success: false, exitCode: 1 }]
};

const tempDir = await mkdtemp(path.join(tmpdir(), "nightshift-pr-creator-test-"));
const bareOrigin = path.join(tempDir, "origin.git");
const repoDir = path.join(tempDir, "repo");
const fakeBinDir = path.join(tempDir, "bin");
const fakeGhScript = path.join(tempDir, "fake-gh.mjs");
const fakeGhBin = path.join(fakeBinDir, "gh");
const ghModeFile = path.join(tempDir, "gh-mode.txt");
const ghLogFile = path.join(tempDir, "gh-log.jsonl");

const originalPath = process.env.PATH;
const originalSonarToken = process.env.SONAR_TOKEN;
const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
const originalGeminiKey = process.env.GEMINI_API_KEY;

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

try {
  await mkdir(repoDir, { recursive: true });
  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await mkdir(fakeBinDir, { recursive: true });

  await writeFile(
    fakeGhScript,
    `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const mode = readFileSync(${JSON.stringify(ghModeFile)}, "utf8").trim();
appendFileSync(
  ${JSON.stringify(ghLogFile)},
  JSON.stringify({
    args,
    leaked: {
      SONAR_TOKEN: process.env.SONAR_TOKEN ?? null,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null
    }
  }) + "\\n"
);
if (args[0] === "pr" && args[1] === "view") {
  if (mode === "existing") {
    process.stdout.write(JSON.stringify({ url: "https://github.com/demo/repo/pull/42", number: 42 }) + "\\n");
    process.exit(0);
  }
  if (mode === "existing_bad") {
    process.stdout.write(JSON.stringify({ url: 123 }) + "\\n");
    process.exit(0);
  }
  process.exit(1);
}
if (args[0] === "pr" && args[1] === "create") {
  process.stdout.write("https://github.com/demo/repo/pull/7\\n");
  process.exit(0);
}
process.exit(2);
`,
    "utf8"
  );
  await writeFile(
    fakeGhBin,
    `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(fakeGhScript)} "$@"\n`,
    "utf8"
  );
  await chmod(fakeGhBin, 0o755);
  await writeFile(ghModeFile, "create", "utf8");

  process.env.PATH = `${fakeBinDir}:${originalPath ?? ""}`;
  process.env.SONAR_TOKEN = "sentinel-sonar";
  process.env.OPENROUTER_API_KEY = "sentinel-openrouter";
  process.env.GEMINI_API_KEY = "sentinel-gemini";

  // Set up local bare origin + repo on main
  await git(tempDir, ["init", "--bare", bareOrigin]);
  await git(repoDir, ["init", "-b", "main"]);
  await git(repoDir, ["config", "user.name", "NightShift Test"]);
  await git(repoDir, ["config", "user.email", "test@example.invalid"]);
  await git(repoDir, ["remote", "add", "origin", bareOrigin]);
  await writeFile(path.join(repoDir, "src/app.ts"), "export const v = 1;\n", "utf8");
  await writeFile(path.join(repoDir, "src/old.txt"), "rename me\n", "utf8");
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "initial"]);
  await git(repoDir, ["push", "-u", "origin", "main"]);

  // 1. Failing verification blocked
  await assert.rejects(
    () =>
      createDraftPullRequest({
        worktreePath: repoDir,
        issue: sampleIssue,
        verification: failingVerification
      }),
    /local verification did not pass/
  );

  // 2. Protected branch blocked
  await assert.rejects(
    () =>
      createDraftPullRequest({
        worktreePath: repoDir,
        issue: sampleIssue,
        verification: passingVerification
      }),
    /protected branch/
  );

  // 3. Detached HEAD blocked
  const headSha = await git(repoDir, ["rev-parse", "HEAD"]);
  await git(repoDir, ["checkout", "--detach", headSha]);
  await assert.rejects(
    () =>
      createDraftPullRequest({
        worktreePath: repoDir,
        issue: sampleIssue,
        verification: passingVerification
      }),
    /detached HEAD/
  );

  // 4. Clean feature branch blocked
  await git(repoDir, ["checkout", "-b", "nightshift/test-fix"]);
  await assert.rejects(
    () =>
      createDraftPullRequest({
        worktreePath: repoDir,
        issue: sampleIssue,
        verification: passingVerification
      }),
    /no changed files found/
  );
  console.log("PASS: verification, protected branch, detached HEAD, and clean tree guards");

  // 5. Blocked sensitive and SQLite files
  await writeFile(path.join(repoDir, ".env.local"), "DUMMY=1\n", "utf8");
  await writeFile(path.join(repoDir, "cache.sqlite-wal"), "bin", "utf8");
  await assert.rejects(
    () =>
      createDraftPullRequest({
        worktreePath: repoDir,
        issue: sampleIssue,
        verification: passingVerification
      }),
    /sensitive or database files/
  );
  await unlink(path.join(repoDir, ".env.local"));
  await unlink(path.join(repoDir, "cache.sqlite-wal"));
  console.log("PASS: sensitive and sqlite-wal file blocking");

  // 6. Dry run allows .env.example and handles git mv rename parsing
  await writeFile(path.join(repoDir, ".env.example"), "EXAMPLE=1\n", "utf8");
  await git(repoDir, ["mv", "src/old.txt", "src/new.txt"]);
  const dry = await createDraftPullRequest({
    worktreePath: repoDir,
    issue: sampleIssue,
    verification: passingVerification,
    dryRun: true
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.created, false);
  assert.ok(dry.changedFiles.includes(".env.example"));
  assert.ok(dry.changedFiles.includes("src/new.txt"));
  assert.ok(dry.changedFiles.includes("src/old.txt"));
  await unlink(path.join(repoDir, ".env.example"));
  await git(repoDir, ["reset", "--hard", "HEAD"]);
  console.log("PASS: dryRun with .env.example allowance and rename parsing");

  // 7. Existing PR idempotency
  await writeFile(ghModeFile, "existing", "utf8");
  await writeFile(path.join(repoDir, "src/app.ts"), "export const v = 2;\n", "utf8");
  const existing = await createDraftPullRequest({
    worktreePath: repoDir,
    issue: sampleIssue,
    verification: passingVerification
  });
  assert.equal(existing.existingPr, true);
  assert.equal(existing.created, false);
  assert.equal(existing.prNumber, 42);
  assert.equal(existing.prUrl, "https://github.com/demo/repo/pull/42");
  console.log("PASS: existing PR idempotency");

  // 8. Staged-diff secret scan blocks commit and resets index
  await writeFile(ghModeFile, "create", "utf8");
  const syntheticToken = ["ghp", "A".repeat(24)].join("_");
  await writeFile(
    path.join(repoDir, "src/app.ts"),
    `export const leak = "${syntheticToken}";\n`,
    "utf8"
  );
  await assert.rejects(
    () =>
      createDraftPullRequest({
        worktreePath: repoDir,
        issue: sampleIssue,
        verification: passingVerification
      }),
    /potential secret pattern.*github_token/
  );
  const stagedAfterBlock = await git(repoDir, ["diff", "--cached", "--name-only"]);
  assert.equal(stagedAfterBlock, "");
  console.log("PASS: staged-diff secret scan blocks and unstages");

  // 9. Happy path (also exercises invalid gh pr view JSON fallback + env secret stripping)
  await writeFile(ghModeFile, "existing_bad", "utf8");
  await writeFile(path.join(repoDir, "src/app.ts"), "export const v = 3;\n", "utf8");
  const created = await createDraftPullRequest({
    worktreePath: repoDir,
    issue: sampleIssue,
    verification: passingVerification,
    summary: "Replaced regex with safe literal check."
  });
  assert.equal(created.created, true);
  assert.equal(created.existingPr, false);
  assert.equal(created.prNumber, 7);
  assert.equal(created.prUrl, "https://github.com/demo/repo/pull/7");
  assert.equal(created.commitSha, await git(repoDir, ["rev-parse", "HEAD"]));

  const ghCalls = (await readFile(ghLogFile, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { args: string[]; leaked: Record<string, string | null> });
  const createCall = ghCalls.find((c) => c.args[0] === "pr" && c.args[1] === "create");
  assert.ok(createCall);
  assert.ok(createCall.args.includes("--draft"));
  assert.ok(createCall.args.includes("main"));
  assert.ok(createCall.args.some((a) => a.includes("Agent Summary")));
  for (const call of ghCalls) {
    assert.equal(call.leaked.SONAR_TOKEN, null);
    assert.equal(call.leaked.OPENROUTER_API_KEY, null);
    assert.equal(call.leaked.GEMINI_API_KEY, null);
  }
  console.log("PASS: draft PR creation, bad existing-PR fallback, and gh env stripping");

  console.log("ALL PR CREATOR TESTS PASSED");
} finally {
  restoreEnv("PATH", originalPath);
  restoreEnv("SONAR_TOKEN", originalSonarToken);
  restoreEnv("OPENROUTER_API_KEY", originalOpenRouterKey);
  restoreEnv("GEMINI_API_KEY", originalGeminiKey);
  await rm(tempDir, { recursive: true, force: true });
}
