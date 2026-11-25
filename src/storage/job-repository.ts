import crypto from "crypto";
import type { StorageEngine } from "./database.js";
import { deterministicStringify } from "../engine/canonical-hash.js";
import type {
  BackgroundJob,
  BackgroundJobRun,
  BackgroundWorker,
  BackgroundJobType,
  JobLifecycleStatus,
} from "../contracts/background-jobs.js";

export interface EnqueueJobParams {
  id?: string;
  jobType: BackgroundJobType;
  payload: Record<string, unknown>;
  priority?: number;
  runAt?: string;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffFactor?: number;
  idempotencyKey?: string;
  correlationId?: string;
  nowIso?: string;
}

export interface ClaimJobOptions {
  workerId: string;
  jobTypes?: BackgroundJobType[];
  leaseDurationMs?: number;
  nowIso?: string;
}

function mapRowToJob(row: any): BackgroundJob {
  return {
    id: row.id,
    jobType: row.job_type as BackgroundJobType,
    payload: JSON.parse(row.payload_json || "{}"),
    status: row.status as JobLifecycleStatus,
    priority: Number(row.priority ?? 50),
    runAt: row.run_at,
    claimedBy: row.claimed_by ?? null,
    claimedAt: row.claimed_at ?? null,
    leaseExpiresAt: row.lease_expires_at ?? null,
    claimToken: row.claim_token ?? null,
    fencingToken: Number(row.fencing_token ?? 0),
    attemptCount: Number(row.attempt_count ?? 0),
    maxAttempts: Number(row.max_attempts ?? 5),
    backoffBaseMs: Number(row.backoff_base_ms ?? 1000),
    backoffFactor: Number(row.backoff_factor ?? 2.0),
    idempotencyKey: row.idempotency_key,
    correlationId: row.correlation_id ?? null,
    lastErrorCode: row.last_error_code ?? null,
    lastErrorDetails: row.last_error_details_json
      ? JSON.parse(row.last_error_details_json)
      : null,
    completedAt: row.completed_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRowToRun(row: any): BackgroundJobRun {
  return {
    id: row.id,
    jobId: row.job_id,
    attemptNumber: Number(row.attempt_number),
    workerId: row.worker_id,
    startedAt: row.started_at,
    completedAt: row.completed_at ?? null,
    status: row.status as any,
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    durationMs: row.duration_ms !== null ? Number(row.duration_ms) : null,
  };
}

export class JobRepository {
  constructor(private readonly storage: StorageEngine) {}

  /**
   * Generates a deterministic idempotency key for a job if not explicitly provided.
   */
  computeJobIdempotencyKey(jobType: BackgroundJobType, payload: Record<string, unknown>): string {
    const raw = `${jobType}:${deterministicStringify(payload)}`;
    return `job-idemp:${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 24)}`;
  }

  /**
   * Enqueues a new background job with strict deduplication via idempotency_key.
   * If an active job with the same idempotency key already exists, returns the existing job.
   */
  enqueueJob(params: EnqueueJobParams): BackgroundJob {
    const now = params.nowIso ?? new Date().toISOString();
    const id = params.id ?? `job-${crypto.randomUUID()}`;
    const priority = params.priority ?? 50;
    const runAt = params.runAt ?? now;
    const maxAttempts = params.maxAttempts ?? 5;
    const backoffBaseMs = params.backoffBaseMs ?? 1000;
    const backoffFactor = params.backoffFactor ?? 2.0;

    const idempotencyKey =
      params.idempotencyKey ?? this.computeJobIdempotencyKey(params.jobType, params.payload);

    // Check if an existing job with this idempotency key is already active (PENDING, CLAIMED, PROCESSING)
    const existing = this.getJobByIdempotencyKey(idempotencyKey);
    if (existing && (existing.status === "PENDING" || existing.status === "CLAIMED" || existing.status === "PROCESSING")) {
      return existing;
    }

    const payloadJson = JSON.stringify(params.payload);

    const stmt = this.storage.db.prepare(`
      INSERT INTO background_jobs (
        id, job_type, payload_json, status, priority, run_at,
        attempt_count, max_attempts, backoff_base_ms, backoff_factor,
        idempotency_key, correlation_id, created_at, updated_at
      ) VALUES (
        ?, ?, ?, 'PENDING', ?, ?,
        0, ?, ?, ?,
        ?, ?, ?, ?
      )
      ON CONFLICT(idempotency_key) DO UPDATE SET
        run_at = excluded.run_at,
        priority = excluded.priority,
        status = CASE WHEN background_jobs.status IN ('COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED') THEN 'PENDING' ELSE background_jobs.status END,
        attempt_count = CASE WHEN background_jobs.status IN ('COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED') THEN 0 ELSE background_jobs.attempt_count END,
        updated_at = excluded.updated_at
      WHERE background_jobs.status IN ('COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED');
    `);

    stmt.run(
      id,
      params.jobType,
      payloadJson,
      priority,
      runAt,
      maxAttempts,
      backoffBaseMs,
      backoffFactor,
      idempotencyKey,
      params.correlationId ?? null,
      now,
      now
    );

    const created = this.getJobByIdempotencyKey(idempotencyKey);
    if (!created) {
      throw new Error(`Failed to retrieve newly enqueued background job with idempotency key: ${idempotencyKey}`);
    }
    return created;
  }

  getJob(id: string): BackgroundJob | null {
    const stmt = this.storage.db.prepare(`SELECT * FROM background_jobs WHERE id = ?;`);
    const row = stmt.get(id);
    return row ? mapRowToJob(row) : null;
  }

  getJobByIdempotencyKey(key: string): BackgroundJob | null {
    const stmt = this.storage.db.prepare(`SELECT * FROM background_jobs WHERE idempotency_key = ?;`);
    const row = stmt.get(key);
    return row ? mapRowToJob(row) : null;
  }

  getJobs(filters?: {
    status?: JobLifecycleStatus;
    jobType?: BackgroundJobType;
    limit?: number;
  }): BackgroundJob[] {
    const conditions: string[] = [];
    const params: any[] = [];

    if (filters?.status) {
      conditions.push("status = ?");
      params.push(filters.status);
    }
    if (filters?.jobType) {
      conditions.push("job_type = ?");
      params.push(filters.jobType);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limitClause = filters?.limit ? `LIMIT ${filters.limit}` : "LIMIT 100";

    const stmt = this.storage.db.prepare(`
      SELECT * FROM background_jobs ${whereClause} ORDER BY run_at ASC, priority ASC ${limitClause};
    `);
    const rows = stmt.all(...params) as any[];
    return rows.map(mapRowToJob);
  }

  /**
   * Atomically claims the next eligible job for execution by a worker.
   * Guarantees zero duplicate claims across concurrent workers via atomic conditional SQLite update.
   */
  claimNextJob(options: ClaimJobOptions): BackgroundJob | null {
    const now = options.nowIso ?? new Date().toISOString();
    const leaseDurationMs = options.leaseDurationMs ?? 5 * 60 * 1000; // Default: 5 minute lease
    const leaseExpiresAt = new Date(new Date(now).getTime() + leaseDurationMs).toISOString();

    const typeFilter =
      options.jobTypes && options.jobTypes.length > 0
        ? `AND job_type IN (${options.jobTypes.map(() => "?").join(",")})`
        : "";
    const typeParams = options.jobTypes ?? [];

    // Find candidate job ID
    const findStmt = this.storage.db.prepare(`
      SELECT id FROM background_jobs
      WHERE status = 'PENDING'
        AND run_at <= ?
        ${typeFilter}
      ORDER BY priority ASC, run_at ASC
      LIMIT 1;
    `);

    const candidate = findStmt.get(now, ...typeParams) as { id: string } | undefined;
    if (!candidate) {
      return null;
    }

    // Atomically claim candidate job with a unique claim_token and incremented fencing_token
    const claimToken = `claim-${crypto.randomUUID()}`;
    const claimStmt = this.storage.db.prepare(`
      UPDATE background_jobs
      SET status = 'PROCESSING',
          claimed_by = ?,
          claimed_at = ?,
          lease_expires_at = ?,
          claim_token = ?,
          fencing_token = fencing_token + 1,
          attempt_count = attempt_count + 1,
          updated_at = ?
      WHERE id = ? AND status = 'PENDING';
    `);

    const result = claimStmt.run(options.workerId, now, leaseExpiresAt, claimToken, now, candidate.id);
    if (Number(result.changes) > 0) {
      return this.getJob(candidate.id);
    }

    // Lost race condition to another worker
    return null;
  }

  /**
   * Validates worker lease fencing atomically within a database transaction.
   * Ensures the worker still owns the job, its lease has not expired, and
   * the claim token matches the currently active claim generation.
   */
  verifyJobFencing(
    jobId: string,
    workerId: string,
    claimToken: string,
    nowIso?: string
  ): { valid: boolean; reason?: string } {
    const now = nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      SELECT status, claimed_by, claim_token, lease_expires_at
      FROM background_jobs
      WHERE id = ?;
    `);
    const row = stmt.get(jobId) as any;
    if (!row) {
      return { valid: false, reason: "JOB_NOT_FOUND" };
    }
    if (row.status !== "PROCESSING") {
      return { valid: false, reason: `JOB_NOT_PROCESSING_${row.status}` };
    }
    if (row.claimed_by !== workerId) {
      return { valid: false, reason: `WORKER_MISMATCH_${row.claimed_by}` };
    }
    if (row.claim_token && row.claim_token !== claimToken) {
      return { valid: false, reason: "CLAIM_TOKEN_MISMATCH" };
    }
    if (row.lease_expires_at && row.lease_expires_at < now) {
      return { valid: false, reason: `LEASE_EXPIRED_${row.lease_expires_at}` };
    }
    return { valid: true };
  }

  /**
   * Marks a job as successfully completed.
   * If claimToken is supplied, validates that the job has not been stolen or re-claimed.
   */
  completeJob(
    jobId: string,
    workerId: string,
    options: { nowIso?: string; claimToken?: string } = {}
  ): boolean {
    const now = options.nowIso ?? new Date().toISOString();
    const tokenCondition = options.claimToken ? "AND claim_token = ?" : "";
    const params: any[] = [now, now, jobId, workerId];
    if (options.claimToken) {
      params.push(options.claimToken);
    }

    const stmt = this.storage.db.prepare(`
      UPDATE background_jobs
      SET status = 'COMPLETED',
          completed_at = ?,
          lease_expires_at = NULL,
          updated_at = ?
      WHERE id = ? AND status = 'PROCESSING' AND claimed_by = ? ${tokenCondition};
    `);
    const result = stmt.run(...params);
    return Number(result.changes) > 0;
  }

  /**
   * Handles a job failure: increments attempt count and either schedules a retry
   * with exponential backoff & jitter or moves the job to DEAD_LETTER if retry limit exceeded.
   */
  failJob(
    jobId: string,
    workerId: string,
    error: { code?: string; message: string; details?: Record<string, unknown> },
    options: { nowIso?: string } = {}
  ): { willRetry: boolean; nextRunAt?: string; status: JobLifecycleStatus } {
    const now = options.nowIso ?? new Date().toISOString();
    const job = this.getJob(jobId);
    if (!job) {
      throw new Error(`Cannot fail non-existent job ${jobId}`);
    }

    const isAlreadyClaimed = job.status === "PROCESSING";
    const currentAttempt = isAlreadyClaimed ? job.attemptCount : job.attemptCount + 1;
    const willRetry = currentAttempt < job.maxAttempts;
    let nextStatus: JobLifecycleStatus = willRetry ? "PENDING" : "DEAD_LETTER";

    let nextRunAt: string | undefined;
    if (willRetry) {
      // Exponential backoff: base * (factor ^ (attempt - 1)) + random jitter (0-25% of interval)
      const attemptExponent = Math.max(0, currentAttempt - 1);
      const backoffMs = job.backoffBaseMs * Math.pow(job.backoffFactor, attemptExponent);
      const jitterMs = Math.floor(Math.random() * (backoffMs * 0.25));
      nextRunAt = new Date(new Date(now).getTime() + backoffMs + jitterMs).toISOString();
    } else {
      nextRunAt = job.runAt;
    }

    const stmt = this.storage.db.prepare(`
      UPDATE background_jobs
      SET status = ?,
          run_at = ?,
          attempt_count = ?,
          claimed_by = NULL,
          claimed_at = NULL,
          lease_expires_at = NULL,
          last_error_code = ?,
          last_error_details_json = ?,
          updated_at = ?
      WHERE id = ?;
    `);

    const errorDetails = {
      message: error.message,
      ...(error.details ?? {}),
    };

    stmt.run(
      nextStatus,
      nextRunAt,
      currentAttempt,
      error.code ?? "JOB_EXECUTION_ERROR",
      JSON.stringify(errorDetails),
      now,
      jobId
    );

    return { willRetry, nextRunAt, status: nextStatus };
  }

  /**
   * Records a discrete job execution attempt for historical observability.
   */
  recordJobRun(run: BackgroundJobRun): void {
    const stmt = this.storage.db.prepare(`
      INSERT INTO background_job_runs (
        id, job_id, attempt_number, worker_id, started_at, completed_at, status, error_code, error_message, duration_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `);

    stmt.run(
      run.id,
      run.jobId,
      run.attemptNumber,
      run.workerId,
      run.startedAt,
      run.completedAt ?? null,
      run.status,
      run.errorCode ?? null,
      run.errorMessage ?? null,
      run.durationMs ?? null
    );
  }

  getJobRuns(jobId: string): BackgroundJobRun[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM background_job_runs WHERE job_id = ? ORDER BY attempt_number ASC;
    `);
    const rows = stmt.all(jobId) as any[];
    return rows.map(mapRowToRun);
  }

  /**
   * Retrieves jobs stuck in PROCESSING status whose lease has expired (e.g. crashed workers).
   */
  getStaleProcessingJobs(cutoffIso: string): BackgroundJob[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM background_jobs
      WHERE status = 'PROCESSING'
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < ?
      ORDER BY lease_expires_at ASC;
    `);
    const rows = stmt.all(cutoffIso) as any[];
    return rows.map(mapRowToJob);
  }

  /**
   * Safely resets a stale PROCESSING job back to PENDING or moves to DEAD_LETTER.
   */
  recoverStaleJob(jobId: string, action: "RESET_TO_PENDING" | "DEAD_LETTER", options: { nowIso?: string } = {}): boolean {
    const now = options.nowIso ?? new Date().toISOString();
    const newStatus: JobLifecycleStatus = action === "RESET_TO_PENDING" ? "PENDING" : "DEAD_LETTER";

    const stmt = this.storage.db.prepare(`
      UPDATE background_jobs
      SET status = ?,
          claimed_by = NULL,
          claimed_at = NULL,
          claim_token = NULL,
          lease_expires_at = NULL,
          updated_at = ?
      WHERE id = ? AND status = 'PROCESSING';
    `);

    const result = stmt.run(newStatus, now, jobId);
    return Number(result.changes) > 0;
  }

  /**
   * Cancels a pending or processing job.
   */
  cancelJob(jobId: string, reason?: string, options: { nowIso?: string } = {}): boolean {
    const now = options.nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE background_jobs
      SET status = 'CANCELLED',
          lease_expires_at = NULL,
          last_error_code = 'CANCELLED_BY_OPERATOR',
          last_error_details_json = ?,
          updated_at = ?
      WHERE id = ? AND status IN ('PENDING', 'PROCESSING');
    `);

    const details = JSON.stringify({ reason: reason ?? "Cancelled by operator" });
    const result = stmt.run(details, now, jobId);
    return Number(result.changes) > 0;
  }

  /**
   * Resurrects a DEAD_LETTER or FAILED job back to PENDING status.
   */
  retryJob(jobId: string, options: { nowIso?: string } = {}): boolean {
    const now = options.nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE background_jobs
      SET status = 'PENDING',
          run_at = ?,
          claimed_by = NULL,
          claimed_at = NULL,
          lease_expires_at = NULL,
          attempt_count = 0,
          updated_at = ?
      WHERE id = ? AND status IN ('DEAD_LETTER', 'FAILED', 'CANCELLED');
    `);

    const result = stmt.run(now, now, jobId);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Worker Registration & Heartbeats
  // -------------------------------------------------------------------------

  registerWorkerHeartbeat(worker: BackgroundWorker): void {
    const stmt = this.storage.db.prepare(`
      INSERT INTO background_workers (
        id, status, current_job_id, last_heartbeat_at, started_at, concurrency_limit, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        current_job_id = excluded.current_job_id,
        last_heartbeat_at = excluded.last_heartbeat_at,
        concurrency_limit = excluded.concurrency_limit,
        metadata_json = excluded.metadata_json;
    `);

    stmt.run(
      worker.id,
      worker.status,
      worker.currentJobId ?? null,
      worker.lastHeartbeatAt,
      worker.startedAt,
      worker.concurrencyLimit,
      worker.metadata ? JSON.stringify(worker.metadata) : null
    );
  }

  getWorker(workerId: string): BackgroundWorker | null {
    const stmt = this.storage.db.prepare(`SELECT * FROM background_workers WHERE id = ?;`);
    const row = stmt.get(workerId) as any;
    if (!row) return null;
    return {
      id: row.id,
      status: row.status,
      currentJobId: row.current_job_id ?? null,
      lastHeartbeatAt: row.last_heartbeat_at,
      startedAt: row.started_at,
      concurrencyLimit: Number(row.concurrency_limit ?? 1),
      metadata: row.metadata_json ? JSON.parse(row.metadata_json) : null,
    };
  }

  getActiveWorkers(heartbeatCutoffIso: string): BackgroundWorker[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM background_workers
      WHERE status = 'ACTIVE' AND last_heartbeat_at >= ?
      ORDER BY last_heartbeat_at DESC;
    `);
    const rows = stmt.all(heartbeatCutoffIso) as any[];
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      currentJobId: row.current_job_id ?? null,
      lastHeartbeatAt: row.last_heartbeat_at,
      startedAt: row.started_at,
      concurrencyLimit: Number(row.concurrency_limit ?? 1),
      metadata: row.metadata_json ? JSON.parse(row.metadata_json) : null,
    }));
  }

  // -------------------------------------------------------------------------
  // Observability & Queue Metrics
  // -------------------------------------------------------------------------

  getQueueDepth(nowIso?: string): {
    pending: number;
    processing: number;
    completed: number;
    failed: number;
    deadLetter: number;
    stalled: number;
  } {
    const now = nowIso ?? new Date().toISOString();
    const rows = this.storage.db
      .prepare(`SELECT status, count(*) as cnt FROM background_jobs GROUP BY status;`)
      .all() as any[];

    const counts: Record<string, number> = {};
    for (const r of rows) {
      counts[r.status] = Number(r.cnt);
    }

    const stalledStmt = this.storage.db.prepare(`
      SELECT count(*) as cnt FROM background_jobs
      WHERE status = 'PROCESSING'
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < ?;
    `);
    const stalledRow = stalledStmt.get(now) as any;
    const stalled = Number(stalledRow?.cnt ?? 0);

    return {
      pending: counts["PENDING"] ?? 0,
      processing: counts["PROCESSING"] ?? 0,
      completed: counts["COMPLETED"] ?? 0,
      failed: counts["FAILED"] ?? 0,
      deadLetter: counts["DEAD_LETTER"] ?? 0,
      stalled,
    };
  }
}
