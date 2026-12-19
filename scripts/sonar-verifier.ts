export type QualityGateStatus = "OK" | "WARN" | "ERROR" | "NONE" | "UNKNOWN";

export type OriginalIssueState =
  | "CLOSED_OR_FIXED"
  | "STILL_OPEN"
  | "NOT_IN_SCOPE";

export interface SonarVerifyOptions {
  projectKey: string;
  issueKey: string;
  pullRequest?: string | number;
  branch?: string;
  expectedCommitSha?: string;
  startedAfterIso?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  sonarUrl?: string;
  sonarToken?: string;
}

export interface SonarVerificationResult {
  analysisReady: boolean;
  timedOut: boolean;
  mode: "pull_request" | "branch";
  targetRef: string;
  analysisDate?: string;
  commitSha?: string;
  qualityGateStatus: QualityGateStatus;
  qualityGatePassed: boolean;
  originalIssueState: OriginalIssueState;
  issueConfirmedFixed: boolean;
  unresolvedIssuesInScope: number;
  passed: boolean;
  message: string;
}

interface PullRequestEntry {
  key?: string;
  analysisDate?: string;
  commit?: { sha?: string };
  status?: { qualityGateStatus?: string };
}

interface BranchEntry {
  name?: string;
  analysisDate?: string;
  commit?: { sha?: string };
  status?: { qualityGateStatus?: string };
}

interface SonarIssueEntry {
  key?: string;
  status?: string;
  resolution?: string;
  issueStatus?: string;
}

const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");

  if (parsed.protocol !== "https:" && !isLocalHttp) {
    throw new Error(
      `SONARQUBE_URL must use https:// (got ${parsed.protocol}).`
    );
  }

  return trimmed;
}

function toQualityGateStatus(raw: unknown): QualityGateStatus {
  if (raw === "OK" || raw === "WARN" || raw === "ERROR" || raw === "NONE") {
    return raw;
  }
  return "UNKNOWN";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAnalysisFreshEnough(
  entry: { analysisDate?: string; commit?: { sha?: string } },
  expectedCommitSha?: string,
  startedAfterMs?: number
): boolean {
  if (!entry.analysisDate) {
    return false;
  }

  if (expectedCommitSha) {
    if (entry.commit?.sha) {
      return entry.commit.sha.toLowerCase() === expectedCommitSha.toLowerCase();
    }
  }

  if (startedAfterMs !== undefined) {
    const analysisMs = Date.parse(entry.analysisDate);
    if (!Number.isFinite(analysisMs) || analysisMs < startedAfterMs) {
      return false;
    }
  }

  return true;
}

function classifyIssueEntry(
  entries: SonarIssueEntry[],
  issueKey: string
): OriginalIssueState {
  const match = entries.find((item) => item.key === issueKey);
  if (!match) {
    return "NOT_IN_SCOPE";
  }

  const status = (match.status ?? "").toUpperCase();
  const resolution = (match.resolution ?? "").toUpperCase();
  const issueStatus = (match.issueStatus ?? "").toUpperCase();

  if (
    status === "CLOSED" ||
    status === "RESOLVED" ||
    resolution === "FIXED" ||
    issueStatus === "FIXED"
  ) {
    return "CLOSED_OR_FIXED";
  }

  return "STILL_OPEN";
}

async function sonarGet(
  baseUrl: string,
  token: string,
  apiPath: string,
  params: Record<string, string>
): Promise<unknown> {
  const url = new URL(`${baseUrl}${apiPath}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (!response.ok) {
    throw new Error(
      `SonarQube API ${apiPath} returned HTTP ${response.status}.`
    );
  }

  return (await response.json()) as unknown;
}

async function findTargetAnalysis(
  baseUrl: string,
  token: string,
  projectKey: string,
  mode: "pull_request" | "branch",
  targetRef: string
): Promise<{ analysisDate?: string; commit?: { sha?: string } } | null> {
  if (mode === "pull_request") {
    const raw = await sonarGet(
      baseUrl,
      token,
      "/api/project_pull_requests/list",
      { project: projectKey }
    );
    if (!isRecord(raw) || !Array.isArray(raw.pullRequests)) {
      return null;
    }
    const entries = raw.pullRequests as PullRequestEntry[];
    const match = entries.find((item) => String(item.key ?? "") === targetRef);
    return match ?? null;
  }

  const raw = await sonarGet(baseUrl, token, "/api/project_branches/list", {
    project: projectKey
  });
  if (!isRecord(raw) || !Array.isArray(raw.branches)) {
    return null;
  }
  const entries = raw.branches as BranchEntry[];
  const match = entries.find((item) => item.name === targetRef);
  return match ?? null;
}

function scopeParams(
  mode: "pull_request" | "branch",
  targetRef: string
): Record<string, string> {
  if (mode === "pull_request") {
    return { pullRequest: targetRef };
  }
  return { branch: targetRef };
}

export async function verifySonarAnalysis(
  options: SonarVerifyOptions
): Promise<SonarVerificationResult> {
  const hasPr = options.pullRequest !== undefined && String(options.pullRequest).trim() !== "";
  const hasBranch = options.branch !== undefined && options.branch.trim() !== "";

  if (hasPr === hasBranch) {
    throw new Error(
      "Specify exactly one of pullRequest or branch for SonarQube verification."
    );
  }

  const token = (options.sonarToken ?? process.env.SONAR_TOKEN ?? "").trim();
  if (!token) {
    throw new Error("SONAR_TOKEN is not configured.");
  }

  const baseUrl = normalizeBaseUrl(
    options.sonarUrl ?? process.env.SONARQUBE_URL ?? "https://sonarcloud.io"
  );

  const mode: "pull_request" | "branch" = hasPr ? "pull_request" : "branch";
  const targetRef = hasPr
    ? String(options.pullRequest).trim()
    : options.branch!.trim();

  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAfterMs = options.startedAfterIso
    ? Date.parse(options.startedAfterIso)
    : undefined;

  if (options.startedAfterIso && !Number.isFinite(startedAfterMs)) {
    throw new Error(`Invalid startedAfterIso timestamp: ${options.startedAfterIso}`);
  }

  const deadline = Date.now() + timeoutMs;
  let matchedAnalysis: { analysisDate?: string; commit?: { sha?: string } } | null = null;

  while (Date.now() <= deadline) {
    const candidate = await findTargetAnalysis(
      baseUrl,
      token,
      options.projectKey,
      mode,
      targetRef
    );

    if (
      candidate &&
      isAnalysisFreshEnough(candidate, options.expectedCommitSha, startedAfterMs)
    ) {
      matchedAnalysis = candidate;
      break;
    }

    if (Date.now() + pollIntervalMs > deadline) {
      break;
    }

    await delay(pollIntervalMs);
  }

  if (!matchedAnalysis) {
    return {
      analysisReady: false,
      timedOut: true,
      mode,
      targetRef,
      qualityGateStatus: "UNKNOWN",
      qualityGatePassed: false,
      originalIssueState: "NOT_IN_SCOPE",
      issueConfirmedFixed: false,
      unresolvedIssuesInScope: -1,
      passed: false,
      message: `Timed out waiting for fresh SonarQube analysis on ${mode} "${targetRef}".`
    };
  }

  const scope = scopeParams(mode, targetRef);

  const gateRaw = await sonarGet(
    baseUrl,
    token,
    "/api/qualitygates/project_status",
    { projectKey: options.projectKey, ...scope }
  );
  const projectStatus =
    isRecord(gateRaw) && isRecord(gateRaw.projectStatus)
      ? gateRaw.projectStatus.status
      : undefined;
  const qualityGateStatus = toQualityGateStatus(projectStatus);
  const qualityGatePassed = qualityGateStatus === "OK";

  const targetIssueRaw = await sonarGet(baseUrl, token, "/api/issues/search", {
    componentKeys: options.projectKey,
    issues: options.issueKey,
    ...scope
  });
  const targetEntries =
    isRecord(targetIssueRaw) && Array.isArray(targetIssueRaw.issues)
      ? (targetIssueRaw.issues as SonarIssueEntry[])
      : [];
  const originalIssueState = classifyIssueEntry(targetEntries, options.issueKey);

  const unresolvedRaw = await sonarGet(baseUrl, token, "/api/issues/search", {
    componentKeys: options.projectKey,
    resolved: "false",
    ps: "1",
    ...scope
  });
  const unresolvedIssuesInScope =
    isRecord(unresolvedRaw) && typeof unresolvedRaw.total === "number"
      ? unresolvedRaw.total
      : -1;

  const issueConfirmedFixed =
    originalIssueState === "CLOSED_OR_FIXED" ||
    (mode === "branch" && originalIssueState === "NOT_IN_SCOPE");

  let passed = false;
  if (mode === "pull_request") {
    passed =
      qualityGatePassed &&
      originalIssueState !== "STILL_OPEN" &&
      unresolvedIssuesInScope === 0;
  } else {
    passed = qualityGatePassed && issueConfirmedFixed;
  }

  const message = passed
    ? `Quality Gate OK on ${mode} "${targetRef}" (originalIssueState=${originalIssueState}, issueConfirmedFixed=${issueConfirmedFixed}).`
    : `Verification did not pass on ${mode} "${targetRef}" (gate=${qualityGateStatus}, originalIssueState=${originalIssueState}, unresolved=${unresolvedIssuesInScope}).`;

  return {
    analysisReady: true,
    timedOut: false,
    mode,
    targetRef,
    ...(matchedAnalysis.analysisDate !== undefined
      ? { analysisDate: matchedAnalysis.analysisDate }
      : {}),
    ...(matchedAnalysis.commit?.sha !== undefined
      ? { commitSha: matchedAnalysis.commit.sha }
      : {}),
    qualityGateStatus,
    qualityGatePassed,
    originalIssueState,
    issueConfirmedFixed,
    unresolvedIssuesInScope,
    passed,
    message
  };
}
