import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createWorktree,
  getWorktreeStatus,
  removeWorktree
} from "./worktree-manager.js";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8"
  });

  return String(result.stdout).trim();
}

const tempRoot = await mkdtemp(
  path.join(tmpdir(), "nightshift-worktree-test-")
);

const repoPath = path.join(tempRoot, "repo");

try {
  await mkdir(repoPath);

  await runGit(repoPath, ["init", "-b", "main"]);
  await runGit(repoPath, [
    "config", "user.name", "NightShift Test"
  ]);
  await runGit(repoPath, [
    "config", "user.email", "nightshift-test@example.com"
  ]);

  await writeFile(
    path.join(repoPath, "README.md"),
    "# Temporary Worktree Test\n"
  );

  await runGit(repoPath, ["add", "README.md"]);
  await runGit(repoPath, ["commit", "-m", "Initial test commit"]);

  console.log("1. Creating isolated worktree...");

  const worktree = await createWorktree(
    repoPath,
    "smoke-test-20261219",
    "main"
  );

  console.log("Branch:", worktree.branch);
  console.log("Path:", worktree.path);

  console.log("\n2. Checking worktree status...");

  const status = await getWorktreeStatus(worktree.path);

  if (!status.clean || status.branch !== worktree.branch) {
    throw new Error("Worktree status verification failed.");
  }

  console.log("Clean:", status.clean);
  console.log("Branch matches:", status.branch === worktree.branch);

  console.log("\n3. Testing protection for uncommitted changes...");

  const dirtyFile = path.join(worktree.path, "uncommitted.txt");
  await writeFile(dirtyFile, "This change must be preserved.\\n");

  let removalBlocked = false;

  try {
    await removeWorktree(repoPath, worktree.path);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("uncommitted changes")
    ) {
      removalBlocked = true;
    } else {
      throw error;
    }
  }

  if (!removalBlocked) {
    throw new Error("Safety check failed: dirty worktree was not protected.");
  }

  console.log("Dirty worktree removal correctly blocked.");

  await rm(dirtyFile, { force: true });

  console.log("\\n4. Removing clean worktree...");

  await removeWorktree(repoPath, worktree.path);

  console.log("Worktree removed successfully.");

  console.log("\nWORKTREE MANAGER TEST PASSED");
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
