import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import path from "node:path";
import { access, mkdir } from "node:fs/promises";

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  issueId: string;
  branch: string;
  path: string;
  baseBranch: string;
}

export interface WorktreeStatus {
  branch: string;
  clean: boolean;
  changedFiles: string[];
}

const WORKTREE_FOLDER = "nightshift-worktrees";

async function git(
  cwd: string,
  args: string[]
): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 5 * 1024 * 1024
  });

  return result.stdout.trimEnd();
}

function createIssueSlug(issueId: string): string {
  const normalized = issueId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .replace(/-$/, "")
    .slice(0, 40);

  if (!normalized) {
    throw new Error("Issue ID must contain letters or numbers.");
  }

  const hash = createHash("sha256")
    .update(issueId)
    .digest("hex")
    .slice(0, 8);

  return `${normalized}-${hash}`;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function createWorktree(
  repositoryPath: string,
  issueId: string,
  baseBranch = "main"
): Promise<WorktreeInfo> {
  if (!issueId.trim()) {
    throw new Error("Issue ID cannot be empty.");
  }

  if (!/^[a-zA-Z0-9._/-]+$/.test(baseBranch)) {
    throw new Error("Invalid base branch name.");
  }

  const repositoryRoot = await git(
    repositoryPath,
    ["rev-parse", "--show-toplevel"]
  );

  const repositoryName = path.basename(repositoryRoot);
  const slug = createIssueSlug(issueId);

  const branch = `nightshift/${slug}`;

  const worktreeRoot = path.join(
    path.dirname(repositoryRoot),
    WORKTREE_FOLDER
  );

  const worktreePath = path.join(
    worktreeRoot,
    `${repositoryName}-${slug}`
  );

  await mkdir(worktreeRoot, { recursive: true });

  if (await pathExists(worktreePath)) {
    throw new Error(
      `Worktree directory already exists: ${worktreePath}`
    );
  }

  await git(repositoryRoot, [
    "check-ref-format",
    "--branch",
    baseBranch
  ]);

  const availableBaseBranches = await git(repositoryRoot, [
    "branch",
    "--list",
    "--format=%(refname:short)",
    baseBranch
  ]);

  if (!availableBaseBranches.split("\\n").includes(baseBranch)) {
    throw new Error(`Local base branch does not exist: ${baseBranch}`);
  }

  const existingBranches = await git(repositoryRoot, [
    "branch",
    "--list",
    "--format=%(refname:short)",
    branch
  ]);

  if (existingBranches.split("\\n").includes(branch)) {
    throw new Error(`Branch already exists: ${branch}`);
  }

  await git(repositoryRoot, [
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
    baseBranch
  ]);

  return {
    issueId,
    branch,
    path: worktreePath,
    baseBranch
  };
}

export async function getWorktreeStatus(
  worktreePath: string
): Promise<WorktreeStatus> {
  const root = await git(
    worktreePath,
    ["rev-parse", "--show-toplevel"]
  );

  const branch = await git(
    root,
    ["branch", "--show-current"]
  );

  const output = await git(
    root,
    ["status", "--porcelain=v1", "--untracked-files=all"]
  );

  const changedFiles = output
    ? output.split("\n").map((line) => line.slice(3))
    : [];

  return {
    branch,
    clean: changedFiles.length === 0,
    changedFiles
  };
}

export async function removeWorktree(
  repositoryPath: string,
  worktreePath: string
): Promise<void> {
  const repositoryRoot = await git(
    repositoryPath,
    ["rev-parse", "--show-toplevel"]
  );

  const managedRoot = path.resolve(
    path.dirname(repositoryRoot),
    WORKTREE_FOLDER
  );

  const targetPath = path.resolve(worktreePath);

  if (
    path.dirname(targetPath) !== managedRoot
  ) {
    throw new Error(
      "Refusing to remove a directory outside the managed worktree folder."
    );
  }

  const status = await getWorktreeStatus(targetPath);

  if (!status.clean) {
    throw new Error(
      `Worktree has uncommitted changes. Refusing removal: ${targetPath}`
    );
  }

  await git(repositoryRoot, [
    "worktree",
    "remove",
    targetPath
  ]);
}
