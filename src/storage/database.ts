import fs from "fs";
import path from "path";
import { DatabaseSync } from "node:sqlite";
import type { StorageOptions } from "./types.js";
import { runMigrations, getAppliedMigrations } from "./migration-runner.js";

const DEFAULT_DB_PATH = ".state/ops-brain.sqlite";

/**
 * StorageEngine manages the lifecycle of the SQLite connection,
 * executes versioned migrations, and provides access to DatabaseSync.
 */
export class StorageEngine {
  private _db: DatabaseSync | null = null;
  private transactionDepth = 0;
  public readonly dbPath: string;

  constructor(options: StorageOptions = {}) {
    this.dbPath = options.dbPath ?? DEFAULT_DB_PATH;

    // Ensure parent directory exists for file-based database
    if (this.dbPath !== ":memory:") {
      const resolved = path.resolve(process.cwd(), this.dbPath);
      const parentDir = path.dirname(resolved);
      if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
      }
    }

    // Open connection
    this._db = new DatabaseSync(this.dbPath);

    // Apply baseline pragmas
    this.applyPragmas();

    // Auto-migrate by default
    if (options.autoMigrate !== false) {
      this.migrate();
    }
  }

  private applyPragmas(): void {
    if (!this._db) return;
    this._db.exec("PRAGMA foreign_keys = ON;");
    // WAL mode only applies to file-based databases
    if (this.dbPath !== ":memory:") {
      try {
        this._db.exec("PRAGMA journal_mode = WAL;");
        this._db.exec("PRAGMA synchronous = NORMAL;");
      } catch {
        // Non-fatal if WAL is not supported in the current environment
      }
    }
  }

  /**
   * Returns the underlying DatabaseSync instance.
   * Throws if the database connection has been closed.
   */
  get db(): DatabaseSync {
    if (!this._db) {
      throw new Error("StorageEngine database connection is closed.");
    }
    return this._db;
  }

  /**
   * Returns whether the database connection is currently open.
   */
  get isOpen(): boolean {
    return this._db !== null;
  }

  /**
   * Executes all pending schema migrations.
   */
  migrate(): { appliedCount: number; appliedVersions: number[] } {
    return runMigrations(this.db);
  }

  /**
   * Returns list of all migrations applied to this database.
   */
  getAppliedMigrations() {
    return getAppliedMigrations(this.db);
  }

  /**
   * Executes a callback within an atomic SQLite transaction.
   * Automatically commits on success and rolls back on error.
   */
  transaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) {
      return fn();
    }

    this.transactionDepth++;
    this.db.exec("BEGIN TRANSACTION;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Suppress secondary rollback error if connection lost
      }
      throw err;
    } finally {
      this.transactionDepth--;
    }
  }

  /**
   * Closes the database connection.
   */
  close(): void {
    if (this._db) {
      this._db.close();
      this._db = null;
    }
  }
}

/**
 * Factory function to create a new StorageEngine instance.
 */
export function createStorageEngine(options?: StorageOptions): StorageEngine {
  return new StorageEngine(options);
}
