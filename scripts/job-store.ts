import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

export type JobState =
  | "queued"
  | "claimed"
  | "fixing"
  | "verifying"
  | "succeeded"
  | "failed"
  | "needs_review";

export interface NewJob {
  projectKey: string;
  issueKey: string;
  issue: unknown;
  priorityScore: number;
  maxAttempts?: number;
}

export interface JobRecord {
  id: number;
  projectKey: string;
  issueKey: string;
  issue: unknown;
  priorityScore: number;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  worktreePath?: string;
  branch?: string;
  tirionResult?: unknown;
  verificationResult?: unknown;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface JobLease extends JobRecord {
  leaseOwner: string;
  leaseToken: string;
  leaseExpiresAt: number;
}

export interface JobUpdate {
  worktreePath?: string;
  branch?: string;
  tirionResult?: unknown;
  verificationResult?: unknown;
  error?: string;
}

interface JobStoreOptions {
  dbPath?: string;
}

type DbRow = Record<string, unknown>;

const TERMINAL_STATES = new Set<JobState>([
  "succeeded",
  "failed",
  "needs_review"
]);

const TRANSITIONS: Record<JobState, JobState[]> = {
  queued: [],
  claimed: ["fixing", "failed", "needs_review"],
  fixing: ["verifying", "failed", "needs_review"],
  verifying: ["fixing", "succeeded", "failed", "needs_review"],
  succeeded: [],
  failed: [],
  needs_review: []
};

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  return JSON.parse(value) as unknown;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return value === null || value === undefined
    ? undefined
    : Number(value);
}

function mapJob(row: DbRow): JobRecord {
  return {
    id: Number(row.id),
    projectKey: String(row.project_key),
    issueKey: String(row.issue_key),
    issue: parseJson(row.issue_json),
    priorityScore: Number(row.priority_score),
    state: String(row.state) as JobState,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    leaseOwner: optionalString(row.lease_owner),
    leaseExpiresAt: optionalNumber(row.lease_expires_at),
    worktreePath: optionalString(row.worktree_path),
    branch: optionalString(row.branch),
    tirionResult: parseJson(row.tirion_result_json),
    verificationResult: parseJson(row.verification_result_json),
    lastError: optionalString(row.last_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: optionalNumber(row.completed_at)
  };
}

export class JobStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(options: JobStoreOptions = {}) {
    const configuredPath =
      options.dbPath ??
      process.env.NIGHTSHIFT_DB_PATH ??
      path.join(
        homedir(),
        ".local",
        "share",
        "nightshift",
        "jobs.sqlite"
      );

    this.dbPath =
      configuredPath === ":memory:"
        ? configuredPath
        : path.resolve(configuredPath);

    if (this.dbPath !== ":memory:") {
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_key TEXT NOT NULL,
        issue_key TEXT NOT NULL,
        issue_json TEXT NOT NULL,
        priority_score INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'queued'
          CHECK (state IN (
            'queued', 'claimed', 'fixing', 'verifying',
            'succeeded', 'failed', 'needs_review'
          )),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
        lease_owner TEXT,
        lease_token TEXT,
        lease_expires_at INTEGER,
        worktree_path TEXT,
        branch TEXT,
        tirion_result_json TEXT,
        verification_result_json TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        UNIQUE (project_key, issue_key),
        CHECK (
          (lease_owner IS NULL AND lease_token IS NULL
            AND lease_expires_at IS NULL)
          OR
          (lease_owner IS NOT NULL AND lease_token IS NOT NULL
            AND lease_expires_at IS NOT NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_queue
        ON jobs(state, priority_score DESC, created_at ASC);

      CREATE INDEX IF NOT EXISTS idx_jobs_lease
        ON jobs(state, lease_expires_at);

      CREATE TABLE IF NOT EXISTS job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT,
        details_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_job_events_job
        ON job_events(job_id, created_at);
    `);
  }

  enqueue(input: NewJob): number {
    if (!input.projectKey.trim() || !input.issueKey.trim()) {
      throw new Error("Project key and issue key are required.");
    }

    if (!Number.isInteger(input.priorityScore)) {
      throw new Error("priorityScore must be an integer.");
    }

    const maxAttempts = input.maxAttempts ?? 3;

    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error("maxAttempts must be a positive integer.");
    }

    const issueJson = JSON.stringify(input.issue);

    if (issueJson === undefined) {
      throw new Error("Issue data must be JSON serializable.");
    }

    const now = Date.now();

    this.db.prepare(`
      INSERT INTO jobs (
        project_key, issue_key, issue_json,
        priority_score, max_attempts, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_key, issue_key) DO UPDATE SET
        issue_json = excluded.issue_json,
        priority_score = excluded.priority_score,
        updated_at = excluded.updated_at
    `).run(
      input.projectKey,
      input.issueKey,
      issueJson,
      input.priorityScore,
      maxAttempts,
      now,
      now
    );

    const row = this.db.prepare(`
      SELECT id FROM jobs
      WHERE project_key = ? AND issue_key = ?
    `).get(input.projectKey, input.issueKey) as DbRow | undefined;

    if (!row) throw new Error("Could not retrieve enqueued job.");

    return Number(row.id);
  }

  claimNext(
    workerId: string,
    leaseMs = 300_000
  ): JobLease | null {
    if (!workerId.trim()) {
      throw new Error("Worker ID cannot be empty.");
    }

    if (!Number.isInteger(leaseMs) || leaseMs < 1000) {
      throw new Error("Lease duration must be at least 1000 ms.");
    }

    const now = Date.now();
    const token = randomUUID();
    const expiresAt = now + leaseMs;

    this.db.exec("BEGIN IMMEDIATE");

    try {
      // An expired job is not automatically retried.
      // It needs inspection before another worker can run it.
      const expired = this.db.prepare(`
        SELECT id, state FROM jobs
        WHERE state IN ('claimed', 'fixing', 'verifying')
          AND lease_expires_at <= ?
      `).all(now) as DbRow[];

      for (const row of expired) {
        const id = Number(row.id);
        const previousState = String(row.state);

        this.db.prepare(`
          UPDATE jobs
          SET state = 'needs_review',
              lease_owner = NULL,
              lease_token = NULL,
              lease_expires_at = NULL,
              last_error = 'Worker lease expired; inspect previous work before retrying.',
              updated_at = ?
          WHERE id = ?
        `).run(now, id);

        this.addEvent(
          id,
          "LEASE_EXPIRED",
          previousState,
          "needs_review",
          { message: "Expired lease requires manual recovery." },
          now
        );
      }

      const candidate = this.db.prepare(`
        SELECT id FROM jobs
        WHERE state = 'queued' AND attempts < max_attempts
        ORDER BY priority_score DESC, created_at ASC, id ASC
        LIMIT 1
      `).get() as DbRow | undefined;

      if (!candidate) {
        this.db.exec("COMMIT");
        return null;
      }

      const id = Number(candidate.id);

      const update = this.db.prepare(`
        UPDATE jobs
        SET state = 'claimed',
            attempts = attempts + 1,
            lease_owner = ?,
            lease_token = ?,
            lease_expires_at = ?,
            updated_at = ?
        WHERE id = ? AND state = 'queued'
      `).run(workerId, token, expiresAt, now, id);

      if (Number(update.changes) !== 1) {
        throw new Error("Job claim was not applied.");
      }

      this.addEvent(
        id,
        "CLAIMED",
        "queued",
        "claimed",
        { workerId, leaseExpiresAt: expiresAt },
        now
      );

      const row = this.db.prepare(`
        SELECT * FROM jobs WHERE id = ?
      `).get(id) as DbRow | undefined;

      if (!row) throw new Error("Claimed job disappeared.");

      this.db.exec("COMMIT");

      return {
        ...mapJob(row),
        leaseOwner: workerId,
        leaseToken: token,
        leaseExpiresAt: expiresAt
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  transition(
    jobId: number,
    leaseToken: string,
    nextState: JobState,
    update: JobUpdate = {}
  ): void {
    const now = Date.now();

    // State validation, job update and audit event are one transaction.
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const row = this.getRow(jobId);

      if (!row) {
        throw new Error(`Job ${jobId} does not exist.`);
      }

      const currentState = String(row.state) as JobState;

      if (!TRANSITIONS[currentState].includes(nextState)) {
        throw new Error(
          `Invalid job transition: ${currentState} -> ${nextState}`
        );
      }

      const terminal = TERMINAL_STATES.has(nextState);

      const tirionJson =
        update.tirionResult === undefined
          ? null
          : JSON.stringify(update.tirionResult);

      const verificationJson =
        update.verificationResult === undefined
          ? null
          : JSON.stringify(update.verificationResult);

      if (
        (update.tirionResult !== undefined && tirionJson === undefined) ||
        (update.verificationResult !== undefined &&
          verificationJson === undefined)
      ) {
        throw new Error("Job results must be JSON serializable.");
      }

      const result = this.db.prepare(`
        UPDATE jobs SET
          state = ?,
          worktree_path = COALESCE(?, worktree_path),
          branch = COALESCE(?, branch),
          tirion_result_json = COALESCE(?, tirion_result_json),
          verification_result_json = COALESCE(?, verification_result_json),
          last_error = COALESCE(?, last_error),
          lease_owner = CASE WHEN ? THEN NULL ELSE lease_owner END,
          lease_token = CASE WHEN ? THEN NULL ELSE lease_token END,
          lease_expires_at = CASE WHEN ? THEN NULL ELSE lease_expires_at END,
          completed_at = CASE WHEN ? THEN ? ELSE completed_at END,
          updated_at = ?
        WHERE id = ?
          AND lease_token = ?
          AND lease_expires_at > ?
          AND state = ?
      `).run(
        nextState,
        update.worktreePath ?? null,
        update.branch ?? null,
        tirionJson ?? null,
        verificationJson ?? null,
        update.error ?? null,
        terminal ? 1 : 0,
        terminal ? 1 : 0,
        terminal ? 1 : 0,
        terminal ? 1 : 0,
        terminal ? now : null,
        now,
        jobId,
        leaseToken,
        now,
        currentState
      );

      if (Number(result.changes) !== 1) {
        throw new Error(
          "Job update rejected: lease is invalid, expired or state changed."
        );
      }

      this.addEvent(
        jobId,
        "STATE_CHANGED",
        currentState,
        nextState,
        update,
        now
      );

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  renewLease(
    jobId: number,
    leaseToken: string,
    leaseMs = 300_000
  ): boolean {
    if (!Number.isInteger(leaseMs) || leaseMs < 1000) {
      throw new Error("Lease duration must be at least 1000 ms.");
    }

    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE jobs
      SET lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND lease_token = ?
        AND state IN ('claimed', 'fixing', 'verifying')
        AND lease_expires_at > ?
    `).run(now + leaseMs, now, jobId, leaseToken, now);

    return Number(result.changes) === 1;
  }

  requeue(jobId: number): void {
    const now = Date.now();

    this.db.exec("BEGIN IMMEDIATE");

    try {
      const row = this.getRow(jobId);

      if (!row) throw new Error(`Job ${jobId} does not exist.`);

      const state = String(row.state);
      const attempts = Number(row.attempts);
      const maxAttempts = Number(row.max_attempts);

      if (state !== "failed" && state !== "needs_review") {
        throw new Error(`Cannot requeue a job in state: ${state}`);
      }

      if (attempts >= maxAttempts) {
        throw new Error("Job has reached its maximum attempt count.");
      }

      this.db.prepare(`
        UPDATE jobs
        SET state = 'queued',
            last_error = NULL,
            completed_at = NULL,
            updated_at = ?
        WHERE id = ?
      `).run(now, jobId);

      this.addEvent(
        jobId,
        "REQUEUED",
        state,
        "queued",
        { message: "Explicitly requeued after inspection." },
        now
      );

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getJob(jobId: number): JobRecord | null {
    const row = this.getRow(jobId);
    return row ? mapJob(row) : null;
  }

  listJobs(limit = 100): JobRecord[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new Error("Job list limit must be between 1 and 500.");
    }

    const rows = this.db.prepare(`
      SELECT * FROM jobs
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(limit) as DbRow[];

    return rows.map(mapJob);
  }

  listEvents(jobId: number): DbRow[] {
    return this.db.prepare(`
      SELECT id, job_id, event_type, from_state,
             to_state, details_json, created_at
      FROM job_events
      WHERE job_id = ?
      ORDER BY id ASC
    `).all(jobId) as DbRow[];
  }

  close(): void {
    this.db.close();
  }

  private getRow(jobId: number): DbRow | undefined {
    return this.db.prepare(`
      SELECT * FROM jobs WHERE id = ?
    `).get(jobId) as DbRow | undefined;
  }

  private addEvent(
    jobId: number,
    eventType: string,
    fromState: string | null,
    toState: string | null,
    details: unknown,
    timestamp: number
  ): void {
    this.db.prepare(`
      INSERT INTO job_events (
        job_id, event_type, from_state,
        to_state, details_json, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      jobId,
      eventType,
      fromState,
      toState,
      JSON.stringify(details) ?? null,
      timestamp
    );
  }
}
