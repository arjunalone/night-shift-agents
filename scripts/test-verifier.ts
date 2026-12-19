import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { verifyRepository } from "./verifier.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

const tempRoot = await mkdtemp(
  path.join(tmpdir(), "nightshift-verifier-test-")
);

const repoPath = path.join(tempRoot, "repo");

try {
  console.log("1. Creating temporary Git repository...");

  await (await import("node:fs/promises")).mkdir(repoPath);
  await git(repoPath, ["init", "-b", "main"]);
  await git(repoPath, ["config", "user.name", "NightShift Test"]);
  await git(repoPath, [
    "config", "user.email", "nightshift-test@example.com"
  ]);

  console.log("\n2. Testing passing, failing and timed-out commands...");

  const report = await verifyRepository({
    cwd: repoPath,
    stopOnFailure: false,
    checks: [
      {
        name: "passing-check",
        command: process.execPath,
        args: ["-e", "process.stdout.write('VERIFY_PASS')"],
        timeoutSeconds: 10
      },
      {
        name: "failing-check",
        command: process.execPath,
        args: [
          "-e",
          "process.stderr.write('EXPECTED_FAILURE'); process.exit(7)"
        ],
        timeoutSeconds: 10
      },
      {
        name: "timeout-check",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        timeoutSeconds: 1
      }
    ]
  });

  console.log("\n===== VERIFICATION REPORT =====");
  console.log(JSON.stringify(report, null, 2));

  assert.equal(report.checksRequested, 3);
  assert.equal(report.checksExecuted, 3);
  assert.equal(report.success, false);

  assert.equal(report.results[0].success, true);
  assert.equal(report.results[0].stdout, "VERIFY_PASS");

  assert.equal(report.results[1].success, false);
  assert.equal(report.results[1].exitCode, 7);
  assert.ok(report.results[1].stderr.includes("EXPECTED_FAILURE"));

  assert.equal(report.results[2].success, false);
  assert.equal(report.results[2].timedOut, true);

  console.log("\nAll three verifier behaviours passed.");
  console.log("VERIFIER TEST PASSED");
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
