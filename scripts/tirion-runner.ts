import { spawn } from "node:child_process";

export interface TirionRunOptions {
  cwd: string;
  prompt: string;
  timeoutSeconds?: number;
  maxModelRequests?: number;
  providerProfile?: string;
  baseModel?: string;
  denyTools?: readonly string[];
}

export interface TirionResult {
  success: boolean;
  exitCode: number | null;
  exitClassification: string;
  status: string;
  finalText: string;
  provider?: string;
  configuredModel?: string;
  effectiveModel?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    estimatedUsdMicros?: number;
  };
  sandboxDegraded?: boolean;
  approvalBypass?: boolean;
  toolCalls?: number;
  toolErrors?: number;
  toolDenials?: number;
  permissionMode?: string;
  autoApprovedPermissions?: number;
  deniedPermissions?: number;
  error?: string;
  timedOut: boolean;
  durationMs: number;
}

interface TirionJson {
  outcome?: { status?: string };
  exit_code?: number;
  exit_classification?: string;
  final_text?: string;
  provider?: string;
  configured_model?: string;
  effective_model?: string;
  usage?: {
    turn?: {
      input_tokens?: number;
      output_tokens?: number;
      estimated_usd_micros?: number;
    };
  };
  tools?: {
    calls?: number;
    errors?: number;
    denials?: number;
  };
  permissions?: {
    mode?: string;
    auto_approved?: number;
    denied?: number;
  };
  sandbox_degraded?: boolean;
  approval_bypass?: boolean;
}

const MAX_OUTPUT_CHARS = 5_000_000;

function parseResult(stdout: string): TirionJson | undefined {
  const lines = stdout.trim().split(/\r?\n/);

  // Tirion may print a session-information line before its JSON.
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed: unknown = JSON.parse(lines[i]);

      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "outcome" in parsed
      ) {
        return parsed as TirionJson;
      }
    } catch {
      // Ignore non-JSON diagnostic lines.
    }
  }

  return undefined;
}

export async function runTirion(
  options: TirionRunOptions
): Promise<TirionResult> {
  const startedAt = Date.now();
  const timeoutSeconds = options.timeoutSeconds ?? 300;
  const maxModelRequests = options.maxModelRequests ?? 10;
  const providerProfile = (options.providerProfile ?? process.env.TIRION_BUILD_PROVIDER_PROFILE ?? "openrouter").trim();
  const baseModel = (options.baseModel ?? process.env.TIRION_BUILD_BASE_MODEL ?? "openrouter/free").trim();

  if (!providerProfile || !baseModel) {
    throw new Error("providerProfile and baseModel cannot be empty.");
  }

  if (!options.prompt.trim()) {
    throw new Error("Tirion prompt cannot be empty.");
  }

  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) {
    throw new Error("timeoutSeconds must be a positive integer.");
  }

  if (!Number.isInteger(maxModelRequests) || maxModelRequests < 1) {
    throw new Error("maxModelRequests must be a positive integer.");
  }

  const denyTools = options.denyTools ?? [];
  for (const pattern of denyTools) {
    if (!pattern.trim() || pattern.startsWith("-")) {
      throw new Error(`Invalid denyTools pattern: "${pattern}".`);
    }
  }

  const args = [
    "--mode", "build",
    "--build-provider-profile", providerProfile,
    "--build-base-model", baseModel,
    "--access", "workspace",
    "--shell-sandbox", "required",
    "--prompt-permission-mode", "fail-on-ask",
    "--no-subagents",
    ...denyTools.flatMap((pattern) => ["--deny-tool", pattern]),
    "--max-model-requests", String(maxModelRequests),
    "--timeout", String(timeoutSeconds),
    "--format", "result-json",
    "--prompt", options.prompt
  ];

  // Pass only the environment variables required by Tirion.
  // HOME lets it access its protected credential store.
  // Application API keys are deliberately excluded.
  const allowedEnvironment = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "NO_COLOR",
    "TMPDIR",
    "TMP",
    "TEMP",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR"
  ];

  const childEnv: NodeJS.ProcessEnv = {};

  for (const key of allowedEnvironment) {
    const value = process.env[key];

    if (value !== undefined) {
      childEnv[key] = value;
    }
  }

  if (!childEnv.PATH || !childEnv.HOME) {
    throw new Error("Tirion requires PATH and HOME in its environment.");
  }

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(
      process.env.TIRION_BIN ?? "tirion",
      args,
      {
        cwd: options.cwd,
        env: childEnv,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );

    const finish = (result: TirionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);

      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
      }

      resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");

      forceKillTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 3000);
    }, (timeoutSeconds + 10) * 1000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) {
        stdout += chunk.slice(0, MAX_OUTPUT_CHARS - stdout.length);
      }
    });

    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_CHARS) {
        stderr += chunk.slice(0, MAX_OUTPUT_CHARS - stderr.length);
      }
    });

    child.on("error", (error) => {
      finish({
        success: false,
        exitCode: null,
        exitClassification: "spawn_error",
        status: "failed",
        finalText: "",
        error: error.message,
        timedOut,
        durationMs: Date.now() - startedAt
      });
    });

    child.on("close", (code) => {
      const durationMs = Date.now() - startedAt;
      const data = parseResult(stdout);

      if (!data) {
        finish({
          success: false,
          exitCode: code,
          exitClassification: timedOut ? "timeout" : "invalid_json",
          status: "failed",
          finalText: "",
          error: stderr || "Could not find a valid Tirion result JSON object.",
          timedOut,
          durationMs
        });
        return;
      }

      const exitClassification =
        data.exit_classification ?? "unknown";

      const executionSucceeded =
        !timedOut &&
        code === 0 &&
        data.outcome?.status === "completed" &&
        exitClassification === "success";

      // Missing safety metadata is treated as unsafe, not as success.
      const safetyFailures: string[] = [];

      if (data.sandbox_degraded !== false) {
        safetyFailures.push("Sandbox degraded or status not reported.");
      }

      if (data.approval_bypass !== false) {
        safetyFailures.push("Approval bypass detected or status not reported.");
      }

      if (data.permissions?.mode !== "fail-on-ask") {
        safetyFailures.push("Expected permission mode was not reported.");
      }

      if (data.permissions?.denied !== 0) {
        safetyFailures.push("Permission denials occurred or were not reported.");
      }

      if (data.tools?.errors !== 0) {
        safetyFailures.push("Tool errors occurred or were not reported.");
      }

      if (data.tools?.denials !== 0) {
        safetyFailures.push("Tool denials occurred or were not reported.");
      }

      const success =
        executionSucceeded && safetyFailures.length === 0;

      finish({
        success,
        exitCode: code,
        exitClassification,
        status: data.outcome?.status ?? "unknown",
        finalText: data.final_text ?? "",
        provider: data.provider,
        configuredModel: data.configured_model,
        effectiveModel: data.effective_model,
        usage: data.usage?.turn
          ? {
              inputTokens: data.usage.turn.input_tokens,
              outputTokens: data.usage.turn.output_tokens,
              estimatedUsdMicros:
                data.usage.turn.estimated_usd_micros
            }
          : undefined,
        sandboxDegraded: data.sandbox_degraded,
        approvalBypass: data.approval_bypass,
        toolCalls: data.tools?.calls,
        toolErrors: data.tools?.errors,
        toolDenials: data.tools?.denials,
        permissionMode: data.permissions?.mode,
        autoApprovedPermissions: data.permissions?.auto_approved,
        deniedPermissions: data.permissions?.denied,
        error: success
          ? undefined
          : [...safetyFailures, ...(stderr.trim() ? [stderr.trim()] : [])].join("\n") ||
            "Tirion execution failed.",
        timedOut,
        durationMs
      });
    });
  });
}
