import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_CHARS = 1_000_000;
const MAX_TIMEOUT_SECONDS = 1800;

export interface VerificationCheck {
  name: string;
  command: string;
  args: string[];
  timeoutSeconds?: number;
}

export interface CheckResult {
  name: string;
  success: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  durationMs: number;
  error?: string;
}

export interface VerificationOptions {
  cwd: string;
  checks: readonly VerificationCheck[];
  stopOnFailure?: boolean;
}

export interface VerificationReport {
  success: boolean;
  repositoryPath: string;
  checksRequested: number;
  checksExecuted: number;
  results: CheckResult[];
  durationMs: number;
}

function buildChildEnvironment(): NodeJS.ProcessEnv {
  const allowed = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "CI",
    "SYSTEMROOT",
    "COMSPEC",
    "PATHEXT"
  ];

  const env: NodeJS.ProcessEnv = {};

  for (const key of allowed) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }

  if (!env.PATH || !env.HOME) {
    throw new Error("Verification requires PATH and HOME.");
  }

  return env;
}

async function assertRepositoryRoot(cwd: string): Promise<void> {
  const result = await execFileAsync(
    "git",
    ["rev-parse", "--show-toplevel"],
    { cwd, encoding: "utf8" }
  );

  const actualRoot = path.resolve(result.stdout.trim());
  const expectedRoot = path.resolve(cwd);

  if (actualRoot !== expectedRoot) {
    throw new Error(
      `Verification directory must be the Git root. Expected ${actualRoot}.`
    );
  }
}

function validateChecks(checks: readonly VerificationCheck[]): void {
  if (checks.length === 0) {
    throw new Error("At least one verification check is required.");
  }

  if (checks.length > 10) {
    throw new Error("A maximum of 10 verification checks is allowed.");
  }

  const names = new Set<string>();

  for (const check of checks) {
    if (!/^[a-zA-Z0-9._-]+$/.test(check.name)) {
      throw new Error(`Invalid verification check name: ${check.name}`);
    }

    if (names.has(check.name)) {
      throw new Error(`Duplicate verification check name: ${check.name}`);
    }

    names.add(check.name);

    if (
      !check.command.trim() ||
      /\s/.test(check.command)
    ) {
      throw new Error(
        `Check ${check.name} must specify one executable, without spaces.`
      );
    }

    if (!Array.isArray(check.args) ||
        !check.args.every((arg) => typeof arg === "string")) {
      throw new Error(`Invalid arguments for check: ${check.name}`);
    }

    const timeout = check.timeoutSeconds ?? 300;

    if (
      !Number.isInteger(timeout) ||
      timeout < 1 ||
      timeout > MAX_TIMEOUT_SECONDS
    ) {
      throw new Error(
        `Invalid timeout for ${check.name}. Use 1–${MAX_TIMEOUT_SECONDS} seconds.`
      );
    }
  }
}

function runCheck(
  cwd: string,
  check: VerificationCheck,
  env: NodeJS.ProcessEnv
): Promise<CheckResult> {
  const startedAt = Date.now();
  const timeoutSeconds = check.timeoutSeconds ?? 300;

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let outputTruncated = false;
    let timedOut = false;
    let settled = false;

    let timeoutTimer: ReturnType<typeof setTimeout>;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(check.command, check.args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const terminate = (signal: NodeJS.Signals): void => {
      if (!child.pid) return;

      try {
        if (process.platform === "win32") {
          child.kill(signal);
        } else {
          process.kill(-child.pid, signal);
        }
      } catch {
        child.kill(signal);
      }
    };

    const finish = (result: CheckResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);

      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
      }

      resolve(result);
    };

    const append = (current: string, chunk: string): string => {
      const remaining = MAX_OUTPUT_CHARS - current.length;

      if (remaining <= 0) {
        outputTruncated = true;
        return current;
      }

      if (chunk.length > remaining) {
        outputTruncated = true;
        return current + chunk.slice(0, remaining);
      }

      return current + chunk;
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      stdout = append(stdout, chunk);
    });

    child.stderr.on("data", (chunk: string) => {
      stderr = append(stderr, chunk);
    });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate("SIGTERM");

      forceKillTimer = setTimeout(() => {
        terminate("SIGKILL");
      }, 3000);
    }, timeoutSeconds * 1000);

    child.on("error", (error) => {
      finish({
        name: check.name,
        success: false,
        exitCode: null,
        timedOut,
        stdout,
        stderr,
        outputTruncated,
        durationMs: Date.now() - startedAt,
        error: error.message
      });
    });

    child.on("close", (code) => {
      const success = !timedOut && code === 0;

      finish({
        name: check.name,
        success,
        exitCode: code,
        timedOut,
        stdout,
        stderr,
        outputTruncated,
        durationMs: Date.now() - startedAt,
        error: success
          ? undefined
          : timedOut
            ? `Verification timed out after ${timeoutSeconds} seconds.`
            : `Verification process exited with code ${code}.`
      });
    });
  });
}

export async function verifyRepository(
  options: VerificationOptions
): Promise<VerificationReport> {
  const startedAt = Date.now();
  const cwd = path.resolve(options.cwd);

  validateChecks(options.checks);
  await assertRepositoryRoot(cwd);

  const env = buildChildEnvironment();
  const results: CheckResult[] = [];

  for (const check of options.checks) {
    console.log(`Running verification: ${check.name}`);

    const result = await runCheck(cwd, check, env);
    results.push(result);

    console.log(
      `${check.name}: ${result.success ? "PASSED" : "FAILED"}`
    );

    if (!result.success && options.stopOnFailure === true) {
      break;
    }
  }

  return {
    success:
      results.length === options.checks.length &&
      results.every((result) => result.success),
    repositoryPath: cwd,
    checksRequested: options.checks.length,
    checksExecuted: results.length,
    results,
    durationMs: Date.now() - startedAt
  };
}
