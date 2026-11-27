import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 011: Notion External Task Change Detection & Snapshots
 *
 * Establishes persistent storage for external Notion task state observations:
 * 1. notion_task_snapshots: Stores the latest observed external state of monitored
 *    Notion tasks (fields, lastEditedTime, deterministic fingerprint) to enable
 *    field-level diffing without false positives on repeated polls.
 */
export const migration011: Migration = {
  version: 11,
  name: "notion_external_task_sync",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS notion_task_snapshots (
        page_id TEXT PRIMARY KEY,
        canonical_task_id TEXT NOT NULL,
        title TEXT,
        status TEXT,
        owner_id TEXT,
        owner_name TEXT,
        due_date TEXT,
        priority TEXT,
        description TEXT,
        last_edited_time TEXT,
        is_archived INTEGER NOT NULL DEFAULT 0,
        snapshot_hash TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notion_task_snapshots_task ON notion_task_snapshots(canonical_task_id);
      CREATE INDEX IF NOT EXISTS idx_notion_task_snapshots_edited ON notion_task_snapshots(last_edited_time);
    `);
  },
};
