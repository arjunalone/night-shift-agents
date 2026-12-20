import { randomInt } from "node:crypto";

export type LlmErrorClass =
  | "daily_quota_exhausted"
  | "rate_limited_transient"
  | "timeout"
  | "transient_5xx"
  | "auth_error"
  | "invalid_output"
  | "fatal";

export interface ErrorClassification {
  errorClass: LlmErrorClass;
  retryable: boolean;
  shouldFallback: boolean;
  httpStatus?: number;
  message: string;
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryAfterMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: {
    attempt: number;
    delayMs: number;
    classification: ErrorClassification;
  }) => void;
}

export interface RetryResult<T> {
  value: T;
  attempts: number;
  retries: number;
  durationMs: number;
}

export interface OpenRouterQuotaSnapshot {
  ok: boolean;
  isFreeTier?: boolean;
  used?: number;
  limit?: number;
  remaining?: number;
  error?: string;
}

const DAILY_QUOTA_PATTERN =
  /free-models-per-day|insufficient_quota|insufficient[_\s-]?balance|credit balance|quota exceeded|daily limit|\b402\b/i;
const RATE_LIMIT_PATTERN = /rate limit|\b429\b|too many requests/i;
const TIMEOUT_PATTERN =
  /timed? out|--timeout elapsed|\babort(?:ed)?\b|\betimedout\b/i;
const TRANSIENT_PATTERN =
  /\b(?:502|503|504)\b|econnreset|socket hang up|service unavailable|bad gateway|gateway timeout/i;
const AUTH_PATTERN = /\b(?:401|403)\b|invalid api key|unauthorized|forbidden/i;
const INVALID_OUTPUT_PATTERN =
  /omega returned (?:invalid|unexpected)|omega did not complete its triage response|provider declined/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return String(error);
}

function extractHttpStatus(
  error: unknown,
  explicitStatus?: number
): number | undefined {
  if (explicitStatus !== undefined && Number.isInteger(explicitStatus)) {
    return explicitStatus;
  }
  if (isRecord(error)) {
    if (typeof error.status === "number" && Number.isInteger(error.status)) {
      return error.status;
    }
    if (
      typeof error.statusCode === "number" &&
      Number.isInteger(error.statusCode)
    ) {
      return error.statusCode;
    }
  }
  return undefined;
}

export function classifyLlmError(
  error: unknown,
  explicitHttpStatus?: number
): ErrorClassification {
  const message = extractMessage(error);
  const httpStatus = extractHttpStatus(error, explicitHttpStatus);
  const statusProp = httpStatus !== undefined ? { httpStatus } : {};

  if (DAILY_QUOTA_PATTERN.test(message)) {
    return {
      errorClass: "daily_quota_exhausted",
      retryable: false,
      shouldFallback: true,
      ...statusProp,
      message
    };
  }

  if (httpStatus === 401 || httpStatus === 403 || AUTH_PATTERN.test(message)) {
    return {
      errorClass: "auth_error",
      retryable: false,
      shouldFallback: true,
      ...statusProp,
      message
    };
  }

  if (httpStatus === 429 || RATE_LIMIT_PATTERN.test(message)) {
    return {
      errorClass: "rate_limited_transient",
      retryable: true,
      shouldFallback: true,
      ...statusProp,
      message
    };
  }

  if (TIMEOUT_PATTERN.test(message)) {
    return {
      errorClass: "timeout",
      retryable: true,
      shouldFallback: true,
      ...statusProp,
      message
    };
  }

  if (
    (httpStatus !== undefined && httpStatus >= 500 && httpStatus <= 599) ||
    TRANSIENT_PATTERN.test(message)
  ) {
    return {
      errorClass: "transient_5xx",
      retryable: true,
      shouldFallback: true,
      ...statusProp,
      message
    };
  }

  if (INVALID_OUTPUT_PATTERN.test(message)) {
    return {
      errorClass: "invalid_output",
      retryable: false,
      shouldFallback: true,
      ...statusProp,
      message
    };
  }

  return {
    errorClass: "fatal",
    retryable: false,
    shouldFallback: false,
    ...statusProp,
    message
  };
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now()
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0
      ? Math.round(seconds * 1000)
      : undefined;
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return undefined;
  return Math.max(0, parsedDate - nowMs);
}

export function computeBackoffMs(
  attempt: number,
  baseDelayMs = 1500,
  maxDelayMs = 20_000,
  retryAfterMs?: number
): number {
  if (
    retryAfterMs !== undefined &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs >= 0
  ) {
    return Math.min(maxDelayMs, Math.round(retryAfterMs));
  }
  const exp = Math.min(
    maxDelayMs,
    baseDelayMs * Math.pow(2, Math.max(0, attempt - 1))
  );
  const jitterWindow = Math.max(0, Math.floor(exp * 0.25));
  const jitter = jitterWindow > 0 ? randomInt(0, jitterWindow + 1) : 0;
  return Math.min(maxDelayMs, Math.round(exp + jitter));
}

export function nextUtcMidnightMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate() + 1,
    0,
    0,
    0,
    0
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function executeWithRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {}
): Promise<RetryResult<T>> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 1500;
  const maxDelayMs = options.maxDelayMs ?? 20_000;
  const sleep = options.sleep ?? defaultSleep;
  const startedAt = Date.now();

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      const value = await operation(attempt);
      return {
        value,
        attempts: attempt,
        retries: attempt - 1,
        durationMs: Math.max(0, Date.now() - startedAt)
      };
    } catch (error) {
      const classification = classifyLlmError(error);
      if (!classification.retryable || attempt > maxRetries) {
        throw error;
      }

      const delayMs = computeBackoffMs(
        attempt,
        baseDelayMs,
        maxDelayMs,
        options.retryAfterMs
      );
      options.onRetry?.({ attempt, delayMs, classification });
      await sleep(delayMs);
    }
  }
}

export class ProviderCircuitBreaker {
  private readonly openUntil = new Map<string, number>();

  isOpen(provider: string, nowMs = Date.now()): boolean {
    const until = this.openUntil.get(provider);
    if (until === undefined) return false;
    if (nowMs >= until) {
      this.openUntil.delete(provider);
      return false;
    }
    return true;
  }

  remainingMs(provider: string, nowMs = Date.now()): number {
    const until = this.openUntil.get(provider);
    if (until === undefined || nowMs >= until) return 0;
    return until - nowMs;
  }

  tripUntil(provider: string, untilMs: number): void {
    this.openUntil.set(provider, untilMs);
  }

  tripForMs(provider: string, durationMs: number, nowMs = Date.now()): void {
    this.openUntil.set(provider, nowMs + Math.max(0, durationMs));
  }

  tripUntilNextUtcMidnight(provider: string, nowMs = Date.now()): void {
    this.openUntil.set(provider, nextUtcMidnightMs(nowMs));
  }

  reset(provider: string): void {
    this.openUntil.delete(provider);
  }
}

export async function fetchOpenRouterQuota(
  apiKey: string,
  timeoutMs = 10_000
): Promise<OpenRouterQuotaSnapshot> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    return { ok: false, error: "OPENROUTER_API_KEY is empty." };
  }

  try {
    const response = await fetch("https://openrouter.ai/api/v1/key", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${trimmedKey}`,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
      return {
        ok: false,
        error: `OpenRouter /api/v1/key returned HTTP ${response.status}.`
      };
    }

    const payload = (await response.json()) as unknown;
    const data =
      isRecord(payload) && isRecord(payload.data) ? payload.data : undefined;
    const freeDaily =
      data && isRecord(data.free_model_daily_requests)
        ? data.free_model_daily_requests
        : undefined;

    return {
      ok: true,
      ...(typeof data?.is_free_tier === "boolean"
        ? { isFreeTier: data.is_free_tier }
        : {}),
      ...(typeof freeDaily?.used === "number" ? { used: freeDaily.used } : {}),
      ...(typeof freeDaily?.limit === "number" ? { limit: freeDaily.limit } : {}),
      ...(typeof freeDaily?.remaining === "number"
        ? { remaining: freeDaily.remaining }
        : {})
    };
  } catch (error) {
    return { ok: false, error: extractMessage(error) };
  }
}
