import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type RunStage =
  | "sync"
  | "triage"
  | "worktree"
  | "tirion"
  | "verify"
  | "pr"
  | "sonar"
  | "controller";

export type RunEventStatus =
  | "ok"
  | "retry"
  | "fallback"
  | "deferred"
  | "skipped"
  | "rate_limited"
  | "timeout"
  | "failed";

export interface UsageMetrics {
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedUsdMicros: number | null;
}

export interface ToolMetrics {
  calls: number | null;
  errors: number | null;
  denials: number | null;
}

export interface RunEvent {
  runId: string;
  timestamp: string;
  stage: RunStage;
  status: RunEventStatus;
  projectKey?: string;
  issueKey?: string;
  provider?: string;
  model?: string;
  durationMs?: number;
  attempt?: number;
  errorClass?: string;
  message?: string;
  usage?: UsageMetrics;
  tools?: ToolMetrics;
}

export interface StageLatencyStats {
  count: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
}

export interface RunSummary {
  totalEvents: number;
  byStatus: Partial<Record<RunEventStatus, number>>;
  latencyByStage: Partial<Record<RunStage, StageLatencyStats>>;
  retries: number;
  fallbacks: number;
  rateLimits: number;
  timeouts: number;
  toolCalls: number;
  toolErrors: number;
  toolDenials: number;
  toolSuccessRate: number | null;
  inputTokensKnown: number;
  outputTokensKnown: number;
  estimatedUsdMicrosKnown: number;
  eventsWithUnknownUsage: number;
  eventsWithUnknownCost: number;
}

const SECRET_SCRUB_PATTERNS: readonly RegExp[] = [
  /sk-or-v1-[A-Za-z0-9]{16,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /AIza[0-9A-Za-z_-]{25,}/g,
  /sq[pu]_[a-fA-F0-9]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi
];

export function scrubSecrets(text: string): string {
  let result = text;
  for (const pattern of SECRET_SCRUB_PATTERNS) {
    result = result.replace(pattern, "[REDACTED]");
  }
  return result;
}

export class RunLogger {
  readonly runId: string;
  readonly filePath: string;
  private readonly events: RunEvent[] = [];

  constructor(runId: string, outputDir = path.join(process.cwd(), "runs")) {
    const safeRunId = runId.trim().replace(/[^A-Za-z0-9._-]/g, "-");
    if (!safeRunId) {
      throw new Error("runId must contain at least one safe character.");
    }
    mkdirSync(outputDir, { recursive: true });
    this.runId = safeRunId;
    this.filePath = path.join(outputDir, `${safeRunId}.jsonl`);
  }

  log(
    entry: Omit<RunEvent, "runId" | "timestamp"> & { timestamp?: string }
  ): RunEvent {
    const event: RunEvent = {
      ...entry,
      runId: this.runId,
      timestamp: entry.timestamp ?? new Date().toISOString(),
      ...(entry.message !== undefined
        ? { message: scrubSecrets(entry.message).slice(0, 1000) }
        : {})
    };
    this.events.push(event);
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }

  getEvents(): readonly RunEvent[] {
    return this.events;
  }

  summarize(): RunSummary {
    return summarizeRunEvents(this.events);
  }
}

export function readRunEvents(filePath: string): RunEvent[] {
  const raw = readFileSync(filePath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RunEvent);
}

export function summarizeRunEvents(events: readonly RunEvent[]): RunSummary {
  const byStatus: Partial<Record<RunEventStatus, number>> = {};
  const stageTotals = new Map<
    RunStage,
    { count: number; totalMs: number; maxMs: number }
  >();

  let retries = 0;
  let fallbacks = 0;
  let rateLimits = 0;
  let timeouts = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let toolDenials = 0;
  let inputTokensKnown = 0;
  let outputTokensKnown = 0;
  let estimatedUsdMicrosKnown = 0;
  let eventsWithUnknownUsage = 0;
  let eventsWithUnknownCost = 0;

  for (const ev of events) {
    byStatus[ev.status] = (byStatus[ev.status] ?? 0) + 1;
    if (ev.status === "retry") retries += 1;
    if (ev.status === "fallback") fallbacks += 1;
    if (ev.status === "rate_limited") rateLimits += 1;
    if (ev.status === "timeout") timeouts += 1;

    if (
      typeof ev.durationMs === "number" &&
      Number.isFinite(ev.durationMs) &&
      ev.durationMs >= 0
    ) {
      const prev = stageTotals.get(ev.stage) ?? {
        count: 0,
        totalMs: 0,
        maxMs: 0
      };
      prev.count += 1;
      prev.totalMs += ev.durationMs;
      prev.maxMs = Math.max(prev.maxMs, ev.durationMs);
      stageTotals.set(ev.stage, prev);
    }

    if (ev.tools) {
      if (typeof ev.tools.calls === "number" && ev.tools.calls > 0) {
        toolCalls += ev.tools.calls;
      }
      if (typeof ev.tools.errors === "number" && ev.tools.errors > 0) {
        toolErrors += ev.tools.errors;
      }
      if (typeof ev.tools.denials === "number" && ev.tools.denials > 0) {
        toolDenials += ev.tools.denials;
      }
    }

    if (ev.usage) {
      if (
        typeof ev.usage.inputTokens === "number" &&
        typeof ev.usage.outputTokens === "number"
      ) {
        inputTokensKnown += ev.usage.inputTokens;
        outputTokensKnown += ev.usage.outputTokens;
      } else {
        eventsWithUnknownUsage += 1;
      }

      if (typeof ev.usage.estimatedUsdMicros === "number") {
        estimatedUsdMicrosKnown += ev.usage.estimatedUsdMicros;
      } else {
        eventsWithUnknownCost += 1;
      }
    }
  }

  const latencyByStage: Partial<Record<RunStage, StageLatencyStats>> = {};
  for (const [stage, stats] of stageTotals.entries()) {
    latencyByStage[stage] = {
      count: stats.count,
      totalMs: stats.totalMs,
      avgMs: Math.round(stats.totalMs / stats.count),
      maxMs: stats.maxMs
    };
  }

  const successfulCalls = Math.max(0, toolCalls - toolErrors - toolDenials);
  const toolSuccessRate = toolCalls > 0 ? successfulCalls / toolCalls : null;

  return {
    totalEvents: events.length,
    byStatus,
    latencyByStage,
    retries,
    fallbacks,
    rateLimits,
    timeouts,
    toolCalls,
    toolErrors,
    toolDenials,
    toolSuccessRate,
    inputTokensKnown,
    outputTokensKnown,
    estimatedUsdMicrosKnown,
    eventsWithUnknownUsage,
    eventsWithUnknownCost
  };
}
