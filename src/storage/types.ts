import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
  down?: (db: DatabaseSync) => void;
}

export interface AppliedMigration {
  version: number;
  name: string;
  applied_at: string;
}

export interface StorageOptions {
  /**
   * Path to SQLite database file, or ':memory:' for transient/test usage.
   * Defaults to '.state/ops-brain.sqlite'.
   */
  dbPath?: string;
  /**
   * Whether to run migrations automatically upon initialization.
   * Defaults to true.
   */
  autoMigrate?: boolean;
}
