import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import type { SonarIssue } from "./issue-queue.js";
import type { VerificationReport } from "./verifier.js";

const execFileAsync = promisify(execFile);

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519"
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
  ".sqlite",
  ".db"
]);

const ALLOWED_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template"
]);

export interface DraftPrOptions {
  worktreePath: string;
  issue: SonarIssue;
  verification: VerificationReport;
  baseBranch?: string;
  summary?: string;
  dryRun?: boolean;
}

export interface DraftPrResult {
  created: boolean;
  existingPr: boolean;
  dryRun: boolean;
  branch: string;
  baseBranch: string;
  changedFiles: string[];
  commitSha?: string;
  prUrl?: string;
  prNumber?: number;
  message: string;
}

function buildGhEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SONAR_TOKEN;
  delete env.OPENROUTER_API_KEY;
  delete env.DEEPSEEK_API_KEY;
  delete env.GEMINI_API_KEY;
  delete env.OPENAI_API_KEY;
  return env;
}

const DEFAULT_CMD_TIMEOUT_MS = 60_000;
const NETWORK_CMD_TIMEOUT_MS = 120_000;

const DIFF_SECRET_RULES: readonly { name: string; pattern: RegExp }[] = [
  { name: "github_token", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "openrouter_key", pattern: /sk-or-v1-[A-Za-z0-9]{16,}/ },
  { name: "google_api_key", pattern: /AIza[0-9A-Za-z_-]{30,}/ },
  { name: "sonar_token", pattern: /sq[pu]_[a-fA-F0-9]{20,}/ },
  { name: "aws_access_key", pattern: /AKIA[0-9A-Z]{16}/ },
  { name: "private_key_block", pattern: /-----BEGIN [A-Z ]{1,32}PRIVATE KEY-----/ }
];

function scanDiffForSecrets(diffText: string): { file: string; rule: string }[] {
  const hits: { file: string; rule: string }[] = [];
  let currentFile = "unknown";
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6);
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) {
      continue;
    }
    for (const rule of DIFF_SECRET_RULES) {
      if (rule.pattern.test(line)) {
        hits.push({ file: currentFile, rule: rule.name });
      }
    }
  }
  return hits;
}

async function runCmd(
  command: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs = DEFAULT_CMD_TIMEOUT_MS
): Promise<string> {
  const { stdout } = await execFileAsync(command, args, {
    cwd,
    env: env ?? buildGhEnv(),
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: timeoutMs
  });
  return stdout;
}

function isBlockedFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (ALLOWED_ENV_TEMPLATES.has(base)) return false;
  if (SENSITIVE_BASENAMES.has(base) || base.startsWith(".env.")) return true;
  if (base.endsWith(".sqlite-wal") || base.endsWith(".sqlite-shm")) return true;
  return SENSITIVE_EXTENSIONS.has(path.extname(base));
}

async function listChangedFiles(cwd: string): Promise<string[]> {
  const raw = await runCmd("git", ["status", "--porcelain", "-z"], cwd);
  const entries = raw.split("\0").filter((entry) => entry.length > 0);
  const files = new Set<string>();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) files.add(filePath);
    if (status.includes("R") || status.includes("C")) {
      const origPath = entries[i + 1];
      if (origPath) files.add(origPath);
      i += 1;
    }
  }

  return Array.from(files);
}

function buildCommitMessage(issue: SonarIssue): string {
  const shortMsg = issue.message.replace(/\s+/g, " ").trim().slice(0, 60);
  return `fix(${issue.rule}): ${shortMsg} [${issue.key}]`;
}

function buildPrTitle(issue: SonarIssue): string {
  return `[NightShift] Fix ${issue.rule}: ${issue.message.replace(/\s+/g, " ").trim()}`.slice(0, 120);
}

function buildPrBody(
  issue: SonarIssue,
  changedFiles: string[],
  verification: VerificationReport,
  summary?: string
): string {
  const fileLines = changedFiles.map((file) => `- \`${file}\``).join("\n");
  const checkLines = verification.results
    .map((check) => {
      const label = check.success ? "PASSED" : "FAILED";
      return `- \`${check.name}\`: ${label} (${check.durationMs} ms)`;
    })
    .join("\n");

  const sections = [
    "## NightShift Autonomous Repair (Draft — Human Review Required)",
    "",
    "| Field | Value |",
    "| :--- | :--- |",
    `| **Issue Key** | \`${issue.key}\` |`,
    `| **Rule** | \`${issue.rule}\` |`,
    `| **Severity / Type** | ${issue.severity} / ${issue.type} |`,
    `| **Component** | \`${issue.component}\`${issue.line ? ` (line ${issue.line})` : ""} |`,
    `| **Message** | ${issue.message.replace(/\r?\n/g, " ")} |`,
    "",
    "### Changed Files",
    fileLines,
    "",
    "### Local Verification",
    checkLines
  ];

  if (summary && summary.trim()) {
    sections.push("", "### Agent Summary", summary.trim().slice(0, 2000));
  }

  sections.push(
    "",
    "### Safety Notes",
    "- Opened as a **draft pull request**; automatic merging is disabled.",
    "- Confirm fresh SonarQube Cloud PR analysis shows this issue resolved and the Quality Gate passing before marking ready for review."
  );

  return sections.join("\n");
}

async function findExistingPr(
  cwd: string,
  branch: string
): Promise<{ url: string; number: number } | null> {
  try {
    const out = await runCmd(
      "gh",
      ["pr", "view", branch, "--json", "url,number"],
      cwd
    );
    const parsed = JSON.parse(out) as { url?: unknown; number?: unknown };
    if (typeof parsed.url === "string" && typeof parsed.number === "number") {
      return { url: parsed.url, number: parsed.number };
    }
    return null;
  } catch {
    return null;
  }
}

export async function createDraftPullRequest(
  options: DraftPrOptions
): Promise<DraftPrResult> {
  const cwd = path.resolve(options.worktreePath);
  const baseBranch = options.baseBranch ?? "main";
  const dryRun = options.dryRun === true;

  if (!options.verification.success) {
    throw new Error(
      "Refusing to open a pull request: local verification did not pass."
    );
  }

  const branch = (
    await runCmd("git", ["branch", "--show-current"], cwd)
  ).trim();

  if (!branch) {
    throw new Error("Refusing to open a pull request from a detached HEAD.");
  }

  const protectedBranches = new Set(["main", "master", baseBranch]);
  if (protectedBranches.has(branch)) {
    throw new Error(
      `Refusing to commit or push directly on protected branch "${branch}".`
    );
  }

  const changedFiles = await listChangedFiles(cwd);
  if (changedFiles.length === 0) {
    throw new Error("Refusing to open a pull request: no changed files found.");
  }

  const blocked = changedFiles.filter(isBlockedFile);
  if (blocked.length > 0) {
    throw new Error(
      `Refusing to stage sensitive or database files: ${blocked.join(", ")}`
    );
  }

  if (dryRun) {
    return {
      created: false,
      existingPr: false,
      dryRun: true,
      branch,
      baseBranch,
      changedFiles,
      message: `Dry run OK: would commit ${changedFiles.length} file(s), push "${branch}", and open a draft PR targeting "${baseBranch}".`
    };
  }

  const existing = await findExistingPr(cwd, branch);
  if (existing) {
    return {
      created: false,
      existingPr: true,
      dryRun: false,
      branch,
      baseBranch,
      changedFiles,
      prUrl: existing.url,
      prNumber: existing.number,
      message: `Draft/open PR #${existing.number} already exists for "${branch}".`
    };
  }

  await runCmd("git", ["add", "-A", "--", ...changedFiles], cwd);

  const stagedRaw = await runCmd(
    "git",
    ["diff", "--cached", "--name-only", "-z"],
    cwd
  );
  const stagedFiles = stagedRaw.split("\0").filter((f) => f.length > 0);
  if (stagedFiles.length === 0) {
    throw new Error("Nothing was staged for commit.");
  }

  const stagedBlocked = stagedFiles.filter(isBlockedFile);
  if (stagedBlocked.length > 0) {
    await runCmd("git", ["reset", "HEAD", "--", ...stagedBlocked], cwd);
    throw new Error(
      `Blocked sensitive file(s) from commit: ${stagedBlocked.join(", ")}`
    );
  }

  const stagedDiff = await runCmd("git", ["diff", "--cached", "--unified=0", "--no-color"], cwd);
  const secretHits = scanDiffForSecrets(stagedDiff);
  if (secretHits.length > 0) {
    await runCmd("git", ["reset", "HEAD", "--", ...stagedFiles], cwd);
    const details = secretHits.map((h) => `${h.file} (${h.rule})`).join(", ");
    throw new Error(`Blocked commit due to potential secret pattern(s): ${details}`);
  }

  await runCmd("git", ["commit", "-m", buildCommitMessage(options.issue)], cwd);
  const commitSha = (await runCmd("git", ["rev-parse", "HEAD"], cwd)).trim();

  await runCmd("git", ["push", "-u", "origin", branch], cwd, undefined, NETWORK_CMD_TIMEOUT_MS);

  const title = buildPrTitle(options.issue);
  const body = buildPrBody(
    options.issue,
    stagedFiles,
    options.verification,
    options.summary
  );

  const prUrl = (
    await runCmd(
      "gh",
      [
        "pr",
        "create",
        "--draft",
        "--base",
        baseBranch,
        "--head",
        branch,
        "--title",
        title,
        "--body",
        body
      ],
      cwd,
      undefined,
      NETWORK_CMD_TIMEOUT_MS
    )
  ).trim();

  const match = /\/pull\/(\d+)/.exec(prUrl);
  const prNumber = match?.[1] ? Number(match[1]) : undefined;

  return {
    created: true,
    existingPr: false,
    dryRun: false,
    branch,
    baseBranch,
    changedFiles: stagedFiles,
    commitSha,
    prUrl,
    ...(prNumber !== undefined ? { prNumber } : {}),
    message: `Opened draft PR targeting "${baseBranch}": ${prUrl}`
  };
}
