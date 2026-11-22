import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import {
  StorageEngine,
  createStorageEngine,
  runMigrations,
  getAppliedMigrations,
  ALL_MIGRATIONS,
} from "../../src/storage/index.js";

describe("StorageEngine & SQLite Persistence Foundation (Milestone 1, Task M1.1)", () => {
  let inMemoryEngine: StorageEngine;

  beforeEach(() => {
    inMemoryEngine = createStorageEngine({ dbPath: ":memory:" });
  });

  afterEach(() => {
    if (inMemoryEngine.isOpen) {
      inMemoryEngine.close();
    }
  });

  describe("Lifecycle & Pragmas", () => {
    it("initializes an in-memory database successfully", () => {
      expect(inMemoryEngine.isOpen).toBe(true);
      expect(inMemoryEngine.db).toBeDefined();
    });

    it("enforces foreign_keys pragma by default", () => {
      const stmt = inMemoryEngine.db.prepare("PRAGMA foreign_keys;");
      const result = stmt.get() as { foreign_keys: number };
      expect(result.foreign_keys).toBe(1);
    });

    it("throws an explicit error when accessing db after close", () => {
      inMemoryEngine.close();
      expect(inMemoryEngine.isOpen).toBe(false);
      expect(() => inMemoryEngine.db).toThrow(
        "StorageEngine database connection is closed."
      );
    });

    it("close is idempotent when called multiple times", () => {
      inMemoryEngine.close();
      expect(() => inMemoryEngine.close()).not.toThrow();
      expect(inMemoryEngine.isOpen).toBe(false);
    });
  });

  describe("Migration Engine & Idempotency", () => {
    it("automatically applies all registered migrations on initialization", () => {
      const migrations = inMemoryEngine.getAppliedMigrations();
      expect(migrations.length).toBe(ALL_MIGRATIONS.length);
      expect(migrations[0].version).toBe(1);
      expect(migrations[0].name).toBe("initial_operational_schema");
      expect(migrations[0].applied_at).toBeDefined();
      expect(migrations[1].version).toBe(2);
      expect(migrations[1].name).toBe("notification_outbox_lifecycle");
      expect(migrations[1].applied_at).toBeDefined();
      expect(migrations[2].version).toBe(3);
      expect(migrations[2].name).toBe("audit_ledger_hash_chain");
      expect(migrations[2].applied_at).toBeDefined();
      expect(migrations[3].version).toBe(4);
      expect(migrations[3].name).toBe("durable_ingestion_registry");
      expect(migrations[3].applied_at).toBeDefined();
      expect(migrations[4].version).toBe(5);
      expect(migrations[4].name).toBe("persistent_operational_memory");
      expect(migrations[4].applied_at).toBeDefined();
      expect(migrations[5].version).toBe(6);
      expect(migrations[5].name).toBe("operational_risk_register_and_goals");
      expect(migrations[5].applied_at).toBeDefined();
      expect(migrations[6].version).toBe(7);
      expect(migrations[6].name).toBe("notification_lifecycle_and_coordination");
      expect(migrations[6].applied_at).toBeDefined();
      expect(migrations[7].version).toBe(8);
      expect(migrations[7].name).toBe("closed_loop_actions");
      expect(migrations[7].applied_at).toBeDefined();
      expect(migrations[8].version).toBe(9);
      expect(migrations[8].name).toBe("background_jobs_and_sources");
      expect(migrations[8].applied_at).toBeDefined();
      expect(migrations[9].version).toBe(10);
      expect(migrations[9].name).toBe("010-slack-interactive-control-plane");
      expect(migrations[9].applied_at).toBeDefined();
      expect(migrations[10].version).toBe(11);
      expect(migrations[10].name).toBe("notion_external_task_sync");
      expect(migrations[10].applied_at).toBeDefined();
    });

    it("running migrations multiple times is strictly idempotent", () => {
      const initial = inMemoryEngine.getAppliedMigrations();
      expect(initial.length).toBe(ALL_MIGRATIONS.length);

      // Re-run migrations
      const rerunResult = inMemoryEngine.migrate();
      expect(rerunResult.appliedCount).toBe(0);
      expect(rerunResult.appliedVersions).toEqual([]);

      // Verify no duplicate records
      const afterRerun = inMemoryEngine.getAppliedMigrations();
      expect(afterRerun.length).toBe(ALL_MIGRATIONS.length);
    });

    it("supports disabling autoMigrate and running migrations explicitly", () => {
      const manualEngine = createStorageEngine({
        dbPath: ":memory:",
        autoMigrate: false,
      });

      // No migrations should be applied initially
      const initial = manualEngine.getAppliedMigrations();
      expect(initial.length).toBe(0);

      // Explicitly run migration
      const result = manualEngine.migrate();
      expect(result.appliedCount).toBe(ALL_MIGRATIONS.length);
      expect(result.appliedVersions).toEqual(ALL_MIGRATIONS.map((m) => m.version));

      manualEngine.close();
    });
  });

  describe("Schema Integrity & Constraints", () => {
    it("creates and enforces meeting_ingestions primary key constraint", () => {
      const insert = inMemoryEngine.db.prepare(`
        INSERT INTO meeting_ingestions (
          meeting_id, source_type, source_url, content_hash, version, ingested_at, last_processed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?);
      `);

      insert.run(
        "meeting-123",
        "NOTION_PAGE",
        "https://notion.so/meeting-123",
        "hash-abc-123",
        1,
        "2026-11-26T00:00:00.000Z",
        "2026-11-26T00:00:00.000Z"
      );

      const query = inMemoryEngine.db.prepare(
        "SELECT * FROM meeting_ingestions WHERE meeting_id = ?"
      );
      const row = query.get("meeting-123") as any;
      expect(row.meeting_id).toBe("meeting-123");
      expect(row.content_hash).toBe("hash-abc-123");

      // Attempt duplicate insert with same meeting_id -> must fail
      expect(() => {
        insert.run(
          "meeting-123",
          "NOTION_PAGE",
          null,
          "hash-different",
          1,
          "2026-11-26T00:00:00.000Z",
          "2026-11-26T00:00:00.000Z"
        );
      }).toThrow(/UNIQUE constraint failed/);
    });

    it("creates and enforces task_proposals table with default values", () => {
      const insert = inMemoryEngine.db.prepare(`
        INSERT INTO task_proposals (
          proposal_id, meeting_id, title, raw_owner, resolved_member_id,
          due_date, project_id, canonical_hash, review_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
      `);

      insert.run(
        "PROP-1",
        "meeting-123",
        "Implement SQLite storage",
        "Kavya Goel",
        "u-kavya",
        "2026-11-30",
        "proj-ops",
        "hash-prop-1",
        "In Review",
        "2026-11-26T00:00:00.000Z",
        "2026-11-26T00:00:00.000Z"
      );

      const query = inMemoryEngine.db.prepare(
        "SELECT * FROM task_proposals WHERE proposal_id = ?"
      );
      const row = query.get("PROP-1") as any;
      expect(row.proposal_id).toBe("PROP-1");
      expect(row.execution_status).toBe("Not Started"); // Default value
      expect(row.version).toBe(1); // Default value
    });

    it("creates and strictly enforces notification_dispatches unique dispatch_key", () => {
      const insert = inMemoryEngine.db.prepare(`
        INSERT INTO notification_dispatches (
          id, task_id, channel, recipient_id, dispatch_key, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?);
      `);

      const dispatchKey = "meeting-123:PROP-1:v1:ACTIVE";

      insert.run(
        "disp-001",
        "PROP-1",
        "SLACK_DM",
        "U0CJZ4GT7SB",
        dispatchKey,
        "DELIVERED",
        "2026-11-26T00:00:00.000Z"
      );

      const query = inMemoryEngine.db.prepare(
        "SELECT * FROM notification_dispatches WHERE dispatch_key = ?"
      );
      const row = query.get(dispatchKey) as any;
      expect(row.id).toBe("disp-001");
      expect(row.status).toBe("DELIVERED");

      // Attempt duplicate dispatch with identical dispatch_key -> must fail closed
      expect(() => {
        insert.run(
          "disp-002",
          "PROP-1",
          "SLACK_DM",
          "U0CJZ4GT7SB",
          dispatchKey,
          "DELIVERED",
          "2026-11-26T00:01:00.000Z"
        );
      }).toThrow(/UNIQUE constraint failed/);
    });

    it("creates and records audit_events with auto-incrementing ID", () => {
      const insert = inMemoryEngine.db.prepare(`
        INSERT INTO audit_events (
          event_type, entity_type, entity_id, actor_id, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?);
      `);

      insert.run(
        "TASK_APPROVED",
        "TASK_PROPOSAL",
        "PROP-1",
        "usr-kavya",
        JSON.stringify({ reason: "Approved in Notion" }),
        "2026-11-26T00:00:00.000Z"
      );

      insert.run(
        "TASK_ACTIVATED",
        "TASK_PROPOSAL",
        "PROP-1",
        "system-orchestrator",
        JSON.stringify({ executionStatus: "In Progress" }),
        "2026-11-26T00:05:00.000Z"
      );

      const query = inMemoryEngine.db.prepare(
        "SELECT * FROM audit_events ORDER BY id ASC;"
      );
      const rows = query.all() as any[];
      expect(rows.length).toBe(2);
      expect(rows[0].id).toBe(1);
      expect(rows[0].event_type).toBe("TASK_APPROVED");
      expect(rows[1].id).toBe(2);
      expect(rows[1].event_type).toBe("TASK_ACTIVATED");
    });
  });

  describe("Process Restart & File Persistence", () => {
    const tempDir = path.resolve(process.cwd(), "tests/.temp-storage-test");
    const testDbPath = path.join(tempDir, "test-ops-brain.sqlite");

    const safeCleanTemp = () => {
      try {
        if (fs.existsSync(tempDir)) {
          fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      } catch {
        // Ignore file lock errors on Windows if another handle is shutting down
      }
    };

    beforeEach(() => {
      safeCleanTemp();
    });

    afterEach(() => {
      safeCleanTemp();
    });

    it("persists records across complete connection close and reopen (survives restart)", () => {
      // Step 1: Open file-based database, apply migrations, insert critical operational data
      const engine1 = createStorageEngine({ dbPath: testDbPath });
      expect(fs.existsSync(testDbPath)).toBe(true);

      const insertDispatch = engine1.db.prepare(`
        INSERT INTO notification_dispatches (
          id, task_id, channel, recipient_id, dispatch_key, status, delivered_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);
      `);

      insertDispatch.run(
        "disp-persist-1",
        "PROP-PERSIST",
        "SLACK",
        "U0CJZ4GT7SB",
        "meeting-41f:PROP-PERSIST:v1:ACTIVE",
        "DELIVERED",
        "2026-11-26T00:00:00.000Z",
        "2026-11-26T00:00:00.000Z"
      );

      // Verify migration was recorded
      expect(engine1.getAppliedMigrations().length).toBe(ALL_MIGRATIONS.length);

      // Step 2: Close connection (simulating process exit/crash)
      engine1.close();
      expect(engine1.isOpen).toBe(false);

      // Step 3: Reopen database in a fresh StorageEngine instance
      const engine2 = createStorageEngine({ dbPath: testDbPath });
      expect(engine2.isOpen).toBe(true);

      // Step 4: Verify migration engine did not duplicate migration record
      expect(engine2.getAppliedMigrations().length).toBe(ALL_MIGRATIONS.length);

      // Step 5: Verify the persisted dispatch record exists and prevents duplicate insert
      const checkStmt = engine2.db.prepare(
        "SELECT * FROM notification_dispatches WHERE dispatch_key = ?"
      );
      const row = checkStmt.get("meeting-41f:PROP-PERSIST:v1:ACTIVE") as any;
      expect(row).toBeDefined();
      expect(row.id).toBe("disp-persist-1");
      expect(row.status).toBe("DELIVERED");

      // Verify unique dispatch key enforcement persists across restart
      const duplicateAttempt = engine2.db.prepare(`
        INSERT INTO notification_dispatches (
          id, task_id, channel, recipient_id, dispatch_key, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?);
      `);
      expect(() => {
        duplicateAttempt.run(
          "disp-persist-duplicate",
          "PROP-PERSIST",
          "SLACK",
          "U0CJZ4GT7SB",
          "meeting-41f:PROP-PERSIST:v1:ACTIVE",
          "DELIVERED",
          "2026-11-26T01:00:00.000Z"
        );
      }).toThrow(/UNIQUE constraint failed/);

      engine2.close();
    });
  });
});
