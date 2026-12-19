import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { runTirion } from "./tirion-runner.js";
import {
  createWorktree,
  getWorktreeStatus,
  removeWorktree
} from "./worktree-manager.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8"
  });

  return String(result.stdout).trim();
}

const expectedContent = "Hello from NightShift.";

const tempRoot = await mkdtemp(
  path.join(tmpdir(), "nightshift-edit-test-")
);

const repoPath = path.join(tempRoot, "test-repo");

let worktreePath: string | undefined;

try {
  console.log("1. Creating temporary Git repository...");

  await mkdir(path.join(repoPath, "src"), { recursive: true });

  await git(repoPath, ["init", "-b", "main"]);
  await git(repoPath, ["config", "user.name", "NightShift Test"]);
  await git(repoPath, [
    "config", "user.email", "nightshift-test@example.com"
  ]);

  await writeFile(
    path.join(repoPath, "src/message.txt"),
    "BUG: greeting is missing\n"
  );

  await git(repoPath, ["add", "."]);
  await git(repoPath, ["commit", "-m", "Initial test fixture"]);

  console.log("2. Creating isolated worktree...");

  const worktree = await createWorktree(
    repoPath,
    "tirion-edit-smoke-test",
    "main"
  );

  worktreePath = worktree.path;

  console.log("Branch:", worktree.branch);

  console.log("3. Asking Tirion to modify exactly one file...");

  const result = await runTirion({
    cwd: worktree.path,
    timeoutSeconds: 180,
    maxModelRequests: 8,
    prompt: [
      "Open src/message.txt and replace its entire contents with:",
      expectedContent,
      "Do not inspect or modify any other file.",
      "Do not create files, commit, or push.",
      "Read src/message.txt after writing and verify its contents.",
      "Then finish the task."
    ].join("\n")
  });

  console.log("\n===== TIRION RESULT =====");
  console.log(JSON.stringify(result, null, 2));

  if (!result.success) {
    throw new Error(result.error ?? "Tirion execution failed.");
  }

  console.log("\n4. Verifying the actual file...");

  const actualContent = (
    await readFile(
      path.join(worktree.path, "src/message.txt"),
      "utf8"
    )
  ).trim();

  if (actualContent !== expectedContent) {
    throw new Error(
      `Unexpected file contents: ${JSON.stringify(actualContent)}`
    );
  }

  console.log("File contents verified.");

  console.log("\n5. Checking changed files...");

  const status = await getWorktreeStatus(worktree.path);

  console.log("Changed files:", status.changedFiles);

  if (
    status.changedFiles.length !== 1 ||
    status.changedFiles[0] !== "src/message.txt"
  ) {
    throw new Error("Tirion modified unexpected files.");
  }

  console.log("\nTIRION EDIT INTEGRATION TEST PASSED");
} finally {
  if (worktreePath) {
    // Safe because this is a disposable test repository.
    await execFileAsync(
      "git",
      ["reset", "--hard", "HEAD"],
      { cwd: worktreePath }
    ).catch(() => undefined);

    await execFileAsync(
      "git",
      ["clean", "-fd"],
      { cwd: worktreePath }
    ).catch(() => undefined);

    await removeWorktree(repoPath, worktreePath)
      .catch((error: unknown) => {
        console.error("Worktree cleanup warning:", error);
      });
  }

  await rm(tempRoot, { recursive: true, force: true });
}
