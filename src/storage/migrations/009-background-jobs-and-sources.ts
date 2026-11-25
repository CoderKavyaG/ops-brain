import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 009: Background Jobs, Workers, Monitored Sources & Operational Events
 *
 * Establishes persistent infrastructure for autonomous operations:
 * 1. background_jobs: Durable job queue with priorities, retry backoff, lease timeouts,
 *    worker ownership, and idempotency keys.
 * 2. background_job_runs: Discrete attempt history for end-to-end observability.
 * 3. background_workers: Active worker pool tracking, concurrency limits, and heartbeats.
 * 4. monitored_sources: Autonomous polling targets, checkpoints/cursors, and leases.
 * 5. operational_events: Event-driven awareness stream for debounced risk re-evaluations.
 */
export const migration009: Migration = {
  version: 9,
  name: "background_jobs_and_sources",
  up(db: DatabaseSync): void {
    // 1. Background Jobs
    db.exec(`
      CREATE TABLE IF NOT EXISTS background_jobs (
        id TEXT PRIMARY KEY,
        job_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        priority INTEGER NOT NULL DEFAULT 50,
        run_at TEXT NOT NULL,
        claimed_by TEXT,
        claimed_at TEXT,
        lease_expires_at TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        backoff_base_ms INTEGER NOT NULL DEFAULT 1000,
        backoff_factor REAL NOT NULL DEFAULT 2.0,
        idempotency_key TEXT NOT NULL UNIQUE,
        correlation_id TEXT,
        last_error_code TEXT,
        last_error_details_json TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bg_jobs_status_run ON background_jobs(status, run_at, priority);
      CREATE INDEX IF NOT EXISTS idx_bg_jobs_type ON background_jobs(job_type);
      CREATE INDEX IF NOT EXISTS idx_bg_jobs_idemp ON background_jobs(idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_bg_jobs_lease ON background_jobs(lease_expires_at);
      CREATE INDEX IF NOT EXISTS idx_bg_jobs_claimed ON background_jobs(claimed_by);
    `);

    // 2. Background Job Runs (Execution History)
    db.exec(`
      CREATE TABLE IF NOT EXISTS background_job_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES background_jobs(id),
        attempt_number INTEGER NOT NULL,
        worker_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        status TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT,
        duration_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bg_runs_job ON background_job_runs(job_id);
      CREATE INDEX IF NOT EXISTS idx_bg_runs_worker ON background_job_runs(worker_id);
    `);

    // 3. Background Workers
    db.exec(`
      CREATE TABLE IF NOT EXISTS background_workers (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        current_job_id TEXT,
        last_heartbeat_at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        concurrency_limit INTEGER NOT NULL DEFAULT 1,
        metadata_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bg_workers_heartbeat ON background_workers(last_heartbeat_at);
    `);

    // 4. Monitored Sources
    db.exec(`
      CREATE TABLE IF NOT EXISTS monitored_sources (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        source_name TEXT NOT NULL,
        source_config_json TEXT NOT NULL,
        polling_interval_seconds INTEGER NOT NULL DEFAULT 60,
        jitter_seconds INTEGER NOT NULL DEFAULT 15,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        cursor_state_json TEXT,
        poller_lease_token TEXT,
        poller_lease_expires_at TEXT,
        last_poll_attempt_at TEXT,
        last_successful_poll_at TEXT,
        consecutive_failure_count INTEGER NOT NULL DEFAULT 0,
        health_status TEXT NOT NULL DEFAULT 'HEALTHY',
        last_error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sources_enabled_health ON monitored_sources(is_enabled, health_status);
      CREATE INDEX IF NOT EXISTS idx_sources_lease ON monitored_sources(poller_lease_expires_at);
    `);

    // 5. Operational Events
    db.exec(`
      CREATE TABLE IF NOT EXISTS operational_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        aggregate_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        dedup_key TEXT NOT NULL UNIQUE,
        processed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        processed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_op_events_processed ON operational_events(processed, created_at);
      CREATE INDEX IF NOT EXISTS idx_op_events_dedup ON operational_events(dedup_key);
    `);
  },
};
