import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import { createStorageEngine } from "../../src/storage/database.js";
import { JobRepository } from "../../src/storage/job-repository.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { SourceRepository } from "../../src/storage/source-repository.js";
import { NotificationOutbox } from "../../src/notifications/outbox.js";

describe("Real Subprocess Crash & Restart Durability (Scope 7 - TASK-M4.2.6.2)", () => {
  it("7.1 Subprocess hard termination during uncommitted transaction leaves zero partial state", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crash-uncommitted-"));
    const dbPath = path.join(tmpDir, "crash.db");

    // Initialize schema and run migrations
    const initialStorage = createStorageEngine({ dbPath });
    initialStorage.close();

    // Node script that opens DB, begins transaction, inserts row, and terminates abruptly via process.exit(42) without commit
    const scriptPath = path.join(tmpDir, "child-crash-uncommitted.cjs");
    fs.writeFileSync(
      scriptPath,
      `
      const { DatabaseSync } = require("node:sqlite");
      const dbPath = process.argv[2];
      const db = new DatabaseSync(dbPath);
      db.exec("BEGIN TRANSACTION;");
      db.prepare("INSERT INTO canonical_tasks (id, title, normalized_title, status, version, first_observed_meeting_id, last_observed_meeting_id, first_observed_at, last_observed_at, canonical_fingerprint, created_at, updated_at) VALUES ('crash-task', 'Crash Task', 'crash task', 'IN_PROGRESS', 1, 'm1', 'm1', '2026-11-27T10:00:00Z', '2026-11-27T10:00:00Z', 'fp-crash', '2026-11-27T10:00:00Z', '2026-11-27T10:00:00Z');").run();
      // Hard termination without COMMIT!
      process.exit(42);
      `
    );

    const result = spawnSync(process.execPath, [scriptPath, dbPath], { encoding: "utf8" });
    expect(result.status).toBe(42);

    // Verify parent process re-opens DB and confirms 100% rollback
    const reopenedStorage = createStorageEngine({ dbPath });
    const opMemory = new OperationalMemory(reopenedStorage);
    const task = opMemory.getCanonicalTaskById("crash-task");
    expect(task).toBeNull();
    reopenedStorage.close();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("7.2 Subprocess commit followed by hard termination preserves jobs, events, and outbox across process restarts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crash-committed-"));
    const dbPath = path.join(tmpDir, "durability.db");

    // Initialize schema
    const initialStorage = createStorageEngine({ dbPath });
    initialStorage.close();

    // Script that commits task reconciliation, risk job, operational event, and outbox dispatch, then terminates abruptly
    const scriptPath = path.join(tmpDir, "child-commit-and-crash.cjs");
    fs.writeFileSync(
      scriptPath,
      `
      const { DatabaseSync } = require("node:sqlite");
      const dbPath = process.argv[2];
      const db = new DatabaseSync(dbPath);
      db.exec("BEGIN TRANSACTION;");
      db.prepare("INSERT INTO canonical_tasks (id, title, normalized_title, status, version, first_observed_meeting_id, last_observed_meeting_id, first_observed_at, last_observed_at, canonical_fingerprint, created_at, updated_at) VALUES ('task-durable-crash', 'Surviving Task', 'surviving task', 'COMPLETED', 2, 'm1', 'm1', '2026-11-27T10:00:00Z', '2026-11-27T10:00:00Z', 'fp-durable', '2026-11-27T10:00:00Z', '2026-11-27T10:00:00Z');").run();
      db.prepare("INSERT INTO background_jobs (id, job_type, payload_json, status, priority, run_at, attempt_count, max_attempts, backoff_base_ms, backoff_factor, idempotency_key, created_at, updated_at) VALUES ('job-durable-crash', 'RISK_REEVALUATION', '{}', 'PENDING', 30, '2026-11-27T10:00:00Z', 0, 5, 1000, 2.0, 'job:durable:risk:1', '2026-11-27T10:00:00Z', '2026-11-27T10:00:00Z');").run();
      db.prepare("INSERT INTO operational_events (id, event_type, aggregate_id, payload_json, dedup_key, processed, created_at) VALUES ('evt-1', 'TASK_STATE_CHANGED', 'task-durable-crash', '{\\"status\\":\\"COMPLETED\\"}', 'evt:durable:crash:1', 0, '2026-11-27T10:00:00Z');").run();
      db.prepare("INSERT INTO notification_dispatches (id, task_id, channel, recipient_id, dispatch_key, status, created_at) VALUES ('outbox-1', 'task-durable-crash', 'C12345', 'U12345', 'outbox:durable:crash:1', 'PENDING', '2026-11-27T10:00:00Z');").run();
      db.exec("COMMIT;");
      // Immediate hard termination after commit
      process.exit(99);
      `
    );

    const result = spawnSync(process.execPath, [scriptPath, dbPath], { encoding: "utf8" });
    expect(result.status).toBe(99);

    // Verify parent process recovers all rows from SQLite file
    const reopenedStorage = createStorageEngine({ dbPath });
    const opMemory = new OperationalMemory(reopenedStorage);
    const jobRepo = new JobRepository(reopenedStorage);
    const sourceRepo = new SourceRepository(reopenedStorage);
    const outbox = new NotificationOutbox(reopenedStorage);

    const task = opMemory.getCanonicalTaskById("task-durable-crash")!;
    expect(task).toBeDefined();
    expect(task.status).toBe("COMPLETED");

    const job = jobRepo.getJob("job-durable-crash")!;
    expect(job).toBeDefined();
    expect(job.status).toBe("PENDING");

    const events = sourceRepo.getUnprocessedEvents();
    expect(events.some((e) => e.aggregateId === "task-durable-crash")).toBe(true);

    const dispatch = outbox.getDispatch("outbox:durable:crash:1");
    expect(dispatch).toBeDefined();
    expect(dispatch?.status).toBe("PENDING");

    reopenedStorage.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
