import type { StorageEngine } from "./database.js";
import type { NotionTaskSnapshot } from "../contracts/notion-sync.js";

export class NotionSnapshotRepository {
  constructor(public readonly storage: StorageEngine) {}

  get storageEngine(): StorageEngine {
    return this.storage;
  }

  upsertSnapshot(
    snapshot: Partial<NotionTaskSnapshot> & {
      pageId: string;
      canonicalTaskId: string;
      snapshotHash: string;
      observedAt: string;
      createdAt: string;
      updatedAt: string;
    }
  ): void {
    const stmt = this.storage.db.prepare(`
      INSERT INTO notion_task_snapshots (
        page_id, canonical_task_id, title, status, owner_id, owner_name,
        due_date, priority, description, last_edited_time, is_archived,
        snapshot_hash, observed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(page_id) DO UPDATE SET
        canonical_task_id = excluded.canonical_task_id,
        title = excluded.title,
        status = excluded.status,
        owner_id = excluded.owner_id,
        owner_name = excluded.owner_name,
        due_date = excluded.due_date,
        priority = excluded.priority,
        description = excluded.description,
        last_edited_time = excluded.last_edited_time,
        is_archived = excluded.is_archived,
        snapshot_hash = excluded.snapshot_hash,
        observed_at = excluded.observed_at,
        updated_at = excluded.updated_at;
    `);

    stmt.run(
      snapshot.pageId,
      snapshot.canonicalTaskId,
      snapshot.title ?? null,
      snapshot.status ?? null,
      snapshot.ownerId ?? null,
      snapshot.ownerName ?? null,
      snapshot.dueDate ?? null,
      snapshot.priority ?? null,
      snapshot.description ?? null,
      snapshot.lastEditedTime ?? null,
      snapshot.isArchived ? 1 : 0,
      snapshot.snapshotHash,
      snapshot.observedAt,
      snapshot.createdAt,
      snapshot.updatedAt
    );
  }

  getSnapshot(pageId: string): NotionTaskSnapshot | null {
    const stmt = this.storage.db.prepare(`
      SELECT
        page_id, canonical_task_id, title, status, owner_id, owner_name,
        due_date, priority, description, last_edited_time, is_archived,
        snapshot_hash, observed_at, created_at, updated_at
      FROM notion_task_snapshots
      WHERE page_id = ?;
    `);

    const row = stmt.get(pageId) as any;
    if (!row) return null;

    return {
      pageId: row.page_id,
      canonicalTaskId: row.canonical_task_id,
      title: row.title,
      status: row.status,
      ownerId: row.owner_id,
      ownerName: row.owner_name,
      dueDate: row.due_date,
      priority: row.priority,
      description: row.description,
      lastEditedTime: row.last_edited_time,
      isArchived: Boolean(row.is_archived),
      snapshotHash: row.snapshot_hash,
      observedAt: row.observed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getSnapshotByCanonicalTaskId(canonicalTaskId: string): NotionTaskSnapshot | null {
    const stmt = this.storage.db.prepare(`
      SELECT
        page_id, canonical_task_id, title, status, owner_id, owner_name,
        due_date, priority, description, last_edited_time, is_archived,
        snapshot_hash, observed_at, created_at, updated_at
      FROM notion_task_snapshots
      WHERE canonical_task_id = ?
      ORDER BY updated_at DESC
      LIMIT 1;
    `);

    const row = stmt.get(canonicalTaskId) as any;
    if (!row) return null;

    return {
      pageId: row.page_id,
      canonicalTaskId: row.canonical_task_id,
      title: row.title,
      status: row.status,
      ownerId: row.owner_id,
      ownerName: row.owner_name,
      dueDate: row.due_date,
      priority: row.priority,
      description: row.description,
      lastEditedTime: row.last_edited_time,
      isArchived: Boolean(row.is_archived),
      snapshotHash: row.snapshot_hash,
      observedAt: row.observed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getAllSnapshots(): NotionTaskSnapshot[] {
    const stmt = this.storage.db.prepare(`
      SELECT
        page_id, canonical_task_id, title, status, owner_id, owner_name,
        due_date, priority, description, last_edited_time, is_archived,
        snapshot_hash, observed_at, created_at, updated_at
      FROM notion_task_snapshots
      ORDER BY updated_at DESC;
    `);

    const rows = stmt.all() as any[];
    return rows.map((row) => ({
      pageId: row.page_id,
      canonicalTaskId: row.canonical_task_id,
      title: row.title,
      status: row.status,
      ownerId: row.owner_id,
      ownerName: row.owner_name,
      dueDate: row.due_date,
      priority: row.priority,
      description: row.description,
      lastEditedTime: row.last_edited_time,
      isArchived: Boolean(row.is_archived),
      snapshotHash: row.snapshot_hash,
      observedAt: row.observed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  deleteSnapshot(pageId: string): boolean {
    const stmt = this.storage.db.prepare(`
      DELETE FROM notion_task_snapshots WHERE page_id = ?;
    `);
    const res = stmt.run(pageId);
    return res.changes > 0;
  }
}
