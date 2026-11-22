import type { DatabaseSync } from "node:sqlite";
import type { Migration, AppliedMigration } from "./types.js";
import { migration001 } from "./migrations/001-initial-schema.js";
import { migration002 } from "./migrations/002-notification-outbox-lifecycle.js";
import { migration003 } from "./migrations/003-audit-ledger-chain.js";
import { migration004 } from "./migrations/004-durable-ingestion-registry.js";
import { migration005 } from "./migrations/005-operational-memory.js";
import { migration006 } from "./migrations/006-risk-register-and-goals.js";
import { migration007 } from "./migrations/007-notification-lifecycle-and-coordination.js";
import { migration008 } from "./migrations/008-closed-loop-actions.js";
import { migration009 } from "./migrations/009-background-jobs-and-sources.js";
import { migration010 } from "./migrations/010-slack-interactive-control-plane.js";
import { migration011 } from "./migrations/011-notion-external-task-sync.js";
import { migration012 } from "./migrations/012-reconciliation-hardening.js";

export const ALL_MIGRATIONS: readonly Migration[] = [
  migration001,
  migration002,
  migration003,
  migration004,
  migration005,
  migration006,
  migration007,
  migration008,
  migration009,
  migration010,
  migration011,
  migration012,
];

/**
 * Initializes the schema_migrations tracking table if it does not exist.
 */
export function ensureMigrationTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
}

/**
 * Returns all applied migrations ordered by version ascending.
 */
export function getAppliedMigrations(db: DatabaseSync): AppliedMigration[] {
  ensureMigrationTable(db);
  const stmt = db.prepare(`
    SELECT version, name, applied_at
    FROM schema_migrations
    ORDER BY version ASC;
  `);
  return stmt.all() as unknown as AppliedMigration[];
}

/**
 * Runs all unapplied migrations in version order.
 * Guaranteed to be idempotent: running multiple times only executes unapplied migrations.
 */
export function runMigrations(
  db: DatabaseSync,
  migrations: readonly Migration[] = ALL_MIGRATIONS
): { appliedCount: number; appliedVersions: number[] } {
  ensureMigrationTable(db);

  const appliedList = getAppliedMigrations(db);
  const appliedVersionSet = new Set(appliedList.map((m) => m.version));

  const sortedMigrations = [...migrations].sort((a, b) => a.version - b.version);
  const newlyApplied: number[] = [];

  for (const migration of sortedMigrations) {
    if (!appliedVersionSet.has(migration.version)) {
      // Execute migration
      migration.up(db);

      // Record migration
      const insert = db.prepare(`
        INSERT INTO schema_migrations (version, name, applied_at)
        VALUES (?, ?, ?);
      `);
      insert.run(migration.version, migration.name, new Date().toISOString());

      newlyApplied.push(migration.version);
    }
  }

  return {
    appliedCount: newlyApplied.length,
    appliedVersions: newlyApplied,
  };
}
